//! Account for reads performed while evaluating an expression through a lexical callable.
//! Function creation is inert. Only synchronous invocation exposes the captured bindings.
use super::*;
use oxc::ast::ast::{
    FormalParameters, FunctionBody, JSXAttribute, JSXExpressionContainer, JSXSpreadAttribute,
};
use oxc::ast_visit::walk::{
    walk_jsx_attribute, walk_jsx_expression_container, walk_jsx_spread_attribute,
};
use oxc::syntax::node::NodeId;

#[derive(Clone, Copy)]
enum Value<'a> {
    Scalar,
    Undefined,
    Unknown,
    /// A value read from a reactive binding. Its own read is already captured, and any
    /// further member it yields is tracked at runtime by the memo that replays the
    /// expression, so members stay reactive data rather than ending the inference.
    Reactive,
    Props,
    Array(Option<&'a ArrayExpression<'a>>),
    Object(&'a ObjectExpression<'a>),
    Function(&'a FormalParameters<'a>, &'a FunctionBody<'a>, bool),
}

struct Evaluation<'a, 's> {
    semantic: &'s Semantic<'a>,
    aliases: &'s StaticHookAliases,
    roots: &'s BTreeSet<SymbolId>,
    /// Derived object and array literals. Their members are still evaluated structurally.
    literals: &'s BTreeSet<SymbolId>,
    props: &'s BTreeSet<SymbolId>,
    captured: BTreeSet<SymbolId>,
    depth: u8,
    repeatable: bool,
    control: bool,
    budget: u16,
}

/// The reactive bindings that setup reads through the functions and accessors it runs.
#[derive(Default)]
pub(super) struct SetupReads {
    pub(super) expressions: BTreeMap<SourceSpan, fict_hir::SynchronousReads>,
    /// Values that a hook returns, for which such a read is the only sign of a snapshot.
    pub(super) returned: BTreeSet<SourceSpan>,
    /// Declarations that run once and in setup order although they read reactive state.
    pub(super) ordered: BTreeSet<NodeId>,
}

pub(super) fn collect<'a>(
    origins: &value_origins::ValueOrigins<'_, 'a>,
    symbols: &ReactiveSymbolAnalysis,
    builder: &Builder<'_, 'a>,
    aliases: &StaticHookAliases,
    factories: &factory_callbacks::FactoryCallbacks,
) -> SetupReads {
    let semantic = origins.semantic;
    let settled = &builder.settled_state;
    let functions = &builder.function_facts;
    let hir = &builder.functions;
    let bindings = &builder.symbol_to_binding;
    let reactive = &symbols.reactive;
    let mut roots = symbols.state.clone();
    // Derived bindings, memos, stores and hook results are reactive values as well. A
    // callback that reads one of them observes it exactly like a state read.
    roots.extend(
        reactive
            .iter()
            .copied()
            .filter(|symbol| is_opaque_reactive_binding(semantic, *symbol)),
    );
    let mut props = BTreeSet::new();
    for f in functions
        .iter()
        .filter(|f| hir[f.id.as_usize()].kind == FunctionKind::Component)
    {
        if let Some(param) = f.parameters.first() {
            roots.extend(&param.bindings);
            props.extend(param.direct_binding);
        }
    }
    let mut reads = SetupReads::default();
    if roots.is_empty() {
        return reads;
    }
    // A literal that reads reactive state is rebuilt with it, so reading the binding from a
    // function observes that state too. An earlier literal can feed a later one.
    let mut observed = roots.clone();
    let mut literals = BTreeSet::new();
    for node in semantic.nodes().iter() {
        if let AstKind::VariableDeclarator(d) = node.kind()
            && let BindingPattern::BindingIdentifier(id) = &d.id
            && let Some(init) = &d.init
            && matches!(
                init.get_inner_expression(),
                Expression::ObjectExpression(_) | Expression::ArrayExpression(_)
            )
            && reactive.contains(&id.symbol_id())
            && !semantic.scoping().symbol_is_mutated(id.symbol_id())
            && !lexical_reads(semantic, aliases, &observed, init, true).is_empty()
        {
            observed.insert(id.symbol_id());
            literals.insert(id.symbol_id());
        }
    }
    let slots = local_derivations::SlotReaders::collect(semantic, factories, aliases);
    let evaluate = |expr: &'a Expression<'a>, control| {
        if let Some(reads) = slots.reads(semantic, factories, aliases, expr) {
            return (reads, true);
        }
        let mut eval = Evaluation {
            semantic,
            aliases,
            roots: &roots,
            literals: &literals,
            props: &props,
            captured: BTreeSet::new(),
            depth: 0,
            control,
            repeatable: true,
            budget: 192,
        };
        if eval.expr(expr, &BTreeMap::new()).is_some() {
            (eval.captured, eval.repeatable)
        } else {
            // The evaluation could not prove which callbacks run. Fail closed: every
            // reactive binding reachable from a function in the expression is treated as
            // read. Replaying the expression then has the same contract as an expression
            // that reads those bindings directly; side effects already observed during the
            // partial evaluation still withhold the repeatable certification.
            let repeatable = eval.repeatable;
            (
                scan_reads(semantic, aliases, &in_bindings(&observed), false, |scan| {
                    scan.follow_resource_inputs = true;
                    scan.visit_expression(expr);
                }),
                repeatable,
            )
        }
    };
    let hooks = functions
        .iter()
        .filter(|f| hir[f.id.as_usize()].kind == FunctionKind::Hook)
        .map(|f| (f.span.start(), f.span.end()))
        .collect();
    reads.ordered = ordered_receiver_reads(semantic);
    reads
        .ordered
        .extend(registrations::declarations(origins, aliases, &observed));
    for node in semantic.nodes().iter() {
        let control = !matches!(node.kind(), AstKind::VariableDeclarator(_));
        let expression = match node.kind() {
            AstKind::IfStatement(s) => Some(&s.test),
            AstKind::ForStatement(s) => s.test.as_ref(),
            AstKind::WhileStatement(s) => Some(&s.test),
            AstKind::DoWhileStatement(s) => Some(&s.test),
            AstKind::ForOfStatement(s) => Some(&s.right),
            AstKind::ForInStatement(s) => Some(&s.right),
            AstKind::SwitchStatement(s) => Some(&s.discriminant),
            AstKind::ConditionalExpression(e) => Some(&e.test),
            AstKind::SwitchCase(s) => s.test.as_ref(),
            // A destructuring pattern consumes the same initializer as an explicit
            // intermediate binding. Attribute the reads once, before projection.
            // A `let` that is never written again holds the same derived value as a `const`.
            AstKind::VariableDeclarator(d)
                if d.kind == VariableDeclarationKind::Const
                    || d.kind == VariableDeclarationKind::Let
                        && !d
                            .id
                            .get_binding_identifiers()
                            .iter()
                            .any(|id| semantic.scoping().symbol_is_mutated(id.symbol_id())) =>
            {
                d.init.as_ref()
            }
            _ => None,
        };
        for value in returned_values(semantic, &hooks, node) {
            let read = match value {
                Returned::Value(value) => !evaluate(value, false).0.is_subset(settled),
                Returned::Spread(value) => literal_members::copied_getters(semantic, value)
                    .into_iter()
                    .any(|getter| {
                        !getter_reads(semantic, aliases, &observed, getter).is_subset(settled)
                    }),
            };
            if read {
                let (Returned::Value(value) | Returned::Spread(value)) = value;
                reads
                    .returned
                    .insert(source_span(value.get_inner_expression().span()));
            }
        }
        let Some(expr) = expression else {
            continue;
        };
        let (mut captured, repeatable) = evaluate(expr, control);
        if let AstKind::VariableDeclarator(d) = node.kind()
            && !matches!(d.id, BindingPattern::BindingIdentifier(_))
        {
            for id in d.id.get_binding_identifiers() {
                for getter in
                    literal_members::pattern_input(semantic, id.node_id.get(), node.id(), expr)
                        .getters
                {
                    captured.extend(getter_reads(semantic, aliases, &observed, getter));
                }
            }
        }
        let captured: BTreeSet<_> = captured
            .iter()
            .filter_map(|s| bindings.get(s).copied())
            .collect();
        if !captured.is_empty() && !reads.ordered.contains(&node.id()) {
            reads.expressions.insert(
                source_span(expr.get_inner_expression().span()),
                fict_hir::SynchronousReads {
                    bindings: captured.into_iter().collect(),
                    repeatable,
                },
            );
        }
    }
    reads
}

