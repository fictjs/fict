//! Setup writes that no reactive consumer can observe, but that have no literal slot to follow.
//!
//! `fields` tracks one known property of an object or array literal. This pass covers the writes
//! it cannot address: collection methods (`set.add(n)`), in-place updates and deletions
//! (`o.v++`, `delete o.v`), instances, and writes whose execution rather than value depends on
//! reactive state (`active && list.push('on')`).
//!
//! `const list = [...items]; list.sort()` rebuilds the list whenever `items` changes. A statement
//! that only edits such a derived container becomes a part of the derivation. Any other edit of
//! it is not repeated, and is reported.

mod edits;
mod repeated_effects;
mod whole_reads;

use super::aliases::Reach;
use super::*;
use invocation::owner;
use literal_members::{global_method, outer, stored};
use oxc::ast::ast::{BreakStatement, ClassElement, ContinueStatement, NewExpression};

/// How a setup container is edited and read.
#[derive(Clone, Copy)]
enum Contents {
    /// A plain object: only its own keys matter.
    Object,
    Array,
    /// A standard container whose methods and accessors all expose the edited contents.
    Collection(fn(&str) -> bool),
    /// An instance or call result with unknown methods.
    Opaque,
    /// An instance of a class of this file that extends nothing.
    Instance,
    /// A value taken from a container, or a parameter.
    Unknown,
}

/// One expression that edits the contents of a local container.
pub(super) struct Edit<'a> {
    pub(super) site: NodeId,
    pub(super) receiver: &'a Expression<'a>,
    /// The properties written, when all of them are known.
    pub(super) keys: Option<Vec<String>>,
    pub(super) inputs: Vec<&'a Expression<'a>>,
    pub(super) method: Option<Method>,
}

pub(super) enum Method {
    /// `Object.assign(target, ...)` and similar standard writers.
    Global,
    /// A built-in setter whose receiver is explicit even when its result is used.
    BuiltinSetter,
    Own(String),
}

/// A container created by the owner, under every immutable local that names it.
#[derive(Clone)]
pub(super) struct Container {
    names: BTreeSet<SymbolId>,
    contents: Contents,
    /// The literal that creates it, when its properties can be tracked separately.
    literal: Option<NodeId>,
    home: NodeId,
}

/// A part of setup that runs again when a reactive value it reads changes.
#[derive(Clone, Copy)]
pub(super) struct Replay {
    pub(super) span: Span,
    /// The derived local that holds the result. JSX and live regions have no other consumer.
    pub(super) derived: Option<SymbolId>,
}

/// Whether a method of this name edits some standard container.
pub(super) fn may_edit(method: &str) -> bool {
    // An empty name stands for a computed one.
    method.is_empty()
        || fict_hir::is_mutating_array_method(method)
        || matches!(method, "add" | "append" | "clear" | "delete")
        || method.starts_with("set")
}

