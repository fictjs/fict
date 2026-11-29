//! Account for reads performed while evaluating an expression through a lexical callable.
//! Function creation is inert. Only synchronous invocation exposes the captured bindings.
use super::*;
use oxc::ast::ast::{FormalParameters, FunctionBody};

#[derive(Clone, Copy)]
enum Value<'a> {
    Scalar,
    Undefined,
    Unknown,
    Props,
    Array(Option<&'a ArrayExpression<'a>>),
    Object(&'a ObjectExpression<'a>),
    Function(&'a FormalParameters<'a>, &'a FunctionBody<'a>, bool),
}

struct Evaluation<'a, 's> {
    semantic: &'s Semantic<'a>,
    aliases: &'s StaticHookAliases,
    roots: &'s BTreeSet<SymbolId>,
    props: &'s BTreeSet<SymbolId>,
    captured: BTreeSet<SymbolId>,
    depth: u8,
    repeatable: bool,
    control: bool,
    budget: u16,
}

pub(super) fn collect<'a>(
    semantic: &Semantic<'a>,
    states: &BTreeSet<SymbolId>,
    functions: &[FunctionFact],
    hir: &[HirFunction],
    aliases: &StaticHookAliases,
    bindings: &BTreeMap<SymbolId, BindingId>,
) -> BTreeMap<SourceSpan, fict_hir::SynchronousReads> {
    let mut roots = states.clone();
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
    let mut reads = BTreeMap::new();
    if roots.is_empty() {
        return reads;
    }
    for node in semantic.nodes().iter() {
        let control = matches!(
            node.kind(),
            AstKind::IfStatement(_)
                | AstKind::SwitchStatement(_)
                | AstKind::ConditionalExpression(_)
                | AstKind::SwitchCase(_)
        );
        let expression = match node.kind() {
            AstKind::IfStatement(s) => Some(&s.test),
            AstKind::SwitchStatement(s) => Some(&s.discriminant),
            AstKind::ConditionalExpression(e) => Some(&e.test),
            AstKind::SwitchCase(s) => s.test.as_ref(),
            AstKind::VariableDeclarator(d)
                if d.kind == VariableDeclarationKind::Const
                    && matches!(d.id, BindingPattern::BindingIdentifier(_)) =>
            {
                d.init.as_ref()
            }
            _ => None,
        };
        let Some(expr) = expression else {
            continue;
        };
        let mut eval = Evaluation {
            semantic,
            aliases,
            roots: &roots,
            props: &props,
            captured: BTreeSet::new(),
            depth: 0,
            control,
            repeatable: true,
            budget: 192,
        };
        if eval.expr(expr, &BTreeMap::new()).is_some() && !eval.captured.is_empty() {
            reads.insert(
                source_span(expr.get_inner_expression().span()),
                fict_hir::SynchronousReads {
                    bindings: eval
                        .captured
                        .iter()
                        .filter_map(|s| bindings.get(s).copied())
                        .collect(),
                    repeatable: eval.repeatable,
                },
            );
        }
    }
    reads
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
                        Value::Unknown
                    });
                }
                if scoping.symbol_is_mutated(symbol) {
                    return None;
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
                            Expression::ArrayExpression(a) => Some(Value::Array(Some(a))),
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
            Expression::CallExpression(call) => {
                if let Some(member) = call.callee.get_inner_expression().as_member_expression() {
                    let method = member.static_property_name()?;
                    let receiver = member.object();
                    let object = self.expr(receiver, locals)?;
                    if let Value::Array(array) = object {
                        if !self.aliases.receiver_method_is_intact(
                            scoping,
                            receiver,
                            StateReceiverKind::Array,
                            method,
                        ) {
                            return None;
                        }
                        let args = self.arguments(&call.arguments, locals)?;
                        return match method {
                            "filter" | "map" | "some" | "every" | "find" | "findIndex"
                            | "reduce" | "reduceRight" => {
                                self.array_callback(array, method, &args, locals)
                            }
                            "join" => Some(Value::Scalar),
                            _ => None,
                        };
                    }
                    let f = self.member(Some(receiver), object, method, locals)?;
                    let args = self.arguments(&call.arguments, locals)?;
                    self.invoke(f, &args, locals)
                } else {
                    let f = self.expr(&call.callee, locals)?;
                    let args = self.arguments(&call.arguments, locals)?;
                    self.invoke(f, &args, locals)
                }
            }
            e if e.as_member_expression().is_some() => {
                let member = e.as_member_expression()?;
                let value = self.expr(member.object(), locals)?;
                self.member(
                    Some(member.object()),
                    value,
                    member.static_property_name()?,
                    locals,
                )
            }
            _ => None,
        }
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
        let mut accumulator = args.get(1).copied();
        let mut previous = None;
        let mut visit = |item| {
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
            let inputs = [seed, item, Value::Scalar, receiver];
            accumulator = Some(self.invoke(callback, &inputs[usize::from(!reduce)..], locals)?);
            Some(())
        };
        if let Some(array) = array {
            let mut values = array.elements.iter();
            while let Some(element) = if method == "reduceRight" {
                values.next_back()
            } else {
                values.next()
            } {
                visit(stored_value(element.as_expression()?))?;
            }
        } else {
            visit(Value::Unknown)?;
            if reduce {
                visit(Value::Unknown)?;
            }
        }
        Some(match method {
            "filter" => receiver,
            "map" => Value::Array(None),
            "reduce" | "reduceRight" => accumulator?,
            "find" => Value::Unknown,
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
            Value::Props => Some(Value::Unknown),
            Value::Array(_) if key == "length" => Some(Value::Scalar),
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
                    Value::Unknown => {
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