enum Returned<'a> {
    Value(&'a Expression<'a>),
    /// Spreading an object runs its getters.
    Spread(&'a Expression<'a>),
}

/// The expressions behind the slots of a hook result at one of its exits.
fn returned_values<'a>(
    semantic: &Semantic<'a>,
    hooks: &BTreeSet<(u32, u32)>,
    exit: &oxc::semantic::AstNode<'a>,
) -> Vec<Returned<'a>> {
    let is_hook = |span: Span| hooks.contains(&(span.start, span.end));
    let result = match exit.kind() {
        AstKind::ReturnStatement(statement) => statement.argument.as_ref().filter(|_| {
            invocation::owner(semantic, exit.id())
                .is_some_and(|owner| is_hook(semantic.nodes().get_node(owner).kind().span()))
        }),
        AstKind::ArrowFunctionExpression(function) if is_hook(function.span) => {
            function.get_expression()
        }
        _ => None,
    };
    let mut pending: Vec<_> = result.into_iter().collect();
    let mut values = Vec::new();
    while let Some(value) = pending.pop() {
        match value.get_inner_expression() {
            Expression::ObjectExpression(object) => {
                for property in &object.properties {
                    match property {
                        OxcObjectPropertyKind::ObjectProperty(property)
                            if property.kind == PropertyKind::Init && !property.method =>
                        {
                            pending.push(&property.value);
                        }
                        OxcObjectPropertyKind::ObjectProperty(_) => {}
                        OxcObjectPropertyKind::SpreadProperty(spread) => {
                            values.push(Returned::Spread(&spread.argument));
                        }
                    }
                }
            }
            Expression::ArrayExpression(array) => {
                for element in &array.elements {
                    match element {
                        ArrayExpressionElement::SpreadElement(spread) => {
                            values.push(Returned::Value(&spread.argument));
                        }
                        element => pending.extend(element.as_expression()),
                    }
                }
            }
            Expression::ConditionalExpression(expression) => {
                pending.extend([&expression.consequent, &expression.alternate]);
            }
            Expression::LogicalExpression(expression) => {
                pending.extend([&expression.left, &expression.right]);
            }
            Expression::SequenceExpression(sequence) => pending.extend(sequence.expressions.last()),
            // Closures and JSX read state when they run.
            Expression::ArrowFunctionExpression(_)
            | Expression::FunctionExpression(_)
            | Expression::ClassExpression(_)
            | Expression::JSXElement(_)
            | Expression::JSXFragment(_)
            | Expression::Identifier(_) => {}
            _ => values.push(Returned::Value(value)),
        }
    }
    values
}

pub(super) type ReceiverReads = BTreeMap<NodeId, Vec<(Option<String>, NodeId)>>;

// Keep the occurrence as well as the name. A method body runs when its
// receiver slot is called, not when the function value is merely selected.
pub(super) fn receiver_reads(semantic: &Semantic<'_>) -> ReceiverReads {
    let nodes = semantic.nodes();
    let mut reads = ReceiverReads::new();
    for node in nodes.iter() {
        if !matches!(node.kind(), AstKind::ThisExpression(_)) {
            continue;
        }
        // Nested arrows share the nearest ordinary function's receiver.
        let Some(f) = nodes
            .ancestors(node.id())
            .find(|n| matches!(n.kind(), AstKind::Function(_)))
        else {
            continue;
        };
        let entries = reads.entry(f.id()).or_default();
        let mut pending = vec![node.id()];
        let mut seen = BTreeSet::new();
        while let Some(reference) = pending.pop() {
            if !seen.insert(reference) {
                continue;
            }
            let access = nodes.parent_id(reference);
            let key = match nodes.get_node(access).kind() {
                AstKind::StaticMemberExpression(m) => Some(m.property.name.to_string()),
                AstKind::ComputedMemberExpression(m) if m.object.node_id() == reference => {
                    static_from_entries_key_name(literal_members::stored(semantic, &m.expression))
                }
                AstKind::CallExpression(c) => literal_members::reflected(semantic, c)
                    .and_then(|(source, key)| (source.node_id() == reference).then_some(key)),
                AstKind::ParenthesizedExpression(_)
                | AstKind::TSAsExpression(_)
                | AstKind::TSNonNullExpression(_) => {
                    pending.push(access);
                    continue;
                }
                AstKind::VariableDeclarator(d) => {
                    if let Some(id) = d.id.get_binding_identifier() {
                        if !semantic.scoping().symbol_is_mutated(id.symbol_id()) {
                            pending.extend(
                                semantic
                                    .symbol_references(id.symbol_id())
                                    .filter(|r| r.is_read())
                                    .map(|r| r.node_id()),
                            );
                        }
                    } else {
                        for id in d.id.get_binding_identifiers() {
                            if let Some(path) = literal_members::slot_path(&d.id, id.symbol_id())
                                && let Some(key) = path.first()
                            {
                                entries.push((Some(key.clone()), access));
                            }
                        }
                    }
                    None
                }
                _ => None,
            };
            entries.push((key, access));
        }
    }
    reads
}