impl<'a> LetSnapshots<'_, 'a> {
    /// Whether reactive state decides if, or how often, setup evaluates `node`. Storage declared
    /// at `declaration` is created again with any construct that also encloses it.
    fn varies(
        &self,
        node: NodeId,
        home: NodeId,
        declaration: Span,
        seen: &mut BTreeSet<NodeId>,
    ) -> bool {
        let nodes = self.semantic.nodes();
        let span = nodes.get_node(node).kind().span();
        let decides = |test: &'a Expression<'a>| {
            !test.span().contains_inclusive(span)
                && (self.reads_source(test, &mut BTreeSet::new())
                    || owner(self.semantic, node) != Some(home)
                        && !self.setup_sites(node, home, Some(test)).is_empty())
        };
        for ancestor in nodes.ancestors(node) {
            if ancestor.id() != node && ancestor.kind().span().contains_inclusive(declaration) {
                return false;
            }
            let varies = match ancestor.kind() {
                AstKind::Function(_) | AstKind::ArrowFunctionExpression(_) => {
                    if ancestor.id() == home || !seen.insert(ancestor.id()) {
                        return false;
                    }
                    return self
                        .calls_of(ancestor.id())
                        .into_iter()
                        .any(|(call, callback)| {
                            callback.is_some_and(|index| self.iterates_source(call, index))
                                || self.conditional(call.node_id(), home, declaration, seen)
                        });
                }
                AstKind::LogicalExpression(e) => decides(&e.left),
                AstKind::ConditionalExpression(e) => decides(&e.test),
                AstKind::IfStatement(s) => decides(&s.test),
                AstKind::SwitchStatement(s) => decides(&s.discriminant),
                AstKind::WhileStatement(s) => decides(&s.test),
                AstKind::DoWhileStatement(s) => decides(&s.test),
                AstKind::ForStatement(s) => s.test.as_ref().is_some_and(decides),
                AstKind::ForOfStatement(s) => decides(&s.right),
                AstKind::ForInStatement(s) => decides(&s.right),
                AstKind::TryStatement(s) => {
                    self.selected_by_error(s, span).into_iter().any(|step| {
                        match nodes.get_node(step).kind() {
                            AstKind::ThrowStatement(_) => {
                                seen.insert(step) && self.varies(step, home, declaration, seen)
                            }
                            kind => live_regions::evaluated(kind).is_some_and(decides),
                        }
                    })
                }
                _ => false,
            };
            if varies {
                return true;
            }
        }
        false
    }

    /// Whether the number of callback runs can change. A literal without spreads always has the
    /// same length, even if its elements are reactive.
    fn iterates_source(&self, call: &'a CallExpression<'a>, callback: usize) -> bool {
        let source = if callback == 1 {
            call.arguments.first().and_then(Argument::as_expression)
        } else {
            call.callee.get_member_expr().map(MemberExpression::object)
        };
        source.is_some_and(|source| {
            !matches!(stored(self.semantic, source), Expression::ArrayExpression(a)
                if !a.elements.iter().any(|e| matches!(e, ArrayExpressionElement::SpreadElement(_))))
                && self.reads_source(source, &mut BTreeSet::new())
        })
    }

    /// Whether an earlier `break`, `continue`, `throw` or `return` under reactive control can skip
    /// `node`. An early `return` of the component itself instead makes the rest of it a replayed
    /// branch.
    fn skipped_by_jump(
        &self,
        node: NodeId,
        home: NodeId,
        declaration: Span,
        seen: &mut BTreeSet<NodeId>,
    ) -> bool {
        let nodes = self.semantic.nodes();
        let span = nodes.get_node(node).kind().span();
        let function = owner(self.semantic, node);
        self.jumps
            .get_or_init(|| {
                nodes
                    .iter()
                    .filter(|n| {
                        matches!(
                            n.kind(),
                            AstKind::BreakStatement(_)
                                | AstKind::ContinueStatement(_)
                                | AstKind::ThrowStatement(_)
                                | AstKind::ReturnStatement(_)
                        )
                    })
                    .map(|n| n.id())
                    .collect()
            })
            .iter()
            .filter(|&&jump| {
                nodes.get_node(jump).kind().span().end <= span.start
                    && owner(self.semantic, jump) == function
            })
            .any(|&jump| {
                let kind = nodes.get_node(jump).kind();
                let left = nodes.ancestors(jump).find(|n| match (kind, n.kind()) {
                    (AstKind::BreakStatement(b), AstKind::LabeledStatement(l)) => b
                        .label
                        .as_ref()
                        .is_some_and(|label| label.name == l.label.name),
                    (AstKind::ContinueStatement(c), AstKind::LabeledStatement(l)) => c
                        .label
                        .as_ref()
                        .is_some_and(|label| label.name == l.label.name),
                    (AstKind::BreakStatement(b), AstKind::SwitchStatement(_)) => b.label.is_none(),
                    (AstKind::ThrowStatement(_), AstKind::TryStatement(_)) => true,
                    (AstKind::ThrowStatement(_), _) => false,
                    (AstKind::ReturnStatement(_), _) => {
                        function != Some(home) && Some(n.id()) == function
                    }
                    (
                        AstKind::BreakStatement(BreakStatement { label, .. })
                        | AstKind::ContinueStatement(ContinueStatement { label, .. }),
                        AstKind::ForStatement(_)
                        | AstKind::ForOfStatement(_)
                        | AstKind::ForInStatement(_)
                        | AstKind::WhileStatement(_)
                        | AstKind::DoWhileStatement(_),
                    ) => label.is_none(),
                    _ => false,
                });
                left.is_some_and(|left| left.kind().span().contains_inclusive(span))
                    && self.varies(jump, home, declaration, seen)
            })
    }

    fn conditional(
        &self,
        node: NodeId,
        home: NodeId,
        declaration: Span,
        seen: &mut BTreeSet<NodeId>,
    ) -> bool {
        self.varies(node, home, declaration, seen)
            || self.skipped_by_jump(node, home, declaration, seen)
    }

    /// Whether reactive state decides if, or how often, setup writes `symbol` at `node`.
    pub(super) fn conditional_write(&self, node: NodeId, home: NodeId, symbol: SymbolId) -> bool {
        let declaration = self.semantic.symbol_declaration(symbol).kind().span();
        self.conditional(node, home, declaration, &mut BTreeSet::new())
    }

    /// The part of setup that runs again with `node`, if any.
    pub(super) fn replay(&self, node: NodeId, home: NodeId) -> Option<Replay> {
        let nodes = self.semantic.nodes();
        let mut replay = None;
        for ancestor in nodes.ancestors(node) {
            match ancestor.kind() {
                AstKind::Function(_) | AstKind::ArrowFunctionExpression(_) => {
                    if ancestor.id() == home {
                        break;
                    }
                    // Only a callback that runs during its call belongs to the outer expression.
                    let (value, parent) = outer(self.semantic, ancestor.id());
                    let synchronous = matches!(parent, AstKind::CallExpression(c)
                        if c.callee.node_id() == value
                            || implicit_reads::callback_index(self.semantic, self.aliases, c)
                                .and_then(|i| c.arguments.get(i))
                                .is_some_and(|a| a.node_id() == value));
                    if !synchronous {
                        return None;
                    }
                    replay = None;
                }
                AstKind::JSXExpressionContainer(c) => {
                    let handler = matches!(nodes.parent_kind(ancestor.id()), AstKind::JSXAttribute(a)
                        if matches!(&a.name, JSXAttributeName::Identifier(name)
                            if name.name == "ref" || name.name.starts_with("on")));
                    if !handler
                        && c.expression
                            .as_expression()
                            .is_some_and(|value| self.reads_source(value, &mut BTreeSet::new()))
                    {
                        replay = Some(Replay {
                            span: c.span,
                            derived: None,
                        });
                    }
                }
                AstKind::VariableDeclarator(d)
                    if d.init.as_ref().is_some_and(|init| {
                        // JSX creates nodes once. A write used as a value also runs in place.
                        !matches!(
                            init.get_inner_expression(),
                            Expression::JSXElement(_)
                                | Expression::JSXFragment(_)
                                | Expression::AssignmentExpression(_)
                                | Expression::UpdateExpression(_)
                                | Expression::AwaitExpression(_)
                                | Expression::YieldExpression(_)
                        ) && self.reads_source(init, &mut BTreeSet::new())
                    }) =>
                {
                    let derived =
                        d.id.get_binding_identifiers()
                            .iter()
                            .map(|id| id.symbol_id())
                            .find(|&symbol| {
                                !self.semantic.scoping().symbol_is_mutated(symbol)
                                    && self.is_source(symbol, &mut BTreeSet::new())
                            });
                    if derived.is_some() && !self.ordered.contains(&ancestor.id()) {
                        replay = Some(Replay {
                            span: d.span,
                            derived,
                        });
                    }
                }
                kind => {
                    if let Some(region) = self.region_of(kind) {
                        replay = Some(Replay {
                            span: region.span,
                            derived: None,
                        });
                    }
                }
            }
        }
        replay
    }

    /// Every part of setup that runs `node` again, directly or through a local function.
    pub(super) fn replays(&self, node: NodeId, home: NodeId) -> Rc<[Replay]> {
        if let Some(known) = self.answers().replays.borrow().get(&(node, home)) {
            return known.clone();
        }
        let replays: Rc<[Replay]> = self.find_replays(node, home).into();
        let mut answers = self.answers().replays.borrow_mut();
        answers.insert((node, home), replays.clone());
        replays
    }

    fn find_replays(&self, node: NodeId, home: NodeId) -> Vec<Replay> {
        let mut pending = vec![node];
        let mut seen = BTreeSet::new();
        let mut replays = Vec::new();
        while let Some(node) = pending.pop() {
            if let Some(replay) = self.replay(node, home) {
                replays.push(replay);
            } else if let Some(function) = owner(self.semantic, node)
                && function != home
                && seen.insert(function)
            {
                let calls = self.calls_of(function);
                pending.extend(calls.into_iter().map(|(call, _)| call.node_id()));
            }
        }
        replays
    }

    /// Whether `edit` changes a container of this kind, or one inside it, rather than calling an
    /// unrelated method.
    fn changes(&self, edit: &Edit<'a>, contents: Contents, inside: bool) -> bool {
        let Some(Method::Own(method)) = &edit.method else {
            return true;
        };
        let contents = if inside {
            literal_members::value(self.semantic, edit.receiver)
                .and_then(|receiver| self.contents(receiver))
                .unwrap_or(Contents::Unknown)
        } else {
            contents
        };
        match contents {
            Contents::Object => false,
            Contents::Array => {
                fict_hir::is_mutating_array_method(method)
                    && (self.literal_id(edit.receiver).is_none()
                        || matches!(self.semantic.nodes().get_node(edit.site).kind(),
                            AstKind::CallExpression(c)
                                if c.callee.get_member_expr().and_then(MemberExpression::static_property_name)
                                    != Some(method.as_str())
                                    || self.array_method_intact(c)))
            }
            Contents::Collection(mutates) => mutates(method),
            Contents::Opaque | Contents::Instance | Contents::Unknown => {
                self.only_acts_on_receiver(edit)
                    || fict_hir::is_mutating_array_method(method)
                    || matches!(
                        method.as_str(),
                        "" | "add" | "append" | "clear" | "delete" | "set"
                    )
            }
        }
    }

    /// Whether `edit` calls a method of an array or a standard collection of this file that
    /// changes it.
    pub(super) fn is_standard_edit(&self, edit: &Edit<'a>) -> bool {
        self.contents(edit.receiver).is_some_and(|contents| {
            matches!(contents, Contents::Array | Contents::Collection(_))
                && self.changes(edit, contents, false)
        })
    }

    /// Whether `edit` changes its receiver, when nothing tells what the receiver is.
    pub(super) fn changes_unknown(&self, edit: &Edit<'a>) -> bool {
        match &edit.method {
            Some(Method::Own(method)) => {
                may_edit(method) && self.changes(edit, Contents::Unknown, false)
            }
            _ => true,
        }
    }

    /// The next unconditional write of the same property in setup, which ends this value's life.
    fn next_edit(&self, container: &Container, keys: Option<&[String]>, start: u32) -> u32 {
        let fields = self.fields.get_or_init(|| self.index());
        let (Some([key]), Some(root)) = (keys, container.literal) else {
            return u32::MAX;
        };
        fields
            .overwrites
            .get(&(root, key.clone()))
            .into_iter()
            .flatten()
            .copied()
            .filter(|&end| end > start)
            .min()
            .unwrap_or(u32::MAX)
    }

    /// Whether a use of a container can observe one of `keys`, or any change when unknown.
    fn observes(&self, node: NodeId, contents: Contents, keys: Option<&[String]>) -> bool {
        let nodes = self.semantic.nodes();
        let (value, parent) = outer(self.semantic, node);
        let selected = match parent {
            AstKind::StaticMemberExpression(m) if m.object.node_id() == value => {
                Some(Some(m.property.name.to_string()))
            }
            AstKind::ComputedMemberExpression(m) if m.object.node_id() == value => Some(
                static_from_entries_key_name(stored(self.semantic, &m.expression)),
            ),
            _ => None,
        };
        let called = matches!(nodes.parent_kind(parent.node_id()), AstKind::CallExpression(c)
            if c.callee.node_id() == parent.node_id());
        match (contents, selected) {
            // An opaque value can update in place, as a DOM element does.
            (Contents::Opaque, None) => matches!(
                parent,
                AstKind::SpreadElement(_) | AstKind::CallExpression(_) | AstKind::ForOfStatement(_)
            ),
            (Contents::Opaque | Contents::Instance, Some(Some(name))) => {
                called
                    || keys.is_none_or(|keys| keys.contains(&name))
                    || self.is_instance_getter(node, &name)
            }
            (Contents::Object, Some(Some(name))) => keys.is_none_or(|keys| {
                let object = match parent {
                    AstKind::StaticMemberExpression(m) => &m.object,
                    AstKind::ComputedMemberExpression(m) => &m.object,
                    _ => return false,
                };
                keys.contains(&name)
                    || self.literal_id(object).is_some_and(|literal| {
                        self.reads_through_this(literal, &name, keys, &mut BTreeSet::new())
                    })
            }),
            (Contents::Array, Some(Some(name))) if keys.is_some_and(|keys| keys == ["length"]) => {
                name.parse::<u32>().is_err()
            }
            // `{ ...list }` copies the elements, not the length.
            (Contents::Array, None) if keys.is_some_and(|keys| keys == ["length"]) => {
                !matches!(parent, AstKind::SpreadElement(_))
                    || !matches!(
                        nodes.parent_kind(parent.node_id()),
                        AstKind::ObjectExpression(_)
                    )
            }
            _ => true,
        }
    }

    /// Whether the method or getter `name` of an object literal reads one of `keys` of `this`.
    fn reads_through_this(
        &self,
        literal: NodeId,
        name: &str,
        keys: &[String],
        seen: &mut BTreeSet<String>,
    ) -> bool {
        let nodes = self.semantic.nodes();
        let AstKind::ObjectExpression(object) = nodes.get_node(literal).kind() else {
            return false;
        };
        let member = object
            .properties
            .iter()
            .rev()
            .find_map(|entry| match entry {
                OxcObjectPropertyKind::ObjectProperty(property)
                    if property.key.static_name().as_deref() == Some(name) =>
                {
                    Some(property.value.node_id())
                }
                _ => None,
            });
        let Some(member) = member.filter(|_| seen.insert(name.to_owned())) else {
            return false;
        };
        self.inside(member).any(|node| {
            if !matches!(node.kind(), AstKind::ThisExpression(_))
                || self.literal_around(node.id()) != Some(literal)
            {
                return false;
            }
            let (value, parent) = outer(self.semantic, node.id());
            match parent {
                AstKind::StaticMemberExpression(m) if m.object.node_id() == value => {
                    let name = m.property.name.as_str();
                    let written = literal_members::assignment(self.semantic, m.node_id())
                        .is_some_and(|write| write.operator.is_assign());
                    let shown = !written && !self.only_edits(m.node_id());
                    shown && keys.iter().any(|key| key == name)
                        || self.reads_through_this(literal, name, keys, seen)
                }
                _ => true,
            }
        })
    }

    /// Whether the local at `node` holds an instance of a class of this file with this getter.
    fn is_instance_getter(&self, node: NodeId, name: &str) -> bool {
        let AstKind::IdentifierReference(id) = self.semantic.nodes().get_node(node).kind() else {
            return false;
        };
        let declared = identifier_symbol(self.semantic.scoping(), id)
            .map(|symbol| self.semantic.symbol_declaration(symbol).kind());
        let Some(AstKind::VariableDeclarator(declarator)) = declared else {
            return false;
        };
        let instance = declarator
            .init
            .as_ref()
            .map(|init| stored(self.semantic, init));
        matches!(instance, Some(Expression::NewExpression(new))
        if self.constructor(new).is_some_and(|class| {
            class.body.body.iter().any(|element| {
                matches!(element, ClassElement::MethodDefinition(method)
                    if method.kind.is_get() && method.key.static_name().as_deref() == Some(name))
            })
        }))
    }

    /// Whether a reactive consumer reads the edited contents through any of their local names.
    /// `reader` describes a stored function, which reads its locals when it is called.
    fn reads_contents(
        &self,
        container: &Container,
        keys: Option<&[String]>,
        hook: bool,
        start: u32,
        reader: Option<Reader>,
        pending: &mut Transfers,
    ) -> bool {
        let nodes = self.semantic.nodes();
        let home = container.home;
        let end = self.next_edit(container, keys, start);
        for &symbol in &container.names {
            for reference in self
                .semantic
                .symbol_references(symbol)
                .filter(|r| r.is_read())
            {
                let node = reference.node_id();
                let position = nodes.get_node(node).kind().span().start;
                if owner(self.semantic, node) == Some(home) && !(start..end).contains(&position) {
                    continue;
                }
                if self.observes(node, container.contents, keys)
                    && !self.only_edits(node)
                    && self.is_consumer_read(node, home, hook, reader, (start, end), pending)
                {
                    return true;
                }
            }
        }
        false
    }

    pub(super) fn contents_consumer(
        &self,
        (symbol, keys): (SymbolId, Option<Vec<String>>),
        home: NodeId,
        hook: bool,
        start: u32,
        reader: Option<Reader>,
        pending: &mut Transfers,
    ) -> bool {
        self.container_for(symbol, home).is_some_and(|container| {
            self.reads_contents(&container, keys.as_deref(), hook, start, reader, pending)
        })
    }

    /// Edits of a container by the expressions whose values they store.
    fn edit_inputs(&self) -> &BTreeMap<NodeId, Vec<NodeId>> {
        self.edit_inputs.get_or_init(|| {
            let mut inputs = BTreeMap::<_, Vec<_>>::new();
            for edit in self.edits().values() {
                for input in &edit.inputs {
                    inputs.entry(input.node_id()).or_default().push(edit.site);
                }
            }
            inputs
        })
    }

    /// A value read by setup and stored in a container is read again with that container.
    pub(super) fn forward_edit(
        &self,
        value: NodeId,
        home: NodeId,
        reader: Option<Reader>,
        (start, end): (u32, u32),
        pending: &mut Transfers,
    ) {
        for &site in self.edit_inputs().get(&value).into_iter().flatten() {
            let Some(edit) = self.edit(site) else {
                continue;
            };
            let sites = self.setup_sites(site, home, None);
            for (container, reach) in self.edited(edit).iter() {
                // Any edit of a derived container is reported on its own.
                if container.home != home || self.rebuilt(reach.symbol, home, site) {
                    continue;
                }
                // `forward_field` follows a value into one known slot.
                let storage = if reader.is_none() && self.writes_slot(edit, container) {
                    Storage::Whole
                } else {
                    Storage::Contents
                };
                // Without a known key nothing ends the search, so the first position covers the
                // later ones.
                let positions = if reach.keys.is_none() { 1 } else { usize::MAX };
                for &position in sites.range(start..=end).take(positions) {
                    pending.push((storage(reach.symbol, reach.keys.clone()), position, reader));
                }
            }
        }
    }

    /// Storage outside of a component or hook has its own lifetime.
    pub(super) fn declared_by(&self, symbol: SymbolId, home: NodeId) -> bool {
        owner(self.semantic, self.semantic.symbol_declaration(symbol).id()) == Some(home)
    }

    /// Whether `edit` writes one known slot of the literal that `container` names.
    fn writes_slot(&self, edit: &Edit<'a>, container: &Container) -> bool {
        if (edit.keys.is_none() && edit.method.is_none())
            || container.literal.is_none()
            || !container
                .names
                .iter()
                .all(|&name| self.declared_by(name, container.home))
        {
            return false;
        }
        self.method_assignment(edit)
            || container.literal == self.literal_id(edit.receiver) && {
                let known = self.answers().slots.borrow().get(&edit.site).copied();
                known.unwrap_or_else(|| {
                    let kind = self.semantic.nodes().get_node(edit.site).kind();
                    let slot = self.updates(kind).is_some();
                    self.answers().slots.borrow_mut().insert(edit.site, slot);
                    slot
                })
            }
    }

    /// Whether `edit` is `this.total = value` in a method of an object literal. `validate_fields`
    /// follows it from each call to the receiver.
    fn method_assignment(&self, edit: &Edit<'a>) -> bool {
        let nodes = self.semantic.nodes();
        matches!(
            edit.receiver.get_inner_expression(),
            Expression::ThisExpression(_)
        ) && matches!(nodes.get_node(edit.site).kind(), AstKind::AssignmentExpression(a)
                if a.operator == OxcAssignmentOperator::Assign)
            && owner(self.semantic, edit.site).is_some_and(|method| {
                matches!(nodes.parent_kind(method), AstKind::ObjectProperty(_))
            })
    }

    /// The locals declared with each stored expression, under every immutable alias.
    pub(super) fn holders(&self) -> &BTreeMap<NodeId, Vec<SymbolId>> {
        self.holders.get_or_init(|| {
            let mut holders = BTreeMap::<_, Vec<_>>::new();
            for node in self.semantic.nodes().iter() {
                if let AstKind::VariableDeclarator(d) = node.kind()
                    && let BindingPattern::BindingIdentifier(id) = &d.id
                    && let Some(init) = &d.init
                {
                    let created = stored(self.semantic, init).node_id();
                    holders.entry(created).or_default().push(id.symbol_id());
                }
            }
            holders
        })
    }

    /// The container that `symbol` holds for the setup of `home`.
    fn container_for(&self, symbol: SymbolId, home: NodeId) -> Option<Container> {
        self.container(symbol)
            .map(|container| Container { home, ..container })
            // A value taken from a container, or put into one.
            .or_else(|| {
                (!self.roots.contains(&symbol)).then(|| Container {
                    names: BTreeSet::from([symbol]),
                    contents: Contents::Unknown,
                    literal: None,
                    home,
                })
            })
    }

    /// The components and hooks that keep `symbol` while `write` changes it. A function that is
    /// neither creates new storage for each call. Only the closures it returns can write that
    /// storage later.
    pub(super) fn homes(&self, symbol: SymbolId, write: NodeId) -> BTreeSet<NodeId> {
        let declaration = self.semantic.symbol_declaration(symbol);
        let home = owner(self.semantic, declaration.id());
        if let Some(function) = home {
            if self.owners.contains_key(&self.function_key(function)) {
                return BTreeSet::from([function]);
            }
            let kept = owner(self.semantic, write) != home
                && self
                    .semantic
                    .nodes()
                    .ancestors(write)
                    .any(|ancestor| ancestor.id() == function);
            if !kept {
                return BTreeSet::new();
            }
        }
        self.running_owners(write, home)
    }

    /// The components and hooks whose setup may run `node` without a new call of `home`.
    fn running_owners(&self, node: NodeId, home: Option<NodeId>) -> BTreeSet<NodeId> {
        let mut pending = vec![node];
        let mut seen = BTreeSet::new();
        let mut found = BTreeSet::new();
        while let Some(function) = pending.pop().and_then(|node| owner(self.semantic, node)) {
            if self.owners.contains_key(&self.function_key(function)) {
                found.insert(function);
            } else if Some(function) != home && seen.insert(function) {
                let calls = self.calls_of(function);
                pending.extend(calls.into_iter().map(|(call, _)| call.node_id()));
                let projected = self.projected_arguments(function);
                pending.extend(projected.into_iter().map(|(site, _)| site));
                let hosts = self.handed_functions().get(&function);
                pending.extend(hosts.into_iter().flatten());
            }
        }
        found
    }

    /// The container a local holds, following immutable aliases.
    fn container(&self, symbol: SymbolId) -> Option<Container> {
        if let Some(known) = self.answers().containers.borrow().get(&symbol) {
            return known.clone();
        }
        let container = self.find_container(symbol);
        let mut answers = self.answers().containers.borrow_mut();
        answers.insert(symbol, container.clone());
        container
    }

    fn find_container(&self, symbol: SymbolId) -> Option<Container> {
        let declaration = self.semantic.symbol_declaration(symbol);
        let home = owner(self.semantic, declaration.id()).unwrap_or(NodeId::ROOT);
        let d = match declaration.kind() {
            AstKind::VariableDeclarator(d) => d,
            // Static members.
            AstKind::Class(_) => {
                return Some(Container {
                    names: BTreeSet::from([symbol]),
                    contents: Contents::Opaque,
                    literal: None,
                    home,
                });
            }
            _ => return None,
        };
        let BindingPattern::BindingIdentifier(_) = &d.id else {
            return None;
        };
        let mut names = BTreeSet::from([symbol]);
        if self.state.contains(&symbol) {
            return None;
        }
        if self.semantic.scoping().symbol_is_mutated(symbol) {
            // `let set; set = new Set()` still names one container per assignment.
            let contents = d.init.as_ref().and_then(|v| self.contents(v)).or_else(|| {
                self.semantic
                    .symbol_references(symbol)
                    .filter(|r| r.is_write())
                    .filter_map(|r| literal_members::assignment(self.semantic, r.node_id()))
                    .find_map(|a| self.contents(&a.right))
            })?;
            return Some(Container {
                names,
                contents,
                literal: None,
                home,
            });
        }
        let value = d.init.as_ref()?;
        let contents = self.contents(value)?;
        let created = stored(self.semantic, value).node_id();
        names.extend(self.holders().get(&created).into_iter().flatten().copied());
        // An alias of state names what the state holds, not a container of its own.
        if names.iter().any(|name| self.state.contains(name)) {
            return None;
        }
        Some(Container {
            names,
            contents,
            literal: self.literal_id(value),
            home,
        })
    }

    /// Every immutable local that names the container of `symbol`.
    pub(super) fn names_of(&self, symbol: SymbolId) -> BTreeSet<SymbolId> {
        self.container(symbol)
            .map_or_else(|| BTreeSet::from([symbol]), |container| container.names)
    }

    /// A container that a component or hook creates, with that function and whether it is a
    /// hook. Unless `filled` is set, the container has no contents at first.
    pub(super) fn setup_container(
        &self,
        symbol: SymbolId,
        filled: bool,
    ) -> Option<(SymbolId, NodeId, bool)> {
        let container = self.container(symbol)?;
        let &hook = self.owners.get(&self.function_key(container.home))?;
        if filled {
            return Some((symbol, container.home, hook));
        }
        let AstKind::VariableDeclarator(declarator) =
            self.semantic.symbol_declaration(symbol).kind()
        else {
            return None;
        };
        let empty = match stored(self.semantic, declarator.init.as_ref()?) {
            Expression::ArrayExpression(array) => array.elements.is_empty(),
            Expression::ObjectExpression(object) => object.properties.is_empty(),
            Expression::NewExpression(new) => {
                matches!(
                    container.contents,
                    Contents::Collection(_) | Contents::Array
                ) && new.arguments.is_empty()
            }
            _ => false,
        };
        empty.then_some((symbol, container.home, hook))
    }

    /// The component or hook that builds the container of `symbol` again when its reactive
    /// inputs change, and whether it is a hook.
    pub(super) fn derived_container(&self, symbol: SymbolId) -> Option<(NodeId, bool)> {
        let container = self.container(symbol)?;
        let &hook = self.owners.get(&self.function_key(container.home))?;
        let derived = !matches!(container.contents, Contents::Opaque | Contents::Instance)
            && (self.recomputed(symbol).is_some()
                || !self.semantic.scoping().symbol_is_mutated(symbol)
                    && self.is_source(symbol, &mut BTreeSet::new()));
        derived.then_some((container.home, hook))
    }

    /// Whether the container that `symbol` holds at `site` is built again when its reactive
    /// inputs change. A reassigned local is plain storage, unless it still holds a live value
    /// that a hook returned.
    fn rebuilt(&self, symbol: SymbolId, home: NodeId, site: NodeId) -> bool {
        if !self.is_source(symbol, &mut BTreeSet::new()) {
            return false;
        }
        if !self.semantic.scoping().symbol_is_mutated(symbol) {
            return true;
        }
        let AstKind::VariableDeclarator(d) = self.semantic.symbol_declaration(symbol).kind() else {
            return true;
        };
        let live = d.init.as_ref().is_some_and(|init| {
            matches!(init.get_inner_expression(), Expression::CallExpression(call)
                if self.containers.contains(&source_span(call.span)))
        });
        let start = self.semantic.nodes().get_node(site).kind().span().start;
        live && self
            .next_overwrite(symbol, home, d.span.end)
            .is_none_or(|end| end > start)
    }

    /// The last setup position that edits each local container.
    fn last_edits(&self) -> &BTreeMap<SymbolId, u32> {
        self.last_edits.get_or_init(|| {
            let mut last = BTreeMap::new();
            for edit in self.edits().values() {
                for (container, _) in self.observed(edit).iter() {
                    if let Some(&site) = self.setup_sites(edit.site, container.home, None).last() {
                        for &name in &container.names {
                            let end = last.entry(name).or_insert(site);
                            *end = site.max(*end);
                        }
                    }
                }
            }
            last
        })
    }

    /// Statements that only edit one derived container before anything reads it, by container.
    /// Lowering runs them inside the derivation.
    pub(super) fn derived_edits(
        &self,
        owners: &BTreeMap<(u32, u32), bool>,
        resource_inputs: &BTreeSet<SourceSpan>,
        contracts: &memo_side_effects::RuntimeCallContracts,
    ) -> BTreeMap<SymbolId, Vec<Span>> {
        let nodes = self.semantic.nodes();
        let mut derived = BTreeMap::new();
        if self.roots.is_empty() || owners.is_empty() {
            return derived;
        }
        for &symbol in self.last_edits().keys() {
            let declaration = self.semantic.symbol_declaration(symbol);
            let AstKind::VariableDeclarator(d) = declaration.kind() else {
                continue;
            };
            let Some(init) = &d.init else { continue };
            let Some(container) = self.container(symbol) else {
                continue;
            };
            // `const one = items.find(isFirst); one.done = true` changes an item that others hold.
            if matches!(container.contents, Contents::Opaque | Contents::Instance)
                && !matches!(stored(self.semantic, init), Expression::NewExpression(_))
            {
                continue;
            }
            let home = container.home;
            // Only a declaration directly in the owner body runs once for the statements after it.
            let statement = nodes.parent_node(declaration.id());
            let AstKind::FunctionBody(body) = nodes.parent_kind(statement.id()) else {
                continue;
            };
            if nodes.parent_id(body.node_id.get()) != home
                || !owners.contains_key(&self.function_key(home))
                || self.semantic.scoping().symbol_is_mutated(symbol)
                || !self.is_source(symbol, &mut BTreeSet::new())
                || resource_inputs.contains(&source_span(init.get_inner_expression().span()))
                || self.replay(init.node_id(), home).and_then(|r| r.derived) != Some(symbol)
            {
                continue;
            }
            let uses: BTreeSet<u32> = container
                .names
                .iter()
                .flat_map(|&name| self.semantic.symbol_references(name))
                .flat_map(|reference| {
                    let node = reference.node_id();
                    if owner(self.semantic, node) == Some(home) {
                        BTreeSet::from([nodes.get_node(node).kind().span().end])
                    } else {
                        self.setup_sites(node, home, None)
                    }
                })
                .collect();
            let used = |start: u32, end: u32| uses.range(start..).next().is_some_and(|&u| u <= end);
            if used(d.span.end + 1, statement.kind().span().end) {
                continue;
            }
            let mut edits = Vec::new();
            for next in &body.statements {
                let span = next.span();
                if span.start < d.span.end || !used(span.start, span.end) {
                    continue;
                }
                match next {
                    Statement::ExpressionStatement(edit)
                        if self.repeats(&edit.expression, symbol, &container)
                            && !memo_side_effects::edit_has_effects(
                                &edit.expression,
                                symbol,
                                self.setup_only,
                                self.semantic,
                                contracts,
                            ) =>
                    {
                        edits.push(edit.expression.span());
                    }
                    _ => break,
                }
            }
            if !edits.is_empty() {
                derived.insert(symbol, edits);
            }
        }
        derived
    }

    /// Whether `node` belongs to a statement that runs with its derived container.
    pub(super) fn derived_edit(&self, node: NodeId) -> bool {
        let span = self.semantic.nodes().get_node(node).kind().span();
        let mut edits = self.derived_edits.values().flatten();
        edits.any(|edit| edit.contains_inclusive(span))
    }

    /// Whether `edit` can run again with a rebuilt container: it changes nothing else, and
    /// everything else it reads still has the same value when the derivation runs.
    fn repeats(&self, edit: &'a Expression<'a>, symbol: SymbolId, container: &Container) -> bool {
        let span = edit.span();
        let mut changes = false;
        for node in self.semantic.nodes().iter() {
            let kind = node.kind();
            if !span.contains_inclusive(kind.span()) {
                continue;
            }
            match kind {
                AstKind::AwaitExpression(_)
                | AstKind::YieldExpression(_)
                | AstKind::JSXElement(_)
                | AstKind::JSXFragment(_) => return false,
                // A hook runs once, before the derivation creates the container.
                AstKind::CallExpression(call)
                    if self.runs_once(call)
                        && container.names.iter().any(|&name| {
                            self.semantic.symbol_references(name).any(|read| {
                                let read = self.semantic.nodes().get_node(read.node_id());
                                call.span.contains_inclusive(read.kind().span())
                            })
                        }) =>
                {
                    return false;
                }
                AstKind::IdentifierReference(id) => {
                    if let Some(name) = identifier_symbol(self.semantic.scoping(), id)
                        && name != symbol
                        && !self.settled(name, symbol, span, container.home, &mut BTreeSet::new())
                    {
                        return false;
                    }
                }
                _ => {
                    let Some(edit) = self.edit(node.id()) else {
                        continue;
                    };
                    let Some((root, nested)) = self.receiver_root(edit.receiver) else {
                        continue;
                    };
                    if root == symbol {
                        let changed = self.changes(edit, container.contents, nested.is_some());
                        // `copy[0].done = true` changes an item that others hold too.
                        let created = || {
                            literal_members::value(self.semantic, edit.receiver).is_some_and(
                                |value| {
                                    let declaration = self.semantic.symbol_declaration(symbol);
                                    self.contents(value).is_some()
                                        && declaration
                                            .kind()
                                            .span()
                                            .contains_inclusive(value.span())
                                },
                            )
                        };
                        if changed && nested.is_some() && !created() {
                            return false;
                        }
                        changes |= changed;
                    } else if self
                        .container(root)
                        .is_some_and(|other| self.changes(edit, other.contents, nested.is_some()))
                    {
                        return false;
                    }
                }
            }
        }
        changes
    }

    /// Whether a name used in `span` still means the same when the derivation runs: a reactive
    /// value is tracked, and a plain local must keep its value until setup ends. A function also
    /// needs settled names, and it must not read the container that is being built.
    fn settled(
        &self,
        name: SymbolId,
        container: SymbolId,
        span: Span,
        home: NodeId,
        seen: &mut BTreeSet<SymbolId>,
    ) -> bool {
        let nodes = self.semantic.nodes();
        let declaration = self.semantic.symbol_declaration(name);
        let declared = declaration.kind().span();
        if name == container {
            return false;
        }
        // Module storage is read when the derivation runs, as in any other initializer.
        if span.contains_inclusive(declared)
            || !nodes
                .get_node(home)
                .kind()
                .span()
                .contains_inclusive(declared)
            || self.is_source(name, &mut BTreeSet::new())
            || !seen.insert(name)
        {
            return true;
        }
        if self.semantic.scoping().symbol_is_mutated(name)
            || self
                .last_edits()
                .get(&name)
                .is_some_and(|&last| last > span.start)
        {
            return false;
        }
        let function = match declaration.kind() {
            AstKind::Function(_) => declared,
            AstKind::VariableDeclarator(d) => match &d.init {
                Some(init) => match init.get_inner_expression() {
                    value @ (Expression::ArrowFunctionExpression(_)
                    | Expression::FunctionExpression(_)) => value.span(),
                    _ => return true,
                },
                None => return true,
            },
            _ => return true,
        };
        nodes.iter().all(|node| {
            let AstKind::IdentifierReference(id) = node.kind() else {
                return true;
            };
            !function.contains_inclusive(id.span)
                || identifier_symbol(self.semantic.scoping(), id)
                    .is_none_or(|inner| self.settled(inner, container, function, home, seen))
        })
    }

    /// The containers that `edit` changes, under every local that can observe it.
    pub(super) fn edited(&self, edit: &Edit<'a>) -> Rc<[(Container, Reach)]> {
        if let Some(known) = self.answers().edited.borrow().get(&edit.site) {
            return known.clone();
        }
        let edited: Rc<[_]> = self.find_edited(edit).into();
        let mut answers = self.answers().edited.borrow_mut();
        answers.insert(edit.site, edited.clone());
        edited
    }

    /// The containers through which setup sees `edit` after it was made. A value that a function
    /// fills before it returns is complete for its receiver.
    pub(super) fn observed(&self, edit: &Edit<'a>) -> Rc<[(Container, Reach)]> {
        if let Some(known) = self.answers().observed.borrow().get(&edit.site) {
            return known.clone();
        }
        let edited = self.edited(edit);
        let observed: Rc<[_]> = if edited.is_empty() {
            edited
        } else {
            let observing = self.observing(edit);
            let edited = edited.iter();
            edited
                .filter(|(_, reach)| observing.as_ref().is_none_or(|seen| seen.contains(reach)))
                .cloned()
                .collect()
        };
        let mut answers = self.answers().observed.borrow_mut();
        answers.insert(edit.site, observed.clone());
        observed
    }

    fn find_edited(&self, edit: &Edit<'a>) -> Vec<(Container, Reach)> {
        if matches!(&edit.method, Some(Method::Own(method)) if !may_edit(method))
            && !self.only_acts_on_receiver(edit)
        {
            return Vec::new();
        }
        let reached = self.reached(edit);
        // Without a container that this file creates, nothing proves that the edit changes one.
        if !reached
            .iter()
            .any(|reach| self.container(reach.symbol).is_some())
        {
            return Vec::new();
        }
        let mut edited = Vec::new();
        for reach in reached {
            if self.leaves_no_trace(reach.symbol, edit.site, Some(edit)) {
                continue;
            }
            for home in self.homes(reach.symbol, edit.site) {
                if !self.declared_by(reach.symbol, home)
                    && !self.replays(edit.site, home).is_empty()
                {
                    continue;
                }
                if let Some(container) = self.container_for(reach.symbol, home)
                    && self.changes(edit, container.contents, reach.inside)
                {
                    edited.push((container, reach.clone()));
                }
            }
        }
        edited
    }

    /// Whether a call is made only for its effects.
    pub(super) fn discarded(&self, call: NodeId) -> bool {
        let AstKind::ExpressionStatement(statement) = outer(self.semantic, call).1 else {
            return false;
        };
        let nodes = self.semantic.nodes();
        !self.returned_by_arrow(statement.node_id.get())
            || owner(self.semantic, call).is_some_and(|callback| {
                matches!(outer(self.semantic, callback).1, AstKind::CallExpression(c)
                    if c.callee.get_member_expr().is_some_and(|m| m.static_property_name() == Some("forEach"))
                        && nodes.parent_id(callback) == c.node_id.get())
            })
    }

    /// Whether the call has no other purpose than to change its receiver, as `queue.start(job)`.
    /// No built-in type changes in `forEach` or `map`.
    pub(super) fn only_acts_on_receiver(&self, edit: &Edit<'a>) -> bool {
        self.discarded(edit.site)
            && !matches!(&edit.method, Some(Method::Own(method))
                if fict_hir::is_builtin_read_method(method)
                    && !self.origins.own_methods.contains_key(method))
    }

    /// Whether `reference` only names the receiver of an edit whose result nothing uses, as in
    /// `log.push(value);`.
    pub(super) fn only_edits(&self, reference: NodeId) -> bool {
        let (value, parent) = outer(self.semantic, reference);
        let (AstKind::StaticMemberExpression(_) | AstKind::ComputedMemberExpression(_)) = parent
        else {
            return false;
        };
        let (callee, call) = outer(self.semantic, parent.node_id());
        matches!(call, AstKind::CallExpression(c) if c.callee.node_id() == callee)
            && self.discarded(call.node_id())
            && self.edit(call.node_id()).is_some_and(|edit| {
                edit.receiver.node_id() == value
                    && matches!(&edit.method, Some(Method::Own(method)) if may_edit(method))
            })
    }

    /// The expression to report for an edit. `[a[i], a[j]] = [a[j], a[i]]` is one edit.
    fn edit_span(&self, site: NodeId) -> Span {
        let nodes = self.semantic.nodes();
        let kind = nodes.get_node(site).kind();
        if !matches!(
            kind,
            AstKind::StaticMemberExpression(_) | AstKind::ComputedMemberExpression(_)
        ) {
            return kind.span();
        }
        nodes
            .ancestors(site)
            .find_map(|n| match n.kind() {
                AstKind::AssignmentExpression(a) => Some(a.span),
                AstKind::ForOfStatement(s) => Some(s.left.span()),
                AstKind::ForInStatement(s) => Some(s.left.span()),
                _ => None,
            })
            .unwrap_or_else(|| kind.span())
    }

    pub(super) fn validate_mutations(
        &self,
        owners: &BTreeMap<(u32, u32), bool>,
        diagnostics: &mut Vec<Diagnostic>,
    ) {
        if self.roots.is_empty() || owners.is_empty() {
            return;
        }
        let mut reported: BTreeSet<_> = diagnostics.iter().filter_map(|d| d.primary_span).collect();
        for edit in self.edits().values() {
            if self.derived_edit(edit.site) || self.edits_state(edit) {
                continue;
            }
            let site = source_span(self.edit_span(edit.site));
            for (container, reach) in self.observed(edit).iter() {
                let Some(&hook) = owners.get(&self.function_key(container.home)) else {
                    continue;
                };
                if reported.contains(&site)
                    || !hook && self.in_region_control_flow(edit.site, container.home)
                    || self.rebuilt_around(reach.symbol, edit.site)
                {
                    continue;
                }
                let keys = reach.keys.as_deref();
                if let Some(diagnostic) = self.find_stale(hook, || {
                    self.stale_edit(edit, reach.symbol, container, keys, hook)
                }) {
                    reported.insert(site);
                    diagnostics.push(diagnostic);
                }
            }
        }
    }

    /// Plain locals that setup writes again after a derived value read them. A declaration keeps
    /// the value of a local that it reads itself. The other writes are returned as unsafe sites.
    pub(super) fn later_writes(
        &self,
        owners: &BTreeMap<(u32, u32), bool>,
    ) -> (BTreeMap<SymbolId, Vec<SymbolId>>, BTreeSet<NodeId>) {
        let nodes = self.semantic.nodes();
        let mut kept = BTreeMap::<_, Vec<_>>::new();
        let mut stale = BTreeSet::new();
        if self.roots.is_empty() || owners.is_empty() {
            return (kept, stale);
        }
        for node in nodes.iter() {
            let AstKind::IdentifierReference(id) = node.kind() else {
                continue;
            };
            let Some((site, home, symbol)) = self.local_write(node.id(), id) else {
                continue;
            };
            let Some(&hook) = owners.get(&self.function_key(home)) else {
                continue;
            };
            if self.leaves_no_trace(symbol, site, None) {
                continue;
            }
            let last = self.setup_sites(site, home, None).into_iter().next_back();
            for (read, replay) in self
                .semantic
                .symbol_references(symbol)
                .filter(|reference| reference.is_read())
                .flat_map(|reference| {
                    let read = nodes.get_node(reference.node_id()).kind().span();
                    let replays = self.replays(reference.node_id(), home);
                    let replays = replays.to_vec();
                    replays.into_iter().map(move |replay| (read, replay))
                })
            {
                let later = last.is_some_and(|last| replay.span.end <= last)
                    || self.repeats_together(site, replay.span);
                if !later
                    || self.declared_in(&replay, &BTreeSet::from([symbol]))
                    || self.copied_before(site, symbol, read)
                {
                    continue;
                }
                if replay.span.contains_inclusive(read) && self.keeps(&replay, symbol, home) {
                    for id in self.derived_names(&replay) {
                        let names = kept.entry(id).or_default();
                        if !names.contains(&symbol) {
                            names.push(symbol);
                        }
                    }
                } else if self.consumed(&replay, home, hook) {
                    stale.insert(site);
                }
            }
        }
        (kept, stale)
    }

    /// Whether the write at `site` changes a new copy of the local that `read` captured, as `i++`
    /// does in `for (let i = 0; i < count; i++)`.
    fn copied_before(&self, site: NodeId, symbol: SymbolId, read: Span) -> bool {
        let nodes = self.semantic.nodes();
        let declaration = nodes.parent_id(self.semantic.symbol_declaration(symbol).id());
        let AstKind::ForStatement(statement) = nodes.parent_kind(declaration) else {
            return false;
        };
        matches!(nodes.get_node(declaration).kind(), AstKind::VariableDeclaration(declaration)
            if declaration.kind == VariableDeclarationKind::Let)
            && statement.body.span().contains_inclusive(read)
            && statement.update.as_ref().is_some_and(|update| {
                let written = nodes.get_node(site).kind().span();
                update.span().contains_inclusive(written)
            })
    }

    /// Whether a derived declaration reads `symbol` itself, and only while it runs. A function
    /// declared elsewhere, or one that runs later, shares the local with setup.
    fn keeps(&self, replay: &Replay, symbol: SymbolId, home: NodeId) -> bool {
        let nodes = self.semantic.nodes();
        let mut reads = self
            .semantic
            .symbol_references(symbol)
            .filter(|reference| {
                let span = nodes.get_node(reference.node_id()).kind().span();
                replay.span.contains_inclusive(span)
            })
            .peekable();
        replay.derived.is_some()
            && reads.peek().is_some()
            && reads.all(|reference| {
                !reference.is_write()
                    && self
                        .replay(reference.node_id(), home)
                        .is_some_and(|inner| inner.derived.is_some())
            })
    }

    /// Every name bound by a derived declaration.
    fn derived_names(&self, replay: &Replay) -> Vec<SymbolId> {
        let declaration = replay
            .derived
            .map(|s| self.semantic.symbol_declaration(s).kind());
        let Some(AstKind::VariableDeclarator(d)) = declaration else {
            return Vec::new();
        };
        let names = d.id.get_binding_identifiers();
        names.iter().map(|id| id.symbol_id()).collect()
    }

    /// Whether a loop runs both the write at `node` and `declaration` more than once.
    fn repeats_together(&self, node: NodeId, declaration: Span) -> bool {
        self.semantic.nodes().ancestors(node).any(|n| {
            matches!(
                n.kind(),
                AstKind::ForStatement(_)
                    | AstKind::ForOfStatement(_)
                    | AstKind::ForInStatement(_)
                    | AstKind::WhileStatement(_)
                    | AstKind::DoWhileStatement(_)
            ) && n.kind().span().contains_inclusive(declaration)
        })
    }

    /// A derived value runs again after setup finished. A container that setup edits later, or
    /// storage that the derivation itself changes, no longer holds what the first run saw.
    /// Lowering keeps the value of a local that is only reassigned later.
    pub(super) fn validate_replays(
        &self,
        owners: &BTreeMap<(u32, u32), bool>,
        stale: &BTreeSet<NodeId>,
        diagnostics: &mut Vec<Diagnostic>,
    ) {
        if self.roots.is_empty() || owners.is_empty() {
            return;
        }
        let nodes = self.semantic.nodes();
        let mut reported: BTreeSet<_> = diagnostics.iter().filter_map(|d| d.primary_span).collect();
        for node in nodes.iter() {
            let mut found = stale.contains(&node.id()).then_some((node.id(), false));
            if let AstKind::IdentifierReference(id) = node.kind() {
                if let Some((site, home, symbol)) = self.local_write(node.id(), id)
                    && let Some(&hook) = owners.get(&self.function_key(home))
                    && !self.leaves_no_trace(symbol, site, None)
                    && self.accumulates(site, home, hook, &BTreeSet::from([symbol]))
                {
                    found = Some((site, true));
                }
            } else if let Some(edit) = self.edit(node.id())
                && !self.derived_edit(node.id())
            {
                for (container, reach) in self.observed(edit).iter() {
                    let (symbol, keys) = (reach.symbol, &reach.keys);
                    // Setup has no order to keep for storage outside of it.
                    if self.declared_by(symbol, container.home)
                        && let Some(&hook) = owners.get(&self.function_key(container.home))
                    {
                        // A derived container is rebuilt, so runs do not share its contents.
                        let shared = !self.rebuilt(symbol, container.home, edit.site);
                        if shared
                            && (self.accumulates(edit.site, container.home, hook, &container.names)
                                || self.shows_repeated_edit(
                                    edit.site,
                                    hook,
                                    container,
                                    keys.as_deref(),
                                ))
                        {
                            found = Some((edit.site, true));
                        } else if self.changes_after_read(
                            edit.site,
                            hook,
                            container,
                            keys.as_deref(),
                        ) {
                            found = Some((edit.site, false));
                        }
                    }
                }
            }
            if let Some((site, inside)) = found {
                let span = self.edit_span(site);
                if reported.insert(source_span(span)) {
                    diagnostics.push(replay_diagnostic(span, inside));
                }
            }
        }
    }

    pub(super) fn function_key(&self, function: NodeId) -> (u32, u32) {
        let span = self.semantic.nodes().get_node(function).kind().span();
        (span.start, span.end)
    }

    /// The expression that writes a plain local or parameter through `reference`, and its owner.
    fn local_write(
        &self,
        node: NodeId,
        reference: &IdentifierReference<'a>,
    ) -> Option<(NodeId, NodeId, SymbolId)> {
        let reference = self
            .semantic
            .scoping()
            .get_reference(reference.reference_id.get()?);
        let symbol = reference.symbol_id().filter(|_| reference.is_write())?;
        let declaration = self.semantic.symbol_declaration(symbol);
        if self.state.contains(&symbol)
            || !matches!(
                declaration.kind(),
                AstKind::VariableDeclarator(_) | AstKind::FormalParameter(_)
            )
        {
            return None;
        }
        let site = self.semantic.nodes().ancestors(node).find(|n| {
            matches!(
                n.kind(),
                AstKind::AssignmentExpression(_)
                    | AstKind::UpdateExpression(_)
                    | AstKind::ForOfStatement(_)
                    | AstKind::ForInStatement(_)
            )
        })?;
        Some((site.id(), owner(self.semantic, declaration.id())?, symbol))
    }

    fn consumed(&self, replay: &Replay, home: NodeId, hook: bool) -> bool {
        replay
            .derived
            .is_none_or(|symbol| self.has_consumer(symbol, home, hook, replay.span.end))
    }

    fn declared_in(&self, replay: &Replay, names: &BTreeSet<SymbolId>) -> bool {
        let region = self
            .regions
            .iter()
            .find(|region| region.span == replay.span);
        names.iter().any(|&symbol| {
            let declaration = self.semantic.symbol_declaration(symbol).kind().span();
            replay.span.contains_inclusive(declaration)
                || region.is_some_and(|region| region.outputs.contains(&symbol))
        })
    }

    /// The body of `x => expression` is a statement whose value is the result.
    pub(super) fn returned_by_arrow(&self, statement: NodeId) -> bool {
        let nodes = self.semantic.nodes();
        matches!(nodes.parent_kind(statement), AstKind::FunctionBody(body)
            if matches!(nodes.parent_kind(body.node_id.get()),
                AstKind::ArrowFunctionExpression(f) if f.expression))
    }

    /// Whether a derivation reads what its own previous run wrote at `site`. A plain assignment
    /// does not read its target.
    fn accumulates(
        &self,
        site: NodeId,
        home: NodeId,
        hook: bool,
        names: &BTreeSet<SymbolId>,
    ) -> bool {
        let nodes = self.semantic.nodes();
        let write = nodes.get_node(site).kind().span();
        let writer = owner(self.semantic, site);
        // `count += 1;` alone does not make the result depend on the earlier runs.
        let discarded = |node: NodeId| {
            let mut current = node;
            loop {
                let (_, parent) = outer(self.semantic, current);
                match parent {
                    AstKind::ExpressionStatement(statement) => {
                        return !self.returned_by_arrow(statement.node_id.get());
                    }
                    AstKind::UpdateExpression(_) | AstKind::AssignmentExpression(_)
                        if parent.span().contains_inclusive(write) =>
                    {
                        current = parent.node_id();
                    }
                    _ => return false,
                }
            }
        };
        let reads: Vec<_> = names
            .iter()
            .flat_map(|&symbol| self.semantic.symbol_references(symbol))
            .filter(|reference| reference.is_read())
            .map(|reference| reference.node_id())
            .filter(|&node| !discarded(node) && !self.only_edits(node))
            .collect();
        if reads.is_empty() {
            return false;
        }
        self.replays(site, home).iter().any(|replay| {
            // A derivation can also run the write in a local function that it calls.
            let direct = replay.span.contains_inclusive(write);
            !self.declared_in(replay, names)
                && reads.iter().any(|&node| {
                    if direct {
                        let read = nodes.get_node(node).kind().span();
                        replay.span.contains_inclusive(read)
                    } else {
                        owner(self.semantic, node) == writer
                    }
                })
                && self.consumed(replay, home, hook)
        })
    }

    /// Whether a consumer outside of a derivation reads what each run of the derivation edits.
    fn shows_repeated_edit(
        &self,
        site: NodeId,
        hook: bool,
        container: &Container,
        keys: Option<&[String]>,
    ) -> bool {
        let home = container.home;
        self.replays(site, home).iter().any(|replay| {
            let mut pending = Vec::new();
            !self.declared_in(replay, &container.names)
                && (self.reads_contents(container, keys, hook, replay.span.end, None, &mut pending)
                    || self.follow_transfers(home, hook, pending))
        })
    }

    fn changes_after_read(
        &self,
        site: NodeId,
        hook: bool,
        container: &Container,
        keys: Option<&[String]>,
    ) -> bool {
        let home = container.home;
        let Some(last) = self.setup_sites(site, home, None).into_iter().next_back() else {
            return false;
        };
        container
            .names
            .iter()
            .flat_map(|&symbol| self.semantic.symbol_references(symbol))
            .filter(|reference| {
                reference.is_read()
                    && self.observes(reference.node_id(), container.contents, keys)
                    && !self.only_edits(reference.node_id())
            })
            .flat_map(|reference| self.replays(reference.node_id(), home).to_vec())
            .any(|replay| {
                replay.span.end <= last
                    && !self.declared_in(&replay, &container.names)
                    && self.consumed(&replay, home, hook)
            })
    }

    fn stale_edit(
        &self,
        edit: &Edit<'a>,
        symbol: SymbolId,
        container: &Container,
        keys: Option<&[String]>,
        hook: bool,
    ) -> Option<Diagnostic> {
        let home = container.home;
        // `const rows = build(items)` edits the rows while it builds them, and does so again.
        let declaration = self.semantic.symbol_declaration(symbol).kind().span();
        let handed = self.handed_sites(edit.site, home);
        let mut sites = self.setup_sites(edit.site, home, None);
        sites.extend(handed.iter().map(|site| site.position));
        sites.retain(|&site| !(declaration.start..=declaration.end).contains(&site));
        if sites.is_empty() {
            return None;
        }
        let span = self.edit_span(edit.site);
        let derived = self.rebuilt(symbol, home, edit.site);
        let slot = self.writes_slot(edit, container);
        let reads = edit
            .inputs
            .iter()
            .any(|value| !self.setup_sites(edit.site, home, Some(value)).is_empty());
        let reactive = !slot && reads
            || !handed.is_empty()
                && (handed.iter().any(|site| site.varies)
                    || edit
                        .inputs
                        .iter()
                        .any(|value| self.reads_source(value, &mut BTreeSet::new())));
        if !derived && !reactive && !self.conditional_write(edit.site, home, symbol) {
            // `validate_fields` already followed the reads of the slot that the edit writes.
            return (slot
                && reads
                && (self.growth_is_read(edit, container, hook, &sites)
                    || self.whole_is_read(container, keys, hook, &sites)))
            .then(|| edit_diagnostic(span, false));
        }
        let keys = keys.map(<[String]>::to_vec);
        let first = if keys.is_none() { 1 } else { usize::MAX };
        let pending = sites
            .into_iter()
            .take(first)
            .map(|start| (Storage::Contents(symbol, keys.clone()), start, None))
            .collect();
        self.follow_transfers(home, hook, pending)
            .then(|| edit_diagnostic(span, derived))
    }
}

