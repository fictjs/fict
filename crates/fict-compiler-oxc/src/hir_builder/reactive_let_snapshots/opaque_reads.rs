//! Setup code that runs a function of the same component or hook in a way that the read analysis
//! does not follow: members of class instances, iterators, tags, coercions, objects that a local
//! factory returned, and function variables that are assigned later.
//!
//! Such an expression cannot become a derived value, because nothing proves what it reads and how
//! often it may run. The analysis only decides whether it *may* read reactive state.
use super::*;
use hook_results::alternatives;
use oxc::ast::ast::{
    Class, ClassElement, FunctionBody, IdentifierReference, JSXElement, JSXFragment,
    MemberExpression, NewExpression, SpreadElement, TaggedTemplateExpression,
};
use oxc::ast_visit::walk;

/// What a value consists of when its members are not a literal of this file.
enum Origin<'r, 'a> {
    Instance(&'r NewExpression<'a>),
    Class(&'a Class<'a>),
    /// The result of a hook or another function.
    Call(&'r CallExpression<'a>),
}

/// A read of reactive state, or a mention of a local whose functions read it.
pub(super) struct LiveRead {
    position: u32,
    /// Where the function starts that contains the read, or the name of that local.
    function: Option<u32>,
}

#[derive(Default)]
pub(super) struct LiveReads {
    /// Sorted by position.
    reads: Vec<LiveRead>,
    /// Locals that name a function reading reactive state, or a container that holds one.
    pub(super) holders: BTreeSet<SymbolId>,
}

/// Built-in collections store functions but do not run them.
const COLLECTIONS: [&str; 4] = ["Map", "Set", "WeakMap", "WeakSet"];
/// Constructors that keep a callback for later. Their methods do not return what it answers.
const OBSERVERS: [&str; 4] = [
    "IntersectionObserver",
    "MutationObserver",
    "PerformanceObserver",
    "ResizeObserver",
];
/// Methods that operators and templates call on an object.
const COERCIONS: [&str; 3] = ["toString", "valueOf", "toJSON"];