/// Later setup writes can replace an invoked function, or run a setter
/// that changes the receiver observed by a getter. Defer only reads which
/// remain valid on replay. Explicit memo and snapshot checks still inspect
/// the original invocation independently.
fn ordered_receiver_reads(semantic: &Semantic<'_>) -> BTreeSet<NodeId> {
    let nodes = semantic.nodes();
    let mut writes = BTreeMap::new();
    let reads = receiver_reads(semantic);
    for node in nodes.iter() {
        let member = match node.kind() {
            AstKind::AssignmentExpression(a) => assignment_target_member(&a.left),
            AstKind::UpdateExpression(u) => simple_target_member(&u.argument),
            AstKind::UnaryExpression(u) if u.operator == OxcUnaryOperator::Delete => {
                u.argument.get_member_expr()
            }
            AstKind::CallExpression(_) => None,
            _ => continue,
        };
        let (target, keys) = if let Some(member) = member {
            (
                member.object(),
                vec![literal_members::member_key(semantic, member)],
            )
        } else if let AstKind::CallExpression(call) = node.kind()
            && let Some((target, keys)) = receiver_write(semantic, call)
        {
            (target, keys)
        } else {
            continue;
        };
        let Expression::ObjectExpression(obj) = literal_members::stored(semantic, target) else {
            continue;
        };
        let index = (obj.node_id.get(), invocation::owner(semantic, node.id()));
        let fields = writes.entry(index).or_insert_with(BTreeMap::new);
        for key in keys {
            let setter = key.as_ref().is_some_and(|key| {
                literal_members::lookup(
                    semantic,
                    target,
                    vec![key.clone()],
                    PropertyKind::Set,
                    false,
                )
                .is_some()
            });
            let last = fields
                .entry(if setter { None } else { key })
                .or_insert(0u32);
            *last = (*last).max(node.kind().span().start);
        }
    }
    let mut eager = BTreeSet::new();
    if writes.is_empty() {
        return eager;
    }
    for node in nodes.iter() {
        let AstKind::CallExpression(call) = node.kind() else {
            continue;
        };
        let Some((source, key)) =
            literal_members::invoked_slot(semantic, call.callee.get_inner_expression())
        else {
            continue;
        };
        let Expression::ObjectExpression(obj) = literal_members::stored(semantic, source) else {
            continue;
        };
        let owner = invocation::owner(semantic, node.id());
        let Some(fields) = writes.get(&(obj.node_id.get(), owner)) else {
            continue;
        };
        let mut pending = vec![Some(key)];
        let mut seen = BTreeSet::new();
        while let Some(key) = pending.pop() {
            if fields.get(&None).is_some_and(|&at| at >= call.span.end)
                || fields.get(&key).is_some_and(|&at| at >= call.span.end)
                || (key.is_none() && fields.values().any(|&at| at >= call.span.end))
            {
                if let Some(decl) = nodes
                    .ancestors(node.id())
                    .take_while(|n| Some(n.id()) != owner)
                    .find(|n| matches!(n.kind(), AstKind::VariableDeclarator(_)))
                {
                    eager.insert(decl.id());
                }
                break;
            }
            if let Some(key) = key
                && seen.insert(key.clone())
                && let Some(value) = [PropertyKind::Get, PropertyKind::Init]
                    .into_iter()
                    .find_map(|kind| {
                        literal_members::lookup(semantic, source, vec![key.clone()], kind, false)
                    })
                && let Some(f) = literal_members::local_function(semantic, value)
                && let Some(keys) = reads.get(&f.node_id())
            {
                pending.extend(keys.iter().map(|(key, _)| key.clone()));
            }
        }
    }
    eager
}

fn receiver_write<'a>(
    semantic: &Semantic<'a>,
    call: &'a CallExpression<'a>,
) -> Option<(&'a Expression<'a>, Vec<Option<String>>)> {
    let target = call.arguments.first()?.as_expression()?;
    let path = static_alias_source_path(
        semantic.scoping(),
        literal_members::stored(semantic, &call.callee),
    )?;
    let StaticAliasRoot::UnresolvedGlobal(name) = path.root else {
        return None;
    };
    let [method] = path.properties.as_slice() else {
        return None;
    };
    let mut keys = Vec::new();
    match (name.as_str(), method.as_str()) {
        ("Object", "assign" | "defineProperties") => {
            for arg in call.arguments.iter().skip(1) {
                if let Some(Expression::ObjectExpression(obj)) = arg
                    .as_expression()
                    .map(|v| literal_members::stored(semantic, v))
                {
                    keys.extend(obj.properties.iter().map(|p| match p {
                        OxcObjectPropertyKind::ObjectProperty(p) => {
                            p.key.static_name().map(|k| k.into_owned())
                        }
                        _ => None,
                    }));
                } else {
                    keys.push(None);
                }
            }
        }
        ("Object" | "Reflect", "defineProperty") | ("Reflect", "set" | "deleteProperty") => keys
            .push(
                call.arguments.get(1)?.as_expression().and_then(|e| {
                    static_from_entries_key_name(literal_members::stored(semantic, e))
                }),
            ),
        _ => return None,
    }
    Some((target, keys))
}

type Locals<'a> = BTreeMap<SymbolId, Value<'a>>;

