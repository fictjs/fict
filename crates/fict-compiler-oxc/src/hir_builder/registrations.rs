//! Declarations that hand a function to a function of this file which keeps it or its answer.
//!
//! `const stop = watch(() => save(count))` runs `watch` once and where it stands, like a call of
//! an imported function. When `watch` also runs the function at once, the read analysis proves a
//! read of `count`. A derived `stop` would run `watch` when something first uses it, and register
//! the function again for each new `count`.
//!
//! The same holds for a callback that changes a local around it: `each(rows, row => { sum += row })`.
//!
//! A function that only computes its result, such as `sum(rows, row => row.price * rate)`, leaves
//! nothing behind. Its result stays a derived value.
use super::*;
use literal_members::{callable, outer, possible_function};
use oxc::syntax::node::NodeId;
use value_origins::{ValueOrigins, edits_receiver};

/// Standard objects whose functions run what they receive at once, or not at all.
const INERT: [&str; 5] = ["Array", "JSON", "Object", "Reflect", "console"];

/// The declarations that run such a call once. `sources` are the reactive bindings.
pub(super) fn declarations(
    origins: &ValueOrigins<'_, '_>,
    aliases: &StaticHookAliases,
    sources: &BTreeSet<SymbolId>,
) -> BTreeSet<NodeId> {
    let semantic = origins.semantic;
    let search = Registrations {
        semantic,
        aliases,
        origins: *origins,
    };
    let mut found = BTreeSet::new();
    for node in semantic.nodes().iter() {
        let AstKind::CallExpression(call) = node.kind() else {
            continue;
        };
        let Some(function) = callable(semantic, &call.callee) else {
            continue;
        };
        // A hook runs once anyway.
        let span = function.span();
        if origins.owners.contains(&(span.start, span.end)) {
            continue;
        }
        let reads = |argument: &Expression<'_>| -> BTreeSet<_> {
            search
                .functions_in(argument)
                .flat_map(|function| {
                    implicit_reads::getter_reads(semantic, aliases, sources, function)
                })
                .collect()
        };
        let arguments = call.arguments.iter().filter_map(Argument::as_expression);
        let read: BTreeSet<_> = arguments.flat_map(reads).collect();
        if read.is_empty() {
            continue;
        }
        // `cached(id, () => load(id))` reads `id` itself, so a new `id` runs it again.
        if let Some(declaration) = search.declaration(node.id())
            && !search.reads_directly(declaration, sources)
        {
            let received = search.receivers(function, call, |argument| {
                search.functions_in(argument).next().is_some()
            });
            let mut passed = call
                .arguments
                .iter()
                .filter_map(Argument::as_expression)
                .flat_map(|argument| search.functions_in(argument))
                .filter_map(|argument| callable(semantic, argument));
            let evaluation = Registrations {
                origins: ValueOrigins {
                    repeated: Some(semantic.nodes().get_node(declaration).kind().span()),
                    ..*origins
                },
                ..search
            };
            let mut seen = BTreeSet::new();
            if evaluation.leaves_traces(function, received, &mut seen)
                || passed
                    .any(|callback| evaluation.leaves_traces(callback, BTreeSet::new(), &mut seen))
            {
                found.insert(declaration);
            }
        }
    }
    found
}

struct Registrations<'s, 'a> {
    semantic: &'s Semantic<'a>,
    aliases: &'s StaticHookAliases,
    /// Treats an object as new if the declaration creates it.
    origins: ValueOrigins<'s, 'a>,
}