pub(super) fn edit_diagnostic(site: Span, derived: bool) -> Diagnostic {
    let message = if derived {
        "This edit changes a derived container during setup. The container is rebuilt when its reactive inputs change, and the edit is not repeated."
    } else {
        "This edit of a plain local container depends on reactive state but runs once during setup. Consumers of the container cannot observe later changes."
    };
    Diagnostic::new(
        DiagnosticCode::new("FICT-R006").expect("diagnostic literal"),
        DiagnosticSeverity::Warning,
        message,
    )
    .with_primary_span(source_span(site))
    .with_guarantee_class(GuaranteeClass::Fallback)
    .with_help("build the finished container in one derived `const` (for example with spread, map, filter or toSorted, or in a function that returns it), or use untrack(() => ...) for an intentional snapshot")
}

fn replay_diagnostic(site: Span, inside: bool) -> Diagnostic {
    let message = if inside {
        "A derived value changes a local declared outside it. Every recomputation starts from the previous result instead of the initial value."
    } else {
        "This changes a value that a derived value already read. A derived value runs when it is first used and again when its inputs change, so it sees the change."
    };
    Diagnostic::new(
        DiagnosticCode::new("FICT-R006").expect("diagnostic literal"),
        DiagnosticSeverity::Warning,
        message,
    )
    .with_primary_span(source_span(site))
    .with_guarantee_class(GuaranteeClass::Fallback)
    .with_help(if inside {
        "declare the accumulator inside the derivation, for example in reduce or in a function that returns the result"
    } else {
        "make every change before the derived value reads it, or give the derived value its own copy"
    })
}