impl<'a> Evaluation<'a, '_> {
    fn expr(&mut self, expression: &'a Expression<'a>, locals: &Locals<'a>) -> Option<Value<'a>> {
        let stored = stored_value(expression);
        if matches!(stored, Value::Scalar)
            || matches!(stored, Value::Object(object) if object.properties.iter().all(|p| scalar_field(p).is_some()))
        {
            return Some(stored);
        }
        self.budget = self.budget.checked_sub(1)?;
        let scoping = self.semantic.scoping();
        match expression.get_inner_expression() {
            Expression::Identifier(id) => {
                let Some(symbol) = identifier_symbol(scoping, id) else {
                    return match id.name.as_str() {
                        "undefined" => Some(Value::Undefined),
                        "NaN" | "Infinity" => Some(Value::Scalar),
                        _ => None,
                    };
                };
                if let Some(value) = locals.get(&symbol) {
                    return Some(*value);
                }
                if self.roots.contains(&symbol) {
                    if self.depth != 0 {
                        self.captured.insert(symbol);
                    }
                    return Some(if self.props.contains(&symbol) {
                        Value::Props
                    } else {
                        Value::Reactive
                    });
                }
                if scoping.symbol_is_mutated(symbol) {
                    return None;
                }
                if self.depth != 0 && self.literals.contains(&symbol) {
                    self.captured.insert(symbol);
                }
                match self.semantic.symbol_declaration(symbol).kind() {
                    AstKind::Function(f) if !f.r#async && !f.generator => {
                        Some(Value::Function(&f.params, f.body.as_deref()?, false))
                    }
                    AstKind::VariableDeclarator(d) if d.kind == VariableDeclarationKind::Const => {
                        let init = d.init.as_ref()?.get_inner_expression();
                        // Referring to stored data must not re-execute its initializer.
                        match init {
                            Expression::ArrowFunctionExpression(_)
                            | Expression::FunctionExpression(_)
                            | Expression::NumericLiteral(_)
                            | Expression::StringLiteral(_)
                            | Expression::BooleanLiteral(_) => self.expr(init, locals),
                            Expression::ObjectExpression(o) => Some(Value::Object(o)),
                            Expression::ArrayExpression(a)
                                if literal_members::array_writes(self.semantic, expression)
                                    .is_none() =>
                            {
                                Some(Value::Array(Some(a)))
                            }
                            _ => None,
                        }
                    }
                    _ => None,
                }
            }
            Expression::ArrowFunctionExpression(f) if !f.r#async => {
                Some(Value::Function(&f.params, &f.body, f.expression))
            }
            Expression::FunctionExpression(f) if !f.r#async && !f.generator => {
                Some(Value::Function(&f.params, f.body.as_deref()?, false))
            }
            Expression::ObjectExpression(o) => {
                for property in &o.properties {
                    let OxcObjectPropertyKind::ObjectProperty(p) = property else {
                        return None;
                    };
                    if p.computed {
                        return None;
                    }
                    if p.kind == PropertyKind::Init && !p.method {
                        self.expr(&p.value, locals)?;
                    }
                }
                Some(Value::Object(o))
            }
            Expression::ArrayExpression(a) => {
                for e in &a.elements {
                    self.expr(e.as_expression()?, locals)?;
                }
                Some(Value::Array(Some(a)))
            }
            Expression::UnaryExpression(e)
                if matches!(
                    e.operator,
                    OxcUnaryOperator::LogicalNot
                        | OxcUnaryOperator::UnaryPlus
                        | OxcUnaryOperator::UnaryNegation
                        | OxcUnaryOperator::Typeof
                        | OxcUnaryOperator::BitwiseNot
                ) =>
            {
                self.expr(&e.argument, locals)?;
                Some(Value::Scalar)
            }
            Expression::BinaryExpression(e)
                if !matches!(
                    e.operator,
                    OxcBinaryOperator::In | OxcBinaryOperator::Instanceof
                ) =>
            {
                self.expr(&e.left, locals)?;
                self.expr(&e.right, locals)?;
                Some(Value::Scalar)
            }
            Expression::LogicalExpression(e) => {
                self.expr(&e.left, locals)?;
                self.expr(&e.right, locals)?;
                Some(Value::Scalar)
            }
            Expression::ConditionalExpression(e) => {
                self.expr(&e.test, locals)?;
                self.expr(&e.consequent, locals)?;
                self.expr(&e.alternate, locals)?;
                Some(Value::Scalar)
            }
            Expression::TemplateLiteral(e) => {
                for expr in &e.expressions {
                    self.expr(expr, locals)?;
                }
                Some(Value::Scalar)
            }
            Expression::CallExpression(call) => self.call(call, locals),
            Expression::ChainExpression(chain) => match &chain.expression {
                ChainElement::CallExpression(call) => self.call(call, locals),
                element => self.member_expression(element.as_member_expression()?, locals),
            },
            e if e.as_member_expression().is_some() => {
                self.member_expression(e.as_member_expression()?, locals)
            }
            _ => None,
        }
    }

    fn member_expression(
        &mut self,
        member: &'a MemberExpression<'a>,
        locals: &Locals<'a>,
    ) -> Option<Value<'a>> {
        let value = self.expr(member.object(), locals)?;
        // An alias can be marked reactive even if the object itself is ordinary
        // data. A getter on that object may read independent reactive bindings.
        if matches!(value, Value::Reactive)
            && let Some(getter) = literal_members::access(self.semantic, member, PropertyKind::Get)
        {
            let f = self.expr(getter, locals)?;
            return self.invoke(f, &[], locals);
        }
        if member.optional() && matches!(value, Value::Undefined) {
            return Some(Value::Undefined);
        }
        if let MemberExpression::ComputedMemberExpression(computed) = member
            && let Expression::NumericLiteral(index) = computed.expression.get_inner_expression()
            && index.value.fract() == 0.0
        {
            return match value {
                Value::Array(Some(array)) => Some(
                    array
                        .elements
                        .get(index.value as usize)
                        .and_then(ArrayExpressionElement::as_expression)
                        .map_or(Value::Undefined, stored_value),
                ),
                Value::Array(None) => Some(Value::Unknown),
                Value::Reactive | Value::Props => Some(Value::Reactive),
                _ => None,
            };
        }
        self.member(
            Some(member.object()),
            value,
            member.static_property_name()?,
            locals,
        )
    }

    fn call(&mut self, call: &'a CallExpression<'a>, locals: &Locals<'a>) -> Option<Value<'a>> {
        let scoping = self.semantic.scoping();
        if let Some(name) = pure_global_call(scoping, &call.callee)
            && self.global_is_intact(&name)
        {
            if name == "Array.from" {
                let args = self.arguments(&call.arguments, locals)?;
                let source = match args.first()? {
                    Value::Array(array) => *array,
                    Value::Scalar | Value::Object(_) | Value::Reactive | Value::Unknown => None,
                    _ => return None,
                };
                return match args.get(1) {
                    Some(_) => self.array_callback(source, "map", &args[1..], locals),
                    None => Some(Value::Array(source)),
                };
            }
            self.arguments(&call.arguments, locals)?;
            return Some(Value::Scalar);
        }
        let Some(member) = call.callee.get_inner_expression().as_member_expression() else {
            let f = self.expr(&call.callee, locals)?;
            let args = self.arguments(&call.arguments, locals)?;
            return self.invoke(f, &args, locals);
        };
        let method = member.static_property_name()?;
        let receiver = member.object();
        let object = self.expr(receiver, locals)?;
        if member.optional() && matches!(object, Value::Undefined) {
            return Some(Value::Undefined);
        }
        match object {
            Value::Array(array) => {
                if !self.aliases.receiver_method_is_intact(
                    scoping,
                    receiver,
                    StateReceiverKind::Array,
                    method,
                ) {
                    return None;
                }
                let args = self.arguments(&call.arguments, locals)?;
                match method {
                    "filter" | "map" | "flatMap" | "forEach" | "some" | "every" | "find"
                    | "findIndex" | "findLast" | "findLastIndex" | "reduce" | "reduceRight"
                    | "toSorted" => self.array_callback(array, method, &args, locals),
                    // Sorting in place is only replayable on a receiver created by this
                    // expression; a named array would be reordered again by every replay.
                    "sort"
                        if matches!(
                            receiver.get_inner_expression(),
                            Expression::ArrayExpression(_)
                        ) =>
                    {
                        self.array_callback(array, method, &args, locals)
                    }
                    "join" | "includes" | "indexOf" | "lastIndexOf" | "at" if args.len() <= 2 => {
                        Some(Value::Scalar)
                    }
                    "slice" | "toReversed" | "concat" if args.len() <= 2 => {
                        Some(Value::Array(None))
                    }
                    _ => None,
                }
            }
            Value::Scalar
                if PURE_PRIMITIVE_METHODS.contains(&method)
                    && ["String", "Number", "Boolean"].iter().all(|constructor| {
                        self.aliases.path_is_intact(
                            &StaticAliasPath::unresolved_global((*constructor).to_string())
                                .with_property("prototype".to_string())
                                .with_property(method.to_string()),
                        )
                    }) =>
            {
                let args = self.arguments(&call.arguments, locals)?;
                // `replace` and `replaceAll` invoke a function replacement synchronously.
                for callback in args.iter().filter(|arg| matches!(arg, Value::Function(..))) {
                    self.invoke(*callback, &[Value::Scalar, Value::Scalar], locals)?;
                }
                Some(if method == "split" {
                    Value::Array(None)
                } else {
                    Value::Scalar
                })
            }
            _ => {
                let f = self.member(Some(receiver), object, method, locals)?;
                let args = self.arguments(&call.arguments, locals)?;
                self.invoke(f, &args, locals)
            }
        }
    }

    fn global_is_intact(&self, name: &str) -> bool {
        let mut parts = name.split('.');
        let Some(root) = parts.next() else {
            return false;
        };
        let mut path = StaticAliasPath::unresolved_global(root.to_string());
        for part in parts {
            path = path.with_property(part.to_string());
        }
        self.aliases.path_is_intact(&path)
    }

    fn arguments(
        &mut self,
        arguments: &'a [Argument<'a>],
        locals: &Locals<'a>,
    ) -> Option<Vec<Value<'a>>> {
        arguments
            .iter()
            .map(|arg| self.expr(arg.as_expression()?, locals))
            .collect()
    }

    fn array_callback(
        &mut self,
        array: Option<&'a ArrayExpression<'a>>,
        method: &str,
        args: &[Value<'a>],
        locals: &Locals<'a>,
    ) -> Option<Value<'a>> {
        let callback = *args.first()?;
        let receiver = Value::Array(array);
        let reduce = matches!(method, "reduce" | "reduceRight");
        // A comparator receives two elements rather than an element, index and receiver.
        let compare = matches!(method, "sort" | "toSorted");
        let mut accumulator = args.get(1).copied().filter(|_| reduce);
        let mut previous = None;
        // The shared shape of every element, used for the element `find` returns.
        let mut element: Option<Value<'a>> = None;
        let mut mixed = false;
        let mut visit = |item| {
            match element {
                Some(shape) if !same_input(shape, item) => mixed = true,
                None => element = Some(item),
                _ => {}
            }
            if reduce && accumulator.is_none() {
                accumulator = Some(item);
                return Some(());
            }
            let seed = accumulator.unwrap_or(Value::Unknown);
            if previous.is_some_and(|(last, old_seed)| {
                same_input(item, last) && (!reduce || same_input(seed, old_seed))
            }) {
                return Some(());
            }
            previous = Some((item, seed));
            let result = if compare {
                self.invoke(callback, &[item, item], locals)?
            } else {
                let inputs = [seed, item, Value::Scalar, receiver];
                self.invoke(callback, &inputs[usize::from(!reduce)..], locals)?
            };
            if reduce {
                accumulator = Some(result);
            }
            Some(())
        };
        if let Some(array) = array {
            let mut values = array.elements.iter();
            while let Some(element) =
                if matches!(method, "reduceRight" | "findLast" | "findLastIndex") {
                    values.next_back()
                } else {
                    values.next()
                }
            {
                visit(stored_value(element.as_expression()?))?;
            }
        } else {
            visit(Value::Unknown)?;
            if reduce {
                visit(Value::Unknown)?;
            }
        }
        Some(match method {
            "filter" | "toSorted" | "sort" => receiver,
            "map" | "flatMap" => Value::Array(None),
            "reduce" | "reduceRight" => accumulator?,
            "find" | "findLast" => match element {
                Some(shape) if !mixed => shape,
                _ => Value::Unknown,
            },
            "forEach" => Value::Undefined,
            _ => Value::Scalar,
        })
    }

    fn member(
        &mut self,
        receiver: Option<&Expression<'_>>,
        value: Value<'a>,
        key: &str,
        locals: &Locals<'a>,
    ) -> Option<Value<'a>> {
        match value {
            Value::Props | Value::Reactive => Some(Value::Reactive),
            Value::Array(_) if key == "length" => Some(Value::Scalar),
            Value::Scalar if key == "length" => Some(Value::Scalar),
            Value::Object(o) => {
                if receiver
                    .and_then(|receiver| {
                        static_alias_source_path(self.semantic.scoping(), receiver)
                    })
                    .is_some_and(|p| {
                        !self
                            .aliases
                            .path_is_intact(&p.with_property(key.to_owned()))
                    })
                {
                    return None;
                }
                let mut plain_prototype = true;
                for p in o.properties.iter().rev() {
                    let OxcObjectPropertyKind::ObjectProperty(p) = p else {
                        return None;
                    };
                    if p.computed {
                        return None;
                    }
                    let name = p.key.static_name()?;
                    if name.as_ref() != key {
                        plain_prototype &= name != "__proto__";
                        continue;
                    }
                    return match p.kind {
                        PropertyKind::Get => {
                            let f = self.expr(&p.value, locals)?;
                            self.invoke(f, &[], locals)
                        }
                        PropertyKind::Init
                            if p.method
                                || matches!(
                                    p.value.get_inner_expression(),
                                    Expression::ArrowFunctionExpression(_)
                                        | Expression::FunctionExpression(_)
                                ) =>
                        {
                            self.expr(&p.value, locals)
                        }
                        PropertyKind::Init => Some(stored_value(&p.value)),
                        _ => None,
                    };
                }
                let prototype = StaticAliasPath::unresolved_global("Object".into())
                    .with_property("prototype".into())
                    .with_property(key.into());
                (plain_prototype && self.aliases.path_is_intact(&prototype))
                    .then_some(Value::Unknown)
            }
            _ => None,
        }
    }

    fn invoke(
        &mut self,
        value: Value<'a>,
        args: &[Value<'a>],
        outer: &Locals<'a>,
    ) -> Option<Value<'a>> {
        let Value::Function(params, body, implicit) = value else {
            return None;
        };
        if self.depth >= 12 || params.rest.is_some() {
            return None;
        }
        self.depth += 1;
        let result = self.invoke_body(params, body, implicit, args, outer);
        self.depth -= 1;
        result
    }

    fn invoke_body(
        &mut self,
        params: &'a FormalParameters<'a>,
        body: &'a FunctionBody<'a>,
        implicit: bool,
        args: &[Value<'a>],
        outer: &Locals<'a>,
    ) -> Option<Value<'a>> {
        let mut locals = outer.clone();
        for (index, parameter) in params.items.iter().enumerate() {
            let mut value = args.get(index).copied().unwrap_or(Value::Undefined);
            if let Some(initializer) = &parameter.initializer {
                match value {
                    Value::Undefined => value = self.expr(initializer, &locals)?,
                    Value::Unknown | Value::Reactive => {
                        self.expr(initializer, &locals)?;
                    }
                    _ => {}
                }
            }
            match &parameter.pattern {
                BindingPattern::BindingIdentifier(id) => {
                    locals.insert(id.symbol_id.get()?, value);
                }
                BindingPattern::ObjectPattern(pattern) if pattern.rest.is_none() => {
                    for property in &pattern.properties {
                        if property.computed {
                            return None;
                        }
                        let BindingPattern::BindingIdentifier(id) = &property.value else {
                            return None;
                        };
                        let key = property.key.static_name()?;
                        let field = self.member(None, value, &key, &locals)?;
                        locals.insert(id.symbol_id.get()?, field);
                    }
                }
                _ => return None,
            }
        }
        let (last, preceding) = body.statements.split_last()?;
        for stmt in preceding {
            let Statement::VariableDeclaration(decl) = stmt else {
                if self.control
                    && let Statement::ExpressionStatement(effect) = stmt
                {
                    // The result still observes its captures, but replaying the preceding
                    // work needs the existing strict control-flow diagnostic.
                    self.repeatable = false;
                    self.expr(&effect.expression, &locals);
                    continue;
                }
                return None;
            };
            if decl.kind != VariableDeclarationKind::Const {
                return None;
            }
            for d in &decl.declarations {
                let BindingPattern::BindingIdentifier(id) = &d.id else {
                    return None;
                };
                let value = self.expr(d.init.as_ref()?, &locals)?;
                locals.insert(id.symbol_id.get()?, value);
            }
        }
        let expr = match last {
            Statement::ReturnStatement(r) => r.argument.as_ref()?,
            Statement::ExpressionStatement(e) if implicit => &e.expression,
            _ => return None,
        };
        self.expr(expr, &locals)
    }
}

