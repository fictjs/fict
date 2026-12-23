//! Functions that a function of this file receives and stores.
//!
//! `const listen = read => { listeners.push(read) }` keeps `read` for later. Code that takes a
//! function out of `listeners` and runs it reads what the callers of `listen` have passed.
use super::*;
use oxc::ast::ast::{ClassElement, MemberExpression};

/// The parameters that functions store.
#[derive(Default)]
pub(super) struct StoredParameters {
    /// By the local that takes the parameter, or that names the object which takes it, with the
    /// member that is written when it is known.
    locals: BTreeMap<SymbolId, Vec<(SymbolId, Option<StaticAliasPath>)>>,
    /// By the class or object literal whose methods store the parameter in `this`.
    receivers: BTreeMap<NodeId, Vec<SymbolId>>,
}

/// Where a value is stored.
#[derive(Default)]
struct Places {
    locals: BTreeSet<SymbolId>,
    member: Option<StaticAliasPath>,
    receiver: Option<NodeId>,
}

impl<'a> LetSnapshots<'_, 'a> {
    /// Whether a function of this file has stored a function that reads reactive state, and that
    /// it received, in `symbol`.
    pub(super) fn stores_received_reader(&self, symbol: SymbolId) -> bool {
        self.stored_parameters()
            .locals
            .get(&symbol)
            .into_iter()
            .flatten()
            .any(|(parameter, _)| self.parameter_holds_reader(*parameter))
    }

    /// Whether `callee` is a member that takes such a function, as in `handlers.read()`, or an
    /// element of an array with such functions, as in `listeners[0]()`.
    pub(super) fn runs_received_reader(&self, callee: &Expression<'a>) -> bool {
        let Some(stored) = self
            .root_symbol(callee)
            .and_then(|root| self.stored_parameters().locals.get(&root))
        else {
            return false;
        };
        let mut element = false;
        let mut part = callee.get_inner_expression();
        while let Some(member) = part.get_member_expr() {
            element |= matches!(member, MemberExpression::ComputedMemberExpression(m)
                if !m.expression.is_string_literal());
            part = member.object().get_inner_expression();
        }
        let path = static_alias_source_path(self.semantic.scoping(), callee);
        stored.iter().any(|(parameter, member)| {
            (element || member.is_some() && *member == path)
                && self.parameter_holds_reader(*parameter)
        })
    }

    fn stored_parameters(&self) -> &StoredParameters {
        self.stored_parameters.get_or_init(|| {
            let mut stored = StoredParameters::default();
            let nodes = self.semantic.nodes();
            let mut pending: Vec<_> = nodes
                .iter()
                .filter_map(|node| {
                    let AstKind::IdentifierReference(id) = node.kind() else {
                        return None;
                    };
                    let parameter = identifier_symbol(self.semantic.scoping(), id)?;
                    let declaration = self.semantic.symbol_declaration(parameter).kind();
                    matches!(
                        declaration,
                        AstKind::FormalParameter(_) | AstKind::FormalParameterRest(_)
                    )
                    .then_some((node.id(), parameter))
                })
                .collect();
            let mut seen = BTreeSet::new();
            while let Some((node, parameter)) = pending.pop() {
                if !seen.insert((node, parameter)) {
                    continue;
                }
                let declaration = self.semantic.symbol_declaration(parameter);
                let home = invocation::owner(self.semantic, declaration.id());
                let mut value = node;
                // `total = read()` and `totals = rows.map(read)` store what the function answers.
                let mut answered = matches!(literal_members::outer(self.semantic, value),
                    (value, AstKind::CallExpression(call)) if call.callee.node_id() == value
                        || implicit_reads::callback_index(self.semantic, self.aliases, call)
                            .and_then(|index| call.arguments.get(index))
                            .is_some_and(|callback| callback.node_id() == value));
                loop {
                    if !answered {
                        let places = self.places_that_take(value);
                        for local in places.locals {
                            let parameters = stored.locals.entry(local).or_default();
                            parameters.push((parameter, places.member.clone()));
                            // `const task = () => read(); this.tasks.push(task)`
                            let site = self.semantic.symbol_declaration(local).id();
                            if home
                                .is_some_and(|home| nodes.ancestor_ids(site).any(|id| id == home))
                            {
                                let uses = self.semantic.symbol_references(local);
                                let reads = uses.filter(|reference| reference.is_read());
                                pending.extend(reads.map(|use_| (use_.node_id(), parameter)));
                            }
                        }
                        if let Some(receiver) = places.receiver {
                            let parameters = stored.receivers.entry(receiver).or_default();
                            parameters.push(parameter);
                        }
                    }
                    // `listeners.push(() => read())` stores a function that runs it.
                    match invocation::owner(self.semantic, value) {
                        Some(closure) if Some(closure) != home => value = closure,
                        _ => break,
                    }
                    answered = false;
                }
            }
            stored
        })
    }

    /// The places that take the value at `node`, themselves or in one of their objects, within
    /// the function around it.
    fn places_that_take(&self, node: NodeId) -> Places {
        let nodes = self.semantic.nodes();
        let value = nodes.get_node(node).kind().span();
        let mut places = Places::default();
        for ancestor in nodes.ancestors(node) {
            match ancestor.kind() {
                kind if kind.is_function_like() => break,
                AstKind::VariableDeclarator(declarator) => {
                    let names = declarator.id.get_binding_identifiers();
                    let names = names.into_iter().map(BindingIdentifier::symbol_id);
                    places.locals.extend(names);
                }
                AstKind::AssignmentExpression(assignment)
                    if assignment.right.span().contains_inclusive(value) =>
                {
                    match direct_assignment_target_identifier(&assignment.left) {
                        Some(id) => {
                            let symbol = identifier_symbol(self.semantic.scoping(), id);
                            places.locals.extend(symbol);
                        }
                        None => {
                            let path = || self.stored_path(assignment);
                            places.member = places.member.take().or_else(path);
                        }
                    }
                }
                _ => {}
            }
            if let Some(edit) = self.edit(ancestor.id())
                && (self.changes_unknown(edit) || self.only_acts_on_receiver(edit))
                && edit
                    .inputs
                    .iter()
                    .any(|input| input.span().contains_inclusive(value))
            {
                match self.root_symbol(edit.receiver) {
                    Some(symbol) => places.locals.extend(self.names_of(symbol)),
                    None => {
                        if let Some(this) = root_this(edit.receiver) {
                            let names = self.literal_of_method(this).iter();
                            places
                                .locals
                                .extend(names.flat_map(|&name| self.names_of(name)));
                            places.receiver = places.receiver.or(self.receiver_of(this));
                        }
                    }
                }
            }
        }
        places
    }

    /// The class or object literal whose method uses `this`.
    fn receiver_of(&self, this: NodeId) -> Option<NodeId> {
        let nodes = self.semantic.nodes();
        let mut ancestors = nodes.ancestors(this);
        // An arrow function has the `this` of the code around it.
        let class = ancestors.find(|node| match node.kind() {
            AstKind::Function(_) => {
                !matches!(nodes.parent_kind(node.id()), AstKind::MethodDefinition(_))
            }
            kind => matches!(kind, AstKind::Class(_)),
        });
        class
            .filter(|node| matches!(node.kind(), AstKind::Class(_)))
            .map(oxc::semantic::AstNode::id)
            .or_else(|| self.literal_around(this))
    }

    /// Whether `value` belongs to the `this` of an object or class whose methods have stored a
    /// function that reads reactive state.
    pub(super) fn this_holds_reader(&self, value: &Expression<'a>) -> bool {
        root_this(value).is_some_and(|this| self.this_holds_reader_at(this))
    }

    pub(super) fn this_holds_reader_at(&self, this: NodeId) -> bool {
        self.literal_of_method(this)
            .iter()
            .any(|&name| self.linked_to_reader(name))
            || self
                .receiver_of(this)
                .is_some_and(|receiver| self.receiver_stores_reader(receiver))
    }

    /// Whether `callee` runs a function that a method stored: `this.read()`, `this.readers[0]()`.
    pub(super) fn runs_field_of_this(&self, callee: &Expression<'a>) -> bool {
        let Some(member) = callee.get_member_expr() else {
            return false;
        };
        let field = match member {
            MemberExpression::ComputedMemberExpression(m) => !m.expression.is_string_literal(),
            _ => {
                let object = member.object().get_inner_expression();
                matches!(object, Expression::ThisExpression(this) if member
                    .static_property_name()
                    .is_some_and(|name| !self.names_method(this.node_id.get(), name)))
            }
        };
        field && self.this_holds_reader(callee)
    }

    /// Whether the object literal or class of `this` defines a function under this name.
    fn names_method(&self, this: NodeId, name: &str) -> bool {
        let receiver = self.receiver_of(this);
        match receiver.map(|receiver| self.semantic.nodes().get_node(receiver).kind()) {
            Some(AstKind::Class(class)) => class.body.body.iter().any(|element| {
                matches!(element, ClassElement::MethodDefinition(m)
                    if m.kind.is_method() && m.key.is_specific_static_name(name))
            }),
            Some(AstKind::ObjectExpression(literal)) => literal.properties.iter().any(|property| {
                matches!(property, OxcObjectPropertyKind::ObjectProperty(p)
                    if p.key.is_specific_static_name(name)
                        && literal_members::callable(self.semantic, &p.value).is_some())
            }),
            _ => false,
        }
    }

    /// Whether a method of the object literal or class, or of a class that it extends, stores a
    /// function that reads reactive state in `this`.
    fn receiver_stores_reader(&self, receiver: NodeId) -> bool {
        let mut current = Some(receiver);
        let mut seen = BTreeSet::new();
        while let Some(receiver) = current.filter(|&receiver| seen.insert(receiver)) {
            let stored = self.stored_parameters().receivers.get(&receiver);
            let mut stored = stored.into_iter().flatten();
            if stored.any(|&parameter| self.parameter_holds_reader(parameter)) {
                return true;
            }
            let AstKind::Class(class) = self.semantic.nodes().get_node(receiver).kind() else {
                return false;
            };
            let parent = class.super_class.as_ref();
            current = parent.and_then(|parent| Some(self.class_named_by(parent)?.node_id()));
        }
        false
    }

    /// Calls that may run the method `function` through an object which nothing resolves, such as
    /// `this.add(read)` and `registry.add(read)` for an instance of a class.
    pub(super) fn calls_by_name(
        &self,
        function: NodeId,
    ) -> impl Iterator<Item = &'a CallExpression<'a>> {
        let methods = self.methods_by_name.get_or_init(|| {
            let mut calls = BTreeMap::<_, Vec<_>>::new();
            for node in self.semantic.nodes().iter() {
                if let AstKind::CallExpression(call) = node.kind()
                    && let Some(member) = call.callee.get_member_expr()
                    && let Some(name) = member.static_property_name()
                    && literal_members::possible_function(self.semantic, &call.callee).is_none()
                    && !self.has_known_methods(member.object())
                {
                    calls.entry(name).or_default().push(call);
                }
            }
            calls
        });
        self.method_name(function)
            .and_then(|name| methods.get(name.as_ref()))
            .into_iter()
            .flatten()
            .copied()
    }

    /// The name under which an object literal or a class holds `function`.
    fn method_name(&self, function: NodeId) -> Option<std::borrow::Cow<'a, str>> {
        match literal_members::outer(self.semantic, function).1 {
            AstKind::MethodDefinition(method) => method.key.static_name(),
            AstKind::PropertyDefinition(property) => property.key.static_name(),
            AstKind::ObjectProperty(property) => property.key.static_name(),
            _ => None,
        }
    }
}

/// The `this` from which a member chain starts.
fn root_this(mut value: &Expression<'_>) -> Option<NodeId> {
    loop {
        value = value.get_inner_expression();
        if let Expression::ThisExpression(this) = value {
            return Some(this.node_id.get());
        }
        value = value.get_member_expr()?.object();
    }
}