impl<'a> Registrations<'_, 'a> {
    /// The declaration whose initializer runs `node`, with no function in between.
    fn declaration(&self, node: NodeId) -> Option<NodeId> {
        self.semantic
            .nodes()
            .ancestors(node)
            .take_while(|ancestor| !ancestor.kind().is_function_like())
            .find(|ancestor| matches!(ancestor.kind(), AstKind::VariableDeclarator(_)))
            .map(|declarator| declarator.id())
    }

    /// Whether the declaration reads a reactive binding outside of nested functions.
    fn reads_directly(&self, declaration: NodeId, sources: &BTreeSet<SymbolId>) -> bool {
        let nodes = self.semantic.nodes();
        let span = nodes.get_node(declaration).kind().span();
        let home = invocation::owner(self.semantic, declaration);
        sources.iter().any(|&source| {
            self.semantic.symbol_references(source).any(|reference| {
                let node = reference.node_id();
                span.contains_inclusive(nodes.get_node(node).kind().span())
                    && invocation::owner(self.semantic, node) == home
            })
        })
    }

    /// The functions that an argument passes, itself or in a literal.
    fn functions_in<'r>(
        &self,
        argument: &'r Expression<'a>,
    ) -> impl Iterator<Item = &'r Expression<'a>> {
        let mut pending = vec![argument.get_inner_expression()];
        let mut functions = Vec::new();
        while let Some(value) = pending.pop() {
            match value {
                Expression::ObjectExpression(object) => {
                    pending.extend(object.properties.iter().filter_map(|property| {
                        let OxcObjectPropertyKind::ObjectProperty(property) = property else {
                            return None;
                        };
                        Some(property.value.get_inner_expression())
                    }));
                }
                Expression::ArrayExpression(array) => pending.extend(
                    array
                        .elements
                        .iter()
                        .filter_map(|element| element.as_expression())
                        .map(Expression::get_inner_expression),
                ),
                value if callable(self.semantic, value).is_some() => functions.push(value),
                _ => {}
            }
        }
        functions.into_iter()
    }

    /// The parameters of `function` for which `call` passes an argument that `takes` accepts.
    fn receivers(
        &self,
        function: AstKind<'a>,
        call: &CallExpression<'a>,
        takes: impl Fn(&Expression<'a>) -> bool,
    ) -> BTreeSet<SymbolId> {
        let parameters = match function {
            AstKind::ArrowFunctionExpression(function) => &function.params,
            AstKind::Function(function) => &function.params,
            _ => return BTreeSet::new(),
        };
        let taken = |index: usize| match call.arguments.get(index) {
            Some(argument) => argument.as_expression().is_none_or(&takes),
            None => false,
        };
        let items = parameters.items.iter().enumerate();
        let mut patterns: Vec<_> = items
            .filter(|(index, _)| taken(*index))
            .map(|(_, parameter)| &parameter.pattern)
            .collect();
        if let Some(rest) = &parameters.rest
            && (parameters.items.len()..call.arguments.len()).any(taken)
        {
            patterns.push(&rest.rest.argument);
        }
        patterns
            .into_iter()
            .flat_map(BindingPattern::get_binding_identifiers)
            .map(BindingIdentifier::symbol_id)
            .collect()
    }

    /// Whether running `function` changes storage outside of it, or hands one of the functions
    /// in `received` to code outside of this file.
    fn leaves_traces(
        &self,
        function: AstKind<'a>,
        received: BTreeSet<SymbolId>,
        seen: &mut BTreeSet<(NodeId, BTreeSet<SymbolId>)>,
    ) -> bool {
        if !seen.insert((function.node_id(), received.clone())) {
            return false;
        }
        let span = function.span();
        let nodes = self.semantic.nodes();
        nodes.iter().any(|node| {
            let kind = node.kind();
            if !span.contains_inclusive(kind.span()) || !self.runs_with(node.id(), function) {
                return false;
            }
            match kind {
                AstKind::IdentifierReference(id) => id.reference_id.get().is_some_and(|id| {
                    let reference = self.semantic.scoping().get_reference(id);
                    reference.is_write()
                        && reference
                            .symbol_id()
                            .is_none_or(|symbol| !self.origins.is_visible_here(symbol, node.id()))
                }),
                AstKind::StaticMemberExpression(member) => {
                    self.is_written(node.id()) && !self.origins.creates(&member.object)
                }
                AstKind::ComputedMemberExpression(member) => {
                    self.is_written(node.id()) && !self.origins.creates(&member.object)
                }
                AstKind::PrivateFieldExpression(member) => {
                    self.is_written(node.id()) && !self.origins.creates(&member.object)
                }
                AstKind::CallExpression(call) => {
                    if let Some(callee) = possible_function(self.semantic, &call.callee) {
                        let passed = self.receivers(callee, call, |argument| {
                            self.passes(argument.span(), &received, function)
                        });
                        let mut closures = call
                            .arguments
                            .iter()
                            .filter_map(Argument::as_expression)
                            .flat_map(|argument| self.functions_in(argument))
                            .filter_map(|argument| callable(self.semantic, argument));
                        return self.leaves_traces(callee, passed, seen)
                            || closures.any(|closure| {
                                self.leaves_traces(closure, received.clone(), seen)
                            });
                    }
                    let edits = call.callee.get_member_expr().is_some_and(|member| {
                        member.static_property_name().is_some_and(edits_receiver)
                            && !self.origins.is_private_call(call)
                    });
                    edits
                        || self.is_unknown(call)
                            && self
                                .root(&call.callee)
                                .is_none_or(|callee| !received.contains(&callee))
                            && call
                                .arguments
                                .iter()
                                .any(|argument| self.passes(argument.span(), &received, function))
                }
                AstKind::NewExpression(new) => {
                    callable(self.semantic, &new.callee).is_none()
                        && !self.is_collection(&new.callee)
                        && new
                            .arguments
                            .iter()
                            .any(|argument| self.passes(argument.span(), &received, function))
                }
                _ => false,
            }
        })
    }

    /// Whether `node` runs while `function` does, in its body or in a callback that a method of
    /// an array calls.
    fn runs_with(&self, node: NodeId, function: AstKind<'a>) -> bool {
        let mut current = invocation::owner(self.semantic, node);
        while let Some(inner) = current {
            if inner == function.node_id() {
                return true;
            }
            let (value, parent) = outer(self.semantic, inner);
            let AstKind::CallExpression(call) = parent else {
                return false;
            };
            if call.callee.node_id() != value && !self.is_callback(call, value) {
                return false;
            }
            current = invocation::owner(self.semantic, parent.node_id());
        }
        false
    }

    /// Whether the member at `node` is assigned, updated or deleted.
    fn is_written(&self, node: NodeId) -> bool {
        let (target, parent) = outer(self.semantic, node);
        match parent {
            AstKind::AssignmentExpression(assignment) => {
                let target = self.semantic.nodes().get_node(target).kind().span();
                assignment.left.span().contains_inclusive(target)
            }
            AstKind::UpdateExpression(_)
            | AstKind::ArrayAssignmentTarget(_)
            | AstKind::ObjectAssignmentTarget(_)
            | AstKind::AssignmentTargetWithDefault(_)
            | AstKind::AssignmentTargetPropertyProperty(_)
            | AstKind::AssignmentTargetRest(_) => true,
            AstKind::UnaryExpression(unary) => unary.operator == OxcUnaryOperator::Delete,
            _ => false,
        }
    }

    /// The local that a member chain starts from.
    fn root(&self, mut value: &Expression<'a>) -> Option<SymbolId> {
        loop {
            value = value.get_inner_expression();
            if let Expression::Identifier(id) = value {
                return identifier_symbol(self.semantic.scoping(), id);
            }
            value = value.get_member_expr()?.object();
        }
    }

    /// Whether nothing in this file shows what the call does with its arguments.
    fn is_unknown(&self, call: &CallExpression<'a>) -> bool {
        let method = call
            .callee
            .get_member_expr()
            .and_then(MemberExpression::static_property_name);
        let reads = method.is_some_and(|name| {
            fict_hir::is_builtin_read_method(name) && !matches!(name, "then" | "catch" | "finally")
        });
        !reads
            && implicit_reads::callback_index(self.semantic, self.aliases, call).is_none()
            && !invocation::skips_iteration(self.semantic, call, None)
            && literal_members::global_method(self.semantic, self.aliases, call)
                .is_none_or(|(global, _)| !INERT.contains(&global.as_str()))
    }

    fn is_collection(&self, callee: &Expression<'a>) -> bool {
        matches!(callee.get_inner_expression(), Expression::Identifier(id)
            if matches!(id.name.as_str(), "Array" | "Map" | "Set" | "WeakMap" | "WeakSet")
                && identifier_symbol(self.semantic.scoping(), id).is_none())
    }

    /// Whether the value at `argument` is or contains one of the functions in `received`, also as
    /// a closure: `() => read()`. What such a function answers does not count.
    fn passes(&self, argument: Span, received: &BTreeSet<SymbolId>, function: AstKind<'a>) -> bool {
        received.iter().any(|&symbol| {
            self.semantic
                .symbol_references(symbol)
                .filter(|reference| reference.is_read())
                .any(|reference| self.is_part_of(reference.node_id(), argument, function))
        })
    }

    /// Whether the function at `node` is still there when the value at `argument` is complete.
    fn is_part_of(&self, node: NodeId, argument: Span, function: AstKind<'a>) -> bool {
        let nodes = self.semantic.nodes();
        let mut current = node;
        while argument.contains_inclusive(nodes.get_node(current).kind().span()) {
            let (value, parent) = outer(self.semantic, current);
            if !argument.contains_inclusive(parent.span()) {
                return true;
            }
            let answers = matches!(parent, AstKind::CallExpression(call)
                if self.runs_with(call.node_id(), function)
                    && (call.callee.node_id() == value || self.is_callback(call, value)));
            if answers {
                return false;
            }
            current = parent.node_id();
        }
        false
    }

    /// Whether `call` runs the function at `value` for each element of an array.
    fn is_callback(&self, call: &CallExpression<'a>, value: NodeId) -> bool {
        implicit_reads::callback_index(self.semantic, self.aliases, call)
            .and_then(|index| call.arguments.get(index))
            .is_some_and(|callback| callback.node_id() == value)
    }
}