/// Recover the shape of a value already stored in a literal without executing
/// its initializer again when a callback reads the field or array element.
fn stored_value<'a>(value: &'a Expression<'a>) -> Value<'a> {
    match value.get_inner_expression() {
        Expression::ObjectExpression(object) => Value::Object(object),
        Expression::ArrayExpression(array) => Value::Array(Some(array)),
        Expression::NumericLiteral(_)
        | Expression::StringLiteral(_)
        | Expression::BooleanLiteral(_)
        | Expression::NullLiteral(_)
        | Expression::BigIntLiteral(_) => Value::Scalar,
        _ => Value::Unknown,
    }
}

// Rows with identical plain scalar fields have the same observable dependency
// paths. Certify their callback once regardless of the number of records.
fn scalar_field<'a>(property: &'a OxcObjectPropertyKind<'a>) -> Option<std::borrow::Cow<'a, str>> {
    let OxcObjectPropertyKind::ObjectProperty(p) = property else {
        return None;
    };
    if p.computed
        || p.method
        || p.kind != PropertyKind::Init
        || !matches!(stored_value(&p.value), Value::Scalar)
    {
        return None;
    }
    p.key.static_name().filter(|key| key != "__proto__")
}

fn same_input(left: Value<'_>, right: Value<'_>) -> bool {
    match (left, right) {
        (Value::Scalar, Value::Scalar)
        | (Value::Unknown, Value::Unknown)
        | (Value::Reactive, Value::Reactive)
        | (Value::Undefined, Value::Undefined) => true,
        (Value::Object(a), Value::Object(b)) => {
            std::ptr::eq(a, b)
                || a.properties.len() == b.properties.len()
                    && a.properties.iter().zip(&b.properties).all(|(a, b)| {
                        scalar_field(a).is_some_and(|key| Some(key) == scalar_field(b))
                    })
        }
        _ => false,
    }
}