impl<'a> LetSnapshots<'_, 'a> {
    /// Whether evaluating `expr` may run a function that reads reactive state without a call that
    /// the read analysis follows.
    pub(super) fn opaque_read(&self, expr: &Expression<'a>) -> bool {
        !self.collecting_reads.get() && self.opaque_reads(expr).found
    }

    /// Whether `expr` calls a hook and reads a member of the store that it returns.
    pub(super) fn reads_called_hook(&self, expr: &Expression<'a>) -> bool {
        self.opaque_reads(expr).called
    }

    fn opaque_reads(&self, expr: &Expression<'a>) -> OpaqueReads<'_, '_, 'a> {
        let mut visitor = OpaqueReads {
            analysis: self,
            found: false,
            called: false,
        };
        visitor.visit_expression(expr);
        visitor
    }

    /// Whether running a function body evaluates such an expression.
    pub(super) fn opaque_statements(&self, body: &FunctionBody<'a>) -> bool {
        let mut visitor = OpaqueReads {
            analysis: self,
            found: false,
            called: false,
        };
        visitor.visit_function_body(body);
        visitor.found
    }

    /// Whether the binding pattern of `declarator` selects a getter that `opaque_read` covers.
    pub(super) fn opaque_pattern(
        &self,
        declarator: &VariableDeclarator<'a>,
        init: &Expression<'a>,
    ) -> bool {
        !matches!(declarator.id, BindingPattern::BindingIdentifier(_))
            && self.has_defined_reader(init)
            || !matches!(declarator.id, BindingPattern::BindingIdentifier(_))
                && declarator
                    .id
                    .get_binding_identifiers()
                    .into_iter()
                    // An accessor of a hook result stays live under its own name.
                    .filter(|id| !self.names_accessor(id.symbol_id()))
                    .any(|id| {
                        literal_members::slot_path(&declarator.id, id.symbol_id()).is_some_and(
                            |path| {
                                self.member_may_read(
                                    init,
                                    path.into_iter().rev().collect(),
                                    PropertyKind::Get,
                                )
                            },
                        )
                    })
    }

    /// Whether running the member `keys` of `source` may read reactive state. Keys are stored in
    /// reverse order. Members of object and array literals are followed elsewhere.
    fn member_may_read(
        &self,
        source: &Expression<'a>,
        keys: Vec<String>,
        kind: PropertyKind,
    ) -> bool {
        self.origin_may_read(source, keys, kind) == Some(true)
    }

    /// The same for a source that is an instance, a class or the result of a call.
    pub(super) fn origin_may_read(
        &self,
        source: &Expression<'a>,
        mut keys: Vec<String>,
        kind: PropertyKind,
    ) -> Option<bool> {
        let base = literal_members::base(self.semantic, source, &mut keys, &mut BTreeMap::new());
        let origin = match base {
            Some(Expression::NewExpression(new)) => Origin::Instance(new),
            Some(Expression::ClassExpression(class)) => Origin::Class(self.class(class.node_id())),
            Some(Expression::CallExpression(call)) => Origin::Call(call),
            Some(Expression::Identifier(id)) => Origin::Class(self.local_class(id)?),
            Some(
                value @ (Expression::ObjectExpression(_)
                | Expression::ArrayExpression(_)
                | Expression::ConditionalExpression(_)
                | Expression::LogicalExpression(_)),
            ) => return self.part_may_read(value, keys, kind).then_some(true),
            _ => return None,
        };
        Some(match origin {
            Origin::Instance(new) => match self.constructor(new) {
                Some(class) => keys.last().is_some_and(|key| {
                    self.class_member_may_read(class, key, false)
                        || (kind == PropertyKind::Init || has_getter(class, key))
                            && self.receives_readers(self.arguments(new))
                }),
                None => {
                    !self.is_collection(new)
                        && !keys.is_empty()
                        && self.may_read(new.span)
                        && literal_members::callable(self.semantic, &new.callee).is_none()
                }
            },
            Origin::Class(class) => keys
                .last()
                .is_some_and(|key| self.class_member_may_read(class, key, true)),
            Origin::Call(call) => self.result_may_read(call.node_id(), &keys, kind),
        })
    }

    /// The same for a value that a literal stores, as in `{ cart }`, or that a conditional or
    /// logical expression selects, as in `useCart() ?? empty`.
    fn part_may_read(
        &self,
        value: &Expression<'a>,
        mut keys: Vec<String>,
        kind: PropertyKind,
    ) -> bool {
        let id = value.node_id();
        // `var total = total || 0`
        if !self.open_results.borrow_mut().insert(id) {
            return false;
        }
        let value = literal_members::origin(self.semantic, value, &mut keys);
        let reads = value.is_some_and(|value| {
            !matches!(
                value,
                Expression::ObjectExpression(_) | Expression::ArrayExpression(_)
            ) && alternatives(value)
                .into_iter()
                .any(|part| self.origin_may_read(part, keys.clone(), kind) == Some(true))
        });
        self.open_results.borrow_mut().remove(&id);
        reads
    }

    /// Whether `{ ...value }` runs no getter: the hooks and literals of this file that `value`
    /// comes from declare none, as in `return { ...useCounter(), reset }`.
    fn copies_data(&self, value: &Expression<'a>) -> bool {
        alternatives(literal_members::stored(self.semantic, value))
            .into_iter()
            .all(
                |value| match literal_members::stored(self.semantic, value) {
                    Expression::ObjectExpression(object) => {
                        object.properties.iter().all(|property| match property {
                            OxcObjectPropertyKind::ObjectProperty(p) => p.kind != PropertyKind::Get,
                            OxcObjectPropertyKind::SpreadProperty(s) => {
                                self.copies_data(&s.argument)
                            }
                        })
                    }
                    Expression::CallExpression(call) => {
                        let Some(function) = literal_members::callable(self.semantic, &call.callee)
                        else {
                            return false;
                        };
                        // A recursive function adds nothing to what its other results do.
                        if !self.open_results.borrow_mut().insert(call.node_id()) {
                            return true;
                        }
                        let data = literal_members::results_of(function)
                            .into_iter()
                            .all(|result| self.copies_data(result));
                        self.open_results.borrow_mut().remove(&call.node_id());
                        data
                    }
                    _ => false,
                },
            )
    }

    fn arguments(&self, new: &NewExpression<'a>) -> &'a [Argument<'a>] {
        match self.semantic.nodes().get_node(new.node_id()).kind() {
            AstKind::NewExpression(new) => &new.arguments,
            _ => &[],
        }
    }

    fn class_member_may_read(&self, class: &'a Class<'a>, key: &str, r#static: bool) -> bool {
        let mut inherited = true;
        for element in &class.body.body {
            let (name, is_static, span) = match element {
                ClassElement::MethodDefinition(m) => (m.key.static_name(), m.r#static, m.span),
                ClassElement::PropertyDefinition(p) => (p.key.static_name(), p.r#static, p.span),
                ClassElement::AccessorProperty(p) => (p.key.static_name(), p.r#static, p.span),
                _ => continue,
            };
            if is_static == r#static && name.as_deref().is_none_or(|name| name == key) {
                inherited = false;
                let method = match element {
                    ClassElement::MethodDefinition(m) => {
                        Some(self.semantic.nodes().get_node(m.value.node_id.get()).kind())
                    }
                    ClassElement::PropertyDefinition(p) => p
                        .value
                        .as_ref()
                        .and_then(|value| literal_members::callable(self.semantic, value)),
                    _ => None,
                };
                if self.may_read(span) || method.is_some_and(|method| self.opaque_body(method)) {
                    return true;
                }
            }
        }
        inherited
            && class
                .super_class
                .as_ref()
                .is_some_and(|parent| self.may_read(parent.span()))
    }

    /// Whether `new` runs a constructor or field initializer that reads reactive state.
    fn construction_may_read(&self, new: &NewExpression<'a>) -> bool {
        let Some(class) = self.constructor(new) else {
            return literal_members::callable(self.semantic, &new.callee)
                .is_some_and(|function| self.may_read(function.span()));
        };
        class.body.body.iter().any(|element| match element {
            ClassElement::MethodDefinition(m) => m.kind.is_constructor() && self.may_read(m.span),
            ClassElement::PropertyDefinition(p) => {
                !p.r#static
                    && p.value.as_ref().is_some_and(|value| {
                        !matches!(
                            value.get_inner_expression(),
                            Expression::ArrowFunctionExpression(_)
                                | Expression::FunctionExpression(_)
                        ) && self.may_read(value.span())
                    })
            }
            _ => false,
        }) || class
            .super_class
            .as_ref()
            .is_some_and(|parent| self.may_read(parent.span()))
    }

    pub(super) fn constructor(&self, new: &NewExpression<'a>) -> Option<&'a Class<'a>> {
        self.class_named_by(&new.callee)
    }

    /// The class of this file that `value` evaluates to.
    pub(super) fn class_named_by(&self, value: &Expression<'a>) -> Option<&'a Class<'a>> {
        match literal_members::stored(self.semantic, value) {
            Expression::ClassExpression(class) => Some(self.class(class.node_id())),
            Expression::Identifier(id) => self.local_class(id),
            _ => None,
        }
    }

    fn local_class(&self, id: &IdentifierReference<'a>) -> Option<&'a Class<'a>> {
        let symbol = identifier_symbol(self.semantic.scoping(), id)?;
        match self.semantic.symbol_declaration(symbol).kind() {
            AstKind::Class(class) if !self.semantic.scoping().symbol_is_mutated(symbol) => {
                Some(class)
            }
            _ => None,
        }
    }

    fn class(&self, node: NodeId) -> &'a Class<'a> {
        let AstKind::Class(class) = self.semantic.nodes().get_node(node).kind() else {
            unreachable!("a class expression is a class node");
        };
        class
    }

    fn is_collection(&self, new: &NewExpression<'a>) -> bool {
        matches!(new.callee.get_inner_expression(), Expression::Identifier(id)
            if COLLECTIONS.contains(&id.name.as_str())
                && identifier_symbol(self.semantic.scoping(), id).is_none())
    }

    pub(super) fn can_change(&self, symbol: SymbolId) -> bool {
        !self.settled.contains(&symbol) && self.is_source(symbol, &mut BTreeSet::new())
    }

    /// The code and closures inside `span` that read reactive state when they run.
    fn live_reads(&self, span: Span) -> impl Iterator<Item = &LiveRead> {
        let reads = &self.all_live_reads().reads;
        let first = reads.partition_point(|read| read.position < span.start);
        reads[first..]
            .iter()
            .take_while(move |read| read.position < span.end)
    }

    pub(super) fn may_read(&self, span: Span) -> bool {
        self.live_reads(span).next().is_some()
    }

    /// Where the file reads reactive state, or mentions a local whose functions read it.
    pub(super) fn read_positions(&self) -> impl Iterator<Item = u32> {
        self.all_live_reads().reads.iter().map(|read| read.position)
    }

    /// Whether `span` contains or names a function that reads reactive state when it runs.
    pub(super) fn holds_reader(&self, span: Span) -> bool {
        self.live_reads(span)
            .any(|read| read.function.is_some_and(|start| start >= span.start))
    }

    pub(super) fn all_live_reads(&self) -> &LiveReads {
        self.live_reads.get_or_init(|| {
            self.collecting_reads.set(true);
            let reads = self.collect_live_reads();
            self.collecting_reads.set(false);
            reads
        })
    }

    /// The reads of reactive sources, and of the locals whose functions read them. A read that
    /// only computes the next value of the same state is part of a write, and a function stored
    /// as `onChange` runs when an event happens.
    fn collect_live_reads(&self) -> LiveReads {
        let nodes = self.semantic.nodes();
        let sources = self
            .roots
            .iter()
            .copied()
            .filter(|symbol| self.can_change(*symbol));
        let mut pending: Vec<_> = sources.map(|symbol| (symbol, false)).collect();
        let mut seen: BTreeSet<_> = pending.iter().map(|(symbol, _)| *symbol).collect();
        let mut live_reads = LiveReads::default();
        while let Some((symbol, function)) = pending.pop() {
            for reference in self.semantic.symbol_references(symbol) {
                if !reference.is_read()
                    || !function && self.updates_itself(symbol, reference.node_id())
                {
                    continue;
                }
                let read = nodes.get_node(reference.node_id()).kind().span();
                let mut deferred = function;
                let mut inner = function.then_some(read.start);
                let mut holders = Vec::new();
                let mut live = true;
                for ancestor in nodes.ancestors(reference.node_id()) {
                    // Calls of a component or hook are followed through what it returns.
                    let span = ancestor.kind().span();
                    if self.owners.contains_key(&(span.start, span.end)) {
                        break;
                    }
                    if ancestor.kind().is_function_like()
                        || matches!(ancestor.kind(), AstKind::Class(_))
                    {
                        inner.get_or_insert(span.start);
                    }
                    match ancestor.kind() {
                        AstKind::Function(f) => {
                            deferred = true;
                            holders.extend(f.id.as_ref().map(BindingIdentifier::symbol_id));
                        }
                        AstKind::ArrowFunctionExpression(_) => deferred = true,
                        AstKind::Class(class) => {
                            deferred = true;
                            holders.extend(class.id.as_ref().map(BindingIdentifier::symbol_id));
                        }
                        AstKind::VariableDeclarator(declarator) if deferred => holders.extend(
                            declarator
                                .id
                                .get_binding_identifiers()
                                .into_iter()
                                .map(BindingIdentifier::symbol_id),
                        ),
                        AstKind::AssignmentExpression(assignment)
                            if deferred && assignment.right.span().contains_inclusive(read) =>
                        {
                            holders.extend(
                                direct_assignment_target_identifier(&assignment.left)
                                    .and_then(|id| identifier_symbol(self.semantic.scoping(), id)),
                            );
                        }
                        AstKind::ObjectProperty(property)
                            if deferred
                                && property.key.static_name().is_some_and(|name| {
                                    is_event_name(&name) && property.value.span() != span
                                }) =>
                        {
                            live = false;
                            break;
                        }
                        AstKind::CallExpression(call) if self.is_untrack(call) => {
                            // `untrack(() => () => count)` hands out a function that reads later.
                            live = call
                                .arguments
                                .first()
                                .and_then(Argument::as_expression)
                                .and_then(|callback| {
                                    literal_members::returned(self.semantic, callback)
                                })
                                .is_some_and(|value| {
                                    value.is_function() && value.span().contains_inclusive(read)
                                });
                            if !live {
                                break;
                            }
                        }
                        _ => {}
                    }
                    // `handlers.save = () => ...` and `readers.push(() => ...)`.
                    if deferred
                        && let Some(edit) = self.edit(ancestor.id())
                        && self.changes_unknown(edit)
                        && edit
                            .inputs
                            .iter()
                            .any(|input| input.span().contains_inclusive(read))
                        && let Some(symbol) = self.root_symbol(edit.receiver)
                    {
                        holders.extend(self.names_of(symbol));
                    }
                }
                if !live {
                    continue;
                }
                live_reads.reads.push(LiveRead {
                    position: read.start,
                    function: inner,
                });
                for holder in holders {
                    live_reads.holders.insert(holder);
                    if seen.insert(holder) {
                        pending.push((holder, true));
                    }
                }
            }
        }
        live_reads.reads.sort_unstable_by_key(|read| read.position);
        live_reads
    }

    /// Whether `id` is a local of a function that setup calls, and its value comes from an opaque
    /// read: `const total = read(); totals.push(total)`. The locals of a component or hook have
    /// their own analysis.
    fn names_answer(&self, id: &IdentifierReference<'a>) -> bool {
        let Some(symbol) = identifier_symbol(self.semantic.scoping(), id) else {
            return false;
        };
        let declaration = self.semantic.symbol_declaration(symbol);
        let AstKind::VariableDeclarator(declarator) = declaration.kind() else {
            return false;
        };
        if invocation::owner(self.semantic, declaration.id())
            .is_none_or(|home| self.owners.contains_key(&self.function_key(home)))
        {
            return false;
        }
        if let Some(&known) = self.answers().named_answers.borrow().get(&symbol) {
            return known;
        }
        // `total = total + read()`
        let answers = &self.answers().named_answers;
        answers.borrow_mut().insert(symbol, false);
        let answer = declarator
            .init
            .as_ref()
            .is_some_and(|init| self.opaque_read(init))
            || self
                .semantic
                .symbol_references(symbol)
                .filter(|reference| reference.is_write())
                .filter_map(|write| literal_members::assignment(self.semantic, write.node_id()))
                .any(|write| self.opaque_read(&write.right));
        answers.borrow_mut().insert(symbol, answer);
        answer
    }

    /// Whether an operator or template runs a method of the object literal in `id`.
    fn coerces_reader(&self, id: &IdentifierReference<'a>) -> bool {
        let Some(symbol) = identifier_symbol(self.semantic.scoping(), id) else {
            return false;
        };
        let AstKind::VariableDeclarator(declarator) =
            self.semantic.symbol_declaration(symbol).kind()
        else {
            return false;
        };
        let Some(Expression::ObjectExpression(object)) = declarator
            .init
            .as_ref()
            .map(Expression::get_inner_expression)
        else {
            return false;
        };
        let operand = matches!(
            literal_members::outer(self.semantic, id.node_id()).1,
            AstKind::TemplateLiteral(_)
                | AstKind::BinaryExpression(_)
                | AstKind::UnaryExpression(_)
                | AstKind::SpreadElement(_)
                | AstKind::CallExpression(_)
        );
        operand
            && object.properties.iter().any(|property| {
                let OxcObjectPropertyKind::ObjectProperty(property) = property else {
                    return false;
                };
                (property.computed
                    || property
                        .key
                        .static_name()
                        .is_some_and(|name| COERCIONS.contains(&name.as_ref())))
                    && self.may_read(property.span)
            })
    }
}

fn has_getter(class: &Class<'_>, key: &str) -> bool {
    class.body.body.iter().any(|element| {
        matches!(element, ClassElement::MethodDefinition(m)
            if m.kind.is_get() && m.key.static_name().is_none_or(|name| name == key))
    })
}

/// Whether a property holds an event handler by its name, such as `onChange`.
fn is_event_name(name: &str) -> bool {
    name.strip_prefix("on")
        .is_some_and(|event| event.starts_with(|c: char| c.is_ascii_uppercase()))
}

struct OpaqueReads<'c, 's, 'a> {
    analysis: &'c LetSnapshots<'s, 'a>,
    found: bool,
    /// Whether a hook runs in the expression that reads its result.
    called: bool,
}

impl<'a> OpaqueReads<'_, '_, 'a> {
    /// Whether the result of the call can come from a function that it receives and that reads
    /// reactive state, while nothing in this file shows when that function runs.
    fn answers_with_reader(&self, call: &CallExpression<'a>) -> bool {
        let analysis = self.analysis;
        // A known resource runs a marked getter or passes a plain function
        // through as data. late_reads checks the latter's untracked dependencies.
        if analysis.requests.contains(&source_span(call.span))
            && call
                .arguments
                .first()
                .and_then(Argument::as_expression)
                .is_some_and(|input| literal_members::callable(analysis.semantic, input).is_some())
            && analysis.setup_owner(call.node_id()).is_some()
        {
            return false;
        }
        let arguments = || {
            call.arguments.iter().filter(|argument| {
                argument
                    .as_expression()
                    .is_none_or(|argument| !analysis.only_acts(argument))
            })
        };
        let keeps = analysis.only_keeps_functions(call);
        !keeps
            && !analysis.follows_arguments(call)
            && analysis.hands_over_reader(arguments().map(GetSpan::span))
            || (!keeps && analysis.is_unknown_call(call) || analysis.returns_callback_result(call))
                && arguments()
                    .filter_map(Argument::as_expression)
                    .any(|argument| analysis.may_hold_reader(self.alloc(argument)))
    }

    /// Whether the call runs a generator, a function variable that is assigned later, a
    /// function taken out of a collection, or an imported reactive reader.
    fn runs_reader(&self, call: &CallExpression<'a>) -> bool {
        let analysis = self.analysis;
        let semantic = analysis.semantic;
        if analysis
            .imports
            .is_imported_reader(semantic.scoping(), analysis.aliases, &call.callee)
        {
            return true;
        }
        if let Expression::Identifier(id) = call.callee.get_inner_expression()
            && let Some(symbol) = identifier_symbol(semantic.scoping(), id)
        {
            if analysis
                .accessors
                .names
                .get(&symbol)
                .is_some_and(|shape| shape.direct && shape.function)
            {
                return true;
            }
            let declaration = semantic.symbol_declaration(symbol).kind();
            if semantic.scoping().symbol_is_mutated(symbol) {
                return analysis.may_read(id.span)
                    && !matches!(declaration, AstKind::FormalParameter(_))
                    || analysis.receives_reader(&call.callee, &mut BTreeSet::new());
            }
            if matches!(declaration, AstKind::FormalParameter(_)) {
                return analysis.receives_reader(&call.callee, &mut BTreeSet::new());
            }
            if let AstKind::Function(function) = declaration {
                return function.generator && analysis.may_read(function.span);
            }
        }
        if analysis.receives_reader(&call.callee, &mut BTreeSet::new())
            || analysis.runs_stored_reader(self.alloc(&call.callee))
        {
            return true;
        }
        match literal_members::stored(semantic, &call.callee) {
            Expression::FunctionExpression(function) => {
                function.generator && analysis.may_read(function.span)
            }
            Expression::CallExpression(selected) => {
                let Some(member) = selected.callee.get_member_expr() else {
                    return false;
                };
                matches!(
                    literal_members::stored(semantic, member.object()),
                    Expression::NewExpression(new)
                        if analysis.is_collection(new) && analysis.may_read(new.span)
                )
            }
            _ => {
                static_alias_source_path(semantic.scoping(), &call.callee).is_some_and(|path| {
                    matches!(&path.root, StaticAliasRoot::UnresolvedGlobal(root) if root == "JSON")
                        && path.properties == ["stringify"]
                }) && call
                    .arguments
                    .get(1)
                    .is_some_and(|replacer| analysis.may_read(replacer.span()))
            }
        }
    }
}

impl<'a> Visit<'a> for OpaqueReads<'_, '_, 'a> {
    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        let analysis = self.analysis;
        if analysis.is_untrack(call) {
            return;
        }
        self.found |= (analysis.member_may_read(&call.callee, Vec::new(), PropertyKind::Init)
            || self.runs_reader(call)
            || analysis.runs_opaque_body(self.alloc(call))
            || self.answers_with_reader(call))
            && !analysis.drops_answer(call);
        walk::walk_call_expression(self, call);
    }

    fn visit_new_expression(&mut self, new: &NewExpression<'a>) {
        // The handlers of a proxy run when code uses one of its members.
        let keeps = self
            .analysis
            .global_constructor(new)
            .is_some_and(|name| name == "Proxy" || OBSERVERS.contains(&name.as_str()));
        self.found |= self.analysis.construction_may_read(new)
            || !keeps
                && new
                    .arguments
                    .iter()
                    .filter_map(Argument::as_expression)
                    .filter(|argument| !self.analysis.only_acts(argument))
                    .any(|argument| {
                        self.analysis.hands_over_reader([argument.span()])
                            || !self.analysis.is_collection(new)
                                && self.analysis.mentions_reader_parameter(argument.node_id())
                    });
        walk::walk_new_expression(self, new);
    }

    fn visit_tagged_template_expression(&mut self, template: &TaggedTemplateExpression<'a>) {
        let inputs = template.quasi.expressions.iter().map(GetSpan::span);
        self.found |= self.analysis.hands_over_reader(inputs)
            || literal_members::callable(self.analysis.semantic, &template.tag)
                .is_some_and(|tag| self.analysis.may_read(tag.span()));
        walk::walk_tagged_template_expression(self, template);
    }

    fn visit_member_expression(&mut self, member: &MemberExpression<'a>) {
        // `flags[name]` reads a member that no literal declares.
        let key = literal_members::member_key(self.analysis.semantic, member).unwrap_or_default();
        self.called |= self.analysis.reads_called_store(member);
        self.found |= self.called
            || self
                .analysis
                .member_may_read(member.object(), vec![key], PropertyKind::Get)
            || self.analysis.has_defined_reader(member.object())
            || self.analysis.runs_opaque_getter(member);
        walk::walk_member_expression(self, member);
    }

    // The values inside JSX are read again when they change.
    fn visit_jsx_element(&mut self, _: &JSXElement<'a>) {}
    fn visit_jsx_fragment(&mut self, _: &JSXFragment<'a>) {}

    fn visit_spread_element(&mut self, spread: &SpreadElement<'a>) {
        let parent = self.analysis.semantic.nodes().parent_kind(spread.node_id());
        let object = matches!(parent, AstKind::ObjectExpression(_));
        self.found |= !(object && self.analysis.copies_data(&spread.argument))
            && self.analysis.member_may_read(
                &spread.argument,
                vec!["Symbol.iterator".to_owned()],
                PropertyKind::Init,
            );
        walk::walk_spread_element(self, spread);
    }

    fn visit_identifier_reference(&mut self, id: &IdentifierReference<'a>) {
        self.found |= self.analysis.coerces_reader(id) || self.analysis.names_answer(id);
    }

    // A nested function reads state when it runs.
    fn visit_function(&mut self, _: &Function<'a>, _: ScopeFlags) {}
    fn visit_arrow_function_expression(&mut self, _: &ArrowFunctionExpression<'a>) {}
    fn visit_class(&mut self, _: &Class<'a>) {}
}