/// Pure methods of the primitive wrappers. None of them reads anything except its
/// receiver and arguments, apart from a function replacement passed to `replace`.
const PURE_PRIMITIVE_METHODS: &[&str] = &[
    "at",
    "charAt",
    "charCodeAt",
    "codePointAt",
    "concat",
    "endsWith",
    "includes",
    "indexOf",
    "lastIndexOf",
    "localeCompare",
    "normalize",
    "padEnd",
    "padStart",
    "repeat",
    "replace",
    "replaceAll",
    "slice",
    "split",
    "startsWith",
    "substring",
    "toExponential",
    "toFixed",
    "toLocaleLowerCase",
    "toLocaleUpperCase",
    "toLowerCase",
    "toPrecision",
    "toString",
    "toUpperCase",
    "trim",
    "trimEnd",
    "trimStart",
    "valueOf",
];

const PURE_GLOBAL_FUNCTIONS: &[&str] = &[
    "Boolean",
    "Number",
    "String",
    "isFinite",
    "isNaN",
    "parseFloat",
    "parseInt",
];

const PURE_MATH_FUNCTIONS: &[&str] = &[
    "abs", "acos", "asin", "atan", "atan2", "cbrt", "ceil", "cos", "exp", "floor", "hypot", "log",
    "log10", "log2", "max", "min", "pow", "round", "sign", "sin", "sqrt", "tan", "trunc",
];

/// Name an unshadowed global function whose result depends only on its arguments.
pub(super) fn pure_global_call(scoping: &Scoping, callee: &Expression<'_>) -> Option<String> {
    let unresolved = |expression: &Expression<'_>| match expression.get_inner_expression() {
        Expression::Identifier(id) if identifier_symbol(scoping, id).is_none() => {
            Some(id.name.as_str().to_string())
        }
        _ => None,
    };
    match callee.get_inner_expression() {
        Expression::StaticMemberExpression(member) => {
            let object = unresolved(&member.object)?;
            let property = member.property.name.as_str();
            let pure = match object.as_str() {
                "Math" => PURE_MATH_FUNCTIONS.contains(&property),
                "Number" => matches!(property, "isFinite" | "isInteger" | "isNaN"),
                "Array" => matches!(property, "from" | "isArray"),
                _ => false,
            };
            pure.then(|| format!("{object}.{property}"))
        }
        callee => {
            let name = unresolved(callee)?;
            PURE_GLOBAL_FUNCTIONS
                .contains(&name.as_str())
                .then_some(name)
        }
    }
}

/// A reactive binding whose current value the evaluation reads as a whole: an
/// unreassigned `const` or `let` initialized by something other than a function or a
/// literal. Functions and literals are evaluated structurally, so the reads of their
/// bodies and accessors are attributed at each use. A `var` keeps hoisted storage that
/// can be read before its initializer runs, and a reassigned `let` is plain storage.
fn is_opaque_reactive_binding(semantic: &Semantic<'_>, symbol: SymbolId) -> bool {
    if semantic.scoping().symbol_is_mutated(symbol) {
        return false;
    }
    let AstKind::VariableDeclarator(declarator) = semantic.symbol_declaration(symbol).kind() else {
        return false;
    };
    matches!(
        declarator.kind,
        VariableDeclarationKind::Const | VariableDeclarationKind::Let
    ) && declarator.init.as_ref().is_some_and(|init| {
        // `const { f = 0 } = { f: n }` binds the value of a slot, not the literal itself.
        let value = if matches!(declarator.id, BindingPattern::BindingIdentifier(_)) {
            init
        } else if let Some(value) =
            literal_members::destructured_value(semantic, declarator, symbol)
        {
            value
        } else {
            return true;
        };
        !matches!(
            value.get_inner_expression(),
            Expression::ArrowFunctionExpression(_)
                | Expression::FunctionExpression(_)
                | Expression::ObjectExpression(_)
                | Expression::ArrayExpression(_)
                | Expression::NumericLiteral(_)
                | Expression::StringLiteral(_)
                | Expression::BooleanLiteral(_)
        )
    })
}

/// Methods that, on the receivers Fict treats as synchronous callback hosts, invoke a
/// callback argument before returning.
/// Conservative fallback for an expression the evaluation could not model: the reactive
/// bindings read by functions the expression invokes synchronously. A function only
/// created or passed to an unknown call is inert here, exactly as in the evaluation.
struct LexicalCaptures<'a, 's> {
    semantic: &'s Semantic<'a>,
    aliases: &'s StaticHookAliases,
    is_root: &'s dyn Fn(SymbolId, Span) -> bool,
    captured: BTreeSet<SymbolId>,
    /// Late-read analysis needs the exact references reached by this invocation.
    sites: Option<ReadSites<'s>>,
    arguments: invocation::Callbacks<'a>,
    followed: BTreeSet<(NodeId, invocation::Site)>,
    pending: Vec<(NodeId, invocation::Site)>,
    include_direct: bool,
    /// Whether to skip the reads of JSX bindings, which stay live after the evaluation.
    skip_bindings: bool,
    /// A marked resource input keeps a setup projection live. Its reads
    /// subscribe the resource's own effect, never the surrounding effect.
    follow_resource_inputs: bool,
    invoked: bool,
}

struct ReadSites<'s> {
    references: &'s mut Vec<(SymbolId, NodeId)>,
    skip: &'s dyn Fn(NodeId) -> bool,
}

fn in_bindings(symbols: &BTreeSet<SymbolId>) -> impl Fn(SymbolId, Span) -> bool + '_ {
    |symbol, _| symbols.contains(&symbol)
}

/// The same live inputs as a direct request argument, read through a
/// synchronous helper, object getter or iterator callback.
pub(super) fn reads_request_input<'a>(
    semantic: &Semantic<'a>,
    aliases: &StaticHookAliases,
    expression: &Expression<'a>,
    live: &dyn Fn(SymbolId, Span) -> bool,
) -> bool {
    !scan_reads(semantic, aliases, live, false, |scan| {
        scan.visit_expression(expression)
    })
    .is_empty()
}

/// Collect reads at the evaluation site and/or inside the synchronous functions it calls.
pub(super) fn lexical_reads<'a>(
    semantic: &Semantic<'a>,
    aliases: &StaticHookAliases,
    roots: &BTreeSet<SymbolId>,
    expression: &Expression<'a>,
    include_direct: bool,
) -> BTreeSet<SymbolId> {
    scan_reads(
        semantic,
        aliases,
        &in_bindings(roots),
        include_direct,
        |scan| scan.visit_expression(expression),
    )
}

/// Collect the reads whose values the result of `expression` keeps. JSX reads what its attributes
/// and children need again when these change.
pub(super) fn kept_reads<'a>(
    semantic: &Semantic<'a>,
    aliases: &StaticHookAliases,
    roots: &BTreeSet<SymbolId>,
    expression: &Expression<'a>,
) -> BTreeSet<SymbolId> {
    scan_reads(semantic, aliases, &in_bindings(roots), true, |scan| {
        scan.skip_bindings = true;
        scan.follow_resource_inputs = true;
        scan.visit_expression(expression)
    })
}

pub(super) fn getter_reads<'a>(
    semantic: &Semantic<'a>,
    aliases: &StaticHookAliases,
    roots: &BTreeSet<SymbolId>,
    getter: &Expression<'a>,
) -> BTreeSet<SymbolId> {
    scan_reads(semantic, aliases, &in_bindings(roots), false, |scan| {
        scan.invoke(getter, invocation::Site::default())
    })
}

/// Collect what running `function` reads. The body of an async function counts as a whole.
pub(super) fn body_reads<'a>(
    semantic: &Semantic<'a>,
    aliases: &StaticHookAliases,
    roots: &BTreeSet<SymbolId>,
    function: AstKind<'a>,
) -> BTreeSet<SymbolId> {
    scan_reads(semantic, aliases, &in_bindings(roots), true, |scan| {
        visit_body(scan, function)
    })
}

/// Follow only functions that the body invokes. Skipping an expression also
/// excludes the helpers that would be called from it, wherever they are defined.
pub(super) fn body_read_sites<'a>(
    semantic: &Semantic<'a>,
    aliases: &StaticHookAliases,
    roots: &BTreeSet<SymbolId>,
    function: AstKind<'a>,
    skip: &dyn Fn(NodeId) -> bool,
) -> Vec<(SymbolId, NodeId)> {
    let mut references = Vec::new();
    scan_reads(semantic, aliases, &in_bindings(roots), true, |scan| {
        scan.sites = Some(ReadSites {
            references: &mut references,
            skip,
        });
        visit_body(scan, function);
    });
    references
}

fn visit_body<'a>(scan: &mut LexicalCaptures<'a, '_>, function: AstKind<'a>) {
    match function {
        AstKind::ArrowFunctionExpression(function) => {
            scan.visit_formal_parameters(&function.params);
            scan.visit_function_body(&function.body);
        }
        AstKind::Function(function) => {
            scan.visit_formal_parameters(&function.params);
            if let Some(body) = &function.body {
                scan.visit_function_body(body);
            }
        }
        _ => {}
    }
}

fn scan_reads<'a, 's>(
    semantic: &'s Semantic<'a>,
    aliases: &'s StaticHookAliases,
    is_root: &'s dyn Fn(SymbolId, Span) -> bool,
    include_direct: bool,
    start: impl FnOnce(&mut LexicalCaptures<'a, 's>),
) -> BTreeSet<SymbolId> {
    let mut scan = LexicalCaptures {
        semantic,
        aliases,
        is_root,
        captured: BTreeSet::new(),
        sites: None,
        arguments: invocation::Callbacks::with_writes(&aliases.member_writes),
        followed: BTreeSet::new(),
        pending: Vec::new(),
        include_direct,
        skip_bindings: false,
        follow_resource_inputs: false,
        invoked: false,
    };
    start(&mut scan);
    scan.invoked = true;
    while let Some((node, site)) = scan.pending.pop() {
        let target = semantic.nodes().get_node(node).kind();
        let body = match target {
            // Async helpers run synchronously until they suspend.
            AstKind::ArrowFunctionExpression(f) if scan.sites.is_some() => {
                Some((&*f.params, &*f.body))
            }
            AstKind::Function(f) if scan.sites.is_some() && !f.generator => {
                f.body.as_deref().map(|body| (&*f.params, body))
            }
            _ => invocation::synchronous(target),
        };
        if let Some((params, body)) = body {
            for (value, site) in invocation::parameters(
                &mut scan,
                |v| &mut v.arguments,
                semantic,
                params,
                site,
                None,
            ) {
                scan.invoke(value, site);
            }
            scan.visit_function_body(body);
        } else if let AstKind::VariableDeclarator(decl) = target
            && let Some(init) = &decl.init
        {
            scan.invoke(init, site);
        }
    }
    scan.captured
}

impl<'a> LexicalCaptures<'a, '_> {
    // Queue bodies by node and call site. Recursive getters and methods must
    // terminate, but two invocations may evaluate different parameter defaults.
    fn invoke(&mut self, callee: &Expression<'a>, site: invocation::Site) {
        let mut pending = vec![(callee, site)];
        while let Some((source, site)) = pending.pop() {
            for (callee, site) in self.arguments.targets(self.semantic, source, site) {
                if !self.followed.insert((callee.node_id(), site.clone())) {
                    continue;
                }
                match callee {
                    Expression::ArrowFunctionExpression(_) | Expression::FunctionExpression(_) => {
                        self.pending.push((callee.node_id(), site));
                    }
                    Expression::Identifier(id) => {
                        if let Some(symbol) = identifier_symbol(self.semantic.scoping(), id)
                            && (self.include_direct
                                || !(self.is_root)(symbol, id.span)
                                || !self.semantic.scoping().symbol_is_mutated(symbol))
                        {
                            let decl = self.semantic.symbol_declaration(symbol);
                            if let AstKind::VariableDeclarator(d) = decl.kind()
                                && !matches!(d.id, BindingPattern::BindingIdentifier(_))
                            {
                                if let Some(value) =
                                    literal_members::destructured_value(self.semantic, d, symbol)
                                {
                                    pending.push((value, site));
                                }
                            } else if self.followed.insert((decl.id(), site.clone())) {
                                self.pending.push((decl.id(), site));
                            }
                        }
                    }
                    expr if expr.is_member_expression() => {
                        let Some(member) = expr.as_member_expression() else {
                            continue;
                        };
                        if let Some(target) =
                            literal_members::access(self.semantic, member, PropertyKind::Init)
                        {
                            pending.push((target, site));
                        } else if matches!(member.static_property_name(), Some("call" | "apply")) {
                            pending.push((member.object(), site));
                        }
                    }
                    _ => {}
                }
            }
        }
    }
}

pub(super) fn callback_index<'a>(
    semantic: &Semantic<'a>,
    aliases: &StaticHookAliases,
    call: &CallExpression<'a>,
) -> Option<usize> {
    let scoping = semantic.scoping();
    let callee = call.callee.get_inner_expression();
    if invocation::skips_iteration(semantic, call, None)
        && invocation::intact_array_prototypes(aliases)
    {
        return None;
    }
    if pure_global_call(scoping, callee).as_deref() == Some("Array.from") {
        Some(1)
    } else {
        callee
            .get_member_expr()
            .and_then(|m| m.static_property_name())
            .filter(|name| {
                invocation::ARRAY_CALLBACK_METHODS.contains(name)
                    || matches!(*name, "sort" | "replace" | "replaceAll")
            })
            .map(|name| usize::from(matches!(name, "replace" | "replaceAll")))
    }
}

impl<'a> Visit<'a> for LexicalCaptures<'a, '_> {
    fn visit_variable_declarator(&mut self, decl: &VariableDeclarator<'a>) {
        for (value, site) in
            invocation::declaration(self, |v| &mut v.arguments, self.semantic, decl)
        {
            self.invoke(value, site);
        }
    }

    fn visit_object_property_kind(&mut self, entry: &OxcObjectPropertyKind<'a>) {
        if let OxcObjectPropertyKind::SpreadProperty(spread) = entry {
            for getter in self
                .arguments
                .copied_getters(self.semantic, &spread.argument)
            {
                self.invoke(getter, invocation::Site::default());
            }
        }
        oxc::ast_visit::walk::walk_object_property_kind(self, entry);
    }

    fn visit_member_expression(&mut self, member: &MemberExpression<'a>) {
        for getter in self.arguments.getters(self.semantic, member) {
            self.invoke(getter, invocation::Site::new(member.node_id()));
        }
        oxc::ast_visit::walk::walk_member_expression(self, member);
    }

    fn visit_identifier_reference(&mut self, identifier: &IdentifierReference<'a>) {
        if (self.include_direct || self.invoked)
            && let Some(reference) = identifier.reference_id.get()
            && let reference = self.semantic.scoping().get_reference(reference)
            && reference.is_read()
            && let Some(symbol) = reference.symbol_id()
            && (self.is_root)(symbol, identifier.span)
        {
            if let Some(sites) = &mut self.sites {
                sites.references.push((symbol, identifier.node_id()));
            } else {
                self.captured.insert(symbol);
            }
        }
    }

    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        let callee = call.callee.get_inner_expression();
        let callback = if self.follow_resource_inputs
            && self
                .aliases
                .request_getters
                .contains(&(call.span.start, call.span.end))
        {
            Some(0)
        } else {
            callback_index(self.semantic, self.aliases, call)
        };
        for getter in self.arguments.reflected_getters(self.semantic, call) {
            self.invoke(getter, invocation::Site::new(call.node_id()));
        }
        if let Some(path) = static_alias_source_path(
            self.semantic.scoping(),
            literal_members::stored(self.semantic, callee),
        ) && matches!(&path.root,StaticAliasRoot::UnresolvedGlobal(name) if name=="Object")
            && let [method] = path.properties.as_slice()
            && matches!(method.as_str(), "assign" | "entries" | "values")
        {
            for arg in call
                .arguments
                .iter()
                .skip(usize::from(method == "assign"))
                .filter_map(Argument::as_expression)
            {
                for getter in self.arguments.copied_getters(self.semantic, arg) {
                    self.invoke(getter, invocation::Site::default());
                }
                if method != "assign" {
                    break;
                }
            }
        }
        // Inference handles direct call targets and arguments separately. A snapshot
        // must include their reads as well as those inside the invoked function. Calling a
        // function that a derived local holds reads that local.
        let scoping = self.semantic.scoping();
        let holds_function = |id| {
            identifier_symbol(scoping, id)
                .is_some_and(|symbol| scoping.symbol_scope_id(symbol) != scoping.root_scope_id())
        };
        if self.include_direct
            || !matches!(callee, Expression::Identifier(id) if !self.invoked || !holds_function(id))
        {
            self.visit_expression(&call.callee);
        }
        if let Some(target) =
            invocation::reflect_target(self.semantic.scoping(), self.aliases, call)
        {
            self.invoke(target, invocation::Site::reflect(call));
        } else {
            self.invoke(callee, invocation::Site::new(call.node_id.get()));
        }
        for (index, argument) in call.arguments.iter().enumerate() {
            let invoked = callback == Some(index);
            if self.include_direct || !invoked || argument.as_expression().is_none() {
                self.visit_argument(argument);
            }
            if invoked && let Some(argument) = argument.as_expression() {
                self.invoke(argument, invocation::Site::callback(call, index));
            }
        }
    }

    fn visit_expression(&mut self, expression: &Expression<'a>) {
        if self
            .sites
            .as_ref()
            .is_some_and(|sites| (sites.skip)(expression.node_id()))
        {
            return;
        }
        // An array inserts its elements again when it is shown again, but a fragment is empty by
        // then. Only reading the state that it depends on creates a new one.
        let skipped = self.skip_bindings;
        self.skip_bindings &= !matches!(expression, Expression::JSXFragment(_));
        walk_expression(self, expression);
        self.skip_bindings = skipped;
    }

    fn visit_jsx_attribute(&mut self, attribute: &JSXAttribute<'a>) {
        // Creating the element reads its key and its ref.
        let once = matches!(&attribute.name, JSXAttributeName::Identifier(name)
            if matches!(name.name.as_str(), "key" | "ref"));
        if let Some(OxcJsxAttributeValue::ExpressionContainer(container)) = &attribute.value
            && once
            && let Some(value) = container.expression.as_expression()
        {
            self.visit_expression(value);
        } else {
            walk_jsx_attribute(self, attribute);
        }
    }

    fn visit_jsx_spread_attribute(&mut self, attribute: &JSXSpreadAttribute<'a>) {
        if !self.skip_bindings {
            walk_jsx_spread_attribute(self, attribute);
        }
    }

    fn visit_jsx_expression_container(&mut self, container: &JSXExpressionContainer<'a>) {
        if !self.skip_bindings {
            walk_jsx_expression_container(self, container);
        }
    }

    fn visit_function(&mut self, _function: &Function<'a>, _flags: ScopeFlags) {
        // Created, not invoked.
    }

    fn visit_arrow_function_expression(&mut self, _function: &ArrowFunctionExpression<'a>) {
        // Created, not invoked.
    }
}
