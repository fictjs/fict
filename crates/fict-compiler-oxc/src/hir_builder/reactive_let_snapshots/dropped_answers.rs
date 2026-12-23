//! Functions of this file that do not use what a received function answers.
//!
//! `const listen = read => { listeners.add(read); return () => listeners.delete(read); }` hands
//! `read` to code that can run it at any time. The value that `listen` returns does not depend on
//! an answer of `read`: nothing uses the result of `add`, and `listen` reads nothing else that
//! the call could have changed.
use super::mutations::{Edit, Method};
use super::*;
use invocation::owner;
use literal_members::{callable, outer, possible_function, possible_member, stored};

/// The functions that a call receives, and the other locals through which it can change objects.
#[derive(Default)]
struct Received {
    functions: BTreeSet<SymbolId>,
    objects: BTreeSet<SymbolId>,
}

/// Whether an edit only takes elements out of a container: `listeners.splice(index, 1)`.
fn only_removes(edit: &Edit<'_>) -> bool {
    match &edit.method {
        Some(Method::Own(method)) => match method.as_str() {
            "clear" | "delete" | "pop" | "shift" => true,
            "splice" => edit.inputs.len() <= 2,
            _ => false,
        },
        _ => false,
    }
}

impl<'a> LetSnapshots<'_, 'a> {
    /// Whether the function around `call` cannot answer with what the functions that the call
    /// runs or receives have answered.
    pub(super) fn drops_answer(&self, call: &CallExpression<'a>) -> bool {
        let Some(function) = owner(self.semantic, call.node_id()) else {
            return false;
        };
        if !self.discarded(call.node_id()) || self.caught(call.node_id(), function) {
            return false;
        }
        let Some(received) = self.received_by(call) else {
            return false;
        };
        let changed = self.sharing_with(&received.objects);
        self.inside(function).all(|node| {
            if call.span.contains_inclusive(node.kind().span()) {
                return true;
            }
            match node.kind() {
                AstKind::ThisExpression(_) | AstKind::TaggedTemplateExpression(_) => false,
                // Other functions of this file can read what the call has changed.
                AstKind::CallExpression(other) => {
                    possible_function(self.semantic, &other.callee).is_none()
                }
                AstKind::NewExpression(new) => self.constructor(new).is_none(),
                AstKind::StaticMemberExpression(member) => possible_member(
                    self.semantic,
                    &member.object,
                    &member.property.name,
                    PropertyKind::Get,
                )
                .is_none(),
                AstKind::IdentifierReference(id) => identifier_symbol(self.semantic.scoping(), id)
                    .is_none_or(|symbol| {
                        received.functions.contains(&symbol)
                            || self.only_edits(node.id())
                            || self
                                .call_with(node.id())
                                .is_some_and(|other| self.passes_one_of(other, &received.functions))
                            || !changed.contains(&symbol)
                                && self.changes_only_in(symbol, function, &received.functions)
                    }),
                _ => true,
            }
        })
    }

    /// `None` when the call can run a function of this file that stores something elsewhere.
    fn received_by(&self, call: &CallExpression<'a>) -> Option<Received> {
        let mut received = Received::default();
        for node in self.inside(call.node_id()) {
            let id = match node.kind() {
                AstKind::ThisExpression(_)
                | AstKind::SpreadElement(_)
                | AstKind::TaggedTemplateExpression(_) => return None,
                AstKind::NewExpression(new) if self.constructor(new).is_some() => return None,
                kind if kind.is_function_like() => {
                    if !self.stores_nothing(kind, &mut BTreeSet::new()) {
                        return None;
                    }
                    continue;
                }
                AstKind::IdentifierReference(id) => id,
                _ => continue,
            };
            let Some(symbol) = identifier_symbol(self.semantic.scoping(), id) else {
                continue;
            };
            let declaration = self.semantic.symbol_declaration(symbol);
            if call.span.contains_inclusive(declaration.kind().span()) {
                continue;
            }
            let function = match declaration.kind() {
                kind @ AstKind::Function(_) => Some(kind),
                AstKind::VariableDeclarator(declarator) => declarator
                    .init
                    .as_ref()
                    .and_then(|init| callable(self.semantic, init)),
                _ => None,
            };
            if let Some(function) = function {
                if self.semantic.scoping().symbol_is_mutated(symbol)
                    || !self.stores_nothing(function, &mut BTreeSet::new())
                {
                    return None;
                }
                received.functions.insert(symbol);
            } else if self.parameter_holds_reader(symbol) {
                received.functions.insert(symbol);
            } else if call.callee.node_id() != node.id() && !self.is_plain_value(node.id()) {
                received.objects.insert(symbol);
            }
        }
        if self.only_stores(call) {
            received.objects.clear();
        }
        Some(received)
    }

    /// Whether running `function` changes nothing outside of it, except for reactive state.
    fn stores_nothing(&self, function: AstKind<'a>, seen: &mut BTreeSet<NodeId>) -> bool {
        !seen.insert(function.node_id())
            || !self.writes_outside(function.node_id())
                && self
                    .inside(function.node_id())
                    .all(|node| match node.kind() {
                        AstKind::CallExpression(call) => {
                            possible_function(self.semantic, &call.callee)
                                .is_none_or(|callee| self.stores_nothing(callee, seen))
                        }
                        AstKind::NewExpression(new) => self.constructor(new).is_none(),
                        AstKind::TaggedTemplateExpression(_) => false,
                        _ => true,
                    })
    }

    /// Whether the call only adds its arguments to an array or a standard collection, or takes
    /// them out again. It runs none of them.
    fn only_stores(&self, call: &CallExpression<'a>) -> bool {
        self.edit(call.node_id()).is_some_and(|edit| {
            matches!(&edit.method, Some(Method::Own(method)) if method != "sort")
                && self.is_standard_edit(edit)
        })
    }

    /// Whether the value of the local at `reference` cannot be an object that others change:
    /// `++id`, or a `const` that holds the result of an operator.
    fn is_plain_value(&self, reference: NodeId) -> bool {
        let operand = matches!(
            outer(self.semantic, reference).1,
            AstKind::UpdateExpression(_)
                | AstKind::UnaryExpression(_)
                | AstKind::BinaryExpression(_)
                | AstKind::TemplateLiteral(_)
        );
        operand || {
            let AstKind::IdentifierReference(id) = self.semantic.nodes().get_node(reference).kind()
            else {
                return false;
            };
            identifier_symbol(self.semantic.scoping(), id)
                .filter(|&symbol| !self.semantic.scoping().symbol_is_mutated(symbol))
                .map(|symbol| self.semantic.symbol_declaration(symbol).kind())
                .is_some_and(|declaration| {
                    matches!(declaration, AstKind::VariableDeclarator(d)
                    if d.id.is_binding_identifier() && d.init.as_ref().is_some_and(|init| {
                        let init = stored(self.semantic, init);
                        init.is_literal() || matches!(init, Expression::TemplateLiteral(_)
                            | Expression::UpdateExpression(_)
                            | Expression::UnaryExpression(_)
                            | Expression::BinaryExpression(_))
                    }))
                })
        }
    }

    /// The locals that share objects with one of `symbols`, and these themselves.
    fn sharing_with(&self, symbols: &BTreeSet<SymbolId>) -> BTreeSet<SymbolId> {
        let mut pending: Vec<_> = symbols.iter().copied().collect();
        let mut found = BTreeSet::new();
        while let Some(symbol) = pending.pop() {
            if found.insert(symbol) {
                let linked = self.links().get(&symbol).into_iter().flatten();
                pending.extend(linked.map(|link| link.symbol));
            }
        }
        found
    }

    /// The call that runs a method of the local at `reference`, or receives the local.
    fn call_with(&self, reference: NodeId) -> Option<NodeId> {
        self.call_through(reference)
            .or_else(|| match outer(self.semantic, reference) {
                (value, AstKind::CallExpression(call)) if call.callee.node_id() != value => {
                    Some(call.node_id())
                }
                _ => None,
            })
    }

    /// Whether a call passes one of `functions`, as in `listeners.delete(read)`.
    fn passes_one_of(&self, call: NodeId, functions: &BTreeSet<SymbolId>) -> bool {
        let AstKind::CallExpression(call) = self.semantic.nodes().get_node(call).kind() else {
            return false;
        };
        call.arguments
            .iter()
            .filter_map(Argument::as_expression)
            .filter_map(|argument| argument.get_inner_expression().get_identifier_reference())
            .filter_map(|id| identifier_symbol(self.semantic.scoping(), id))
            .any(|symbol| functions.contains(&symbol))
    }

    /// Whether only the code of `function` itself changes `symbol`, and no function in it that
    /// others can run.
    fn changes_only_in(
        &self,
        symbol: SymbolId,
        function: NodeId,
        functions: &BTreeSet<SymbolId>,
    ) -> bool {
        let direct = |node| owner(self.semantic, node) == Some(function);
        self.semantic
            .symbol_references(symbol)
            .filter(|reference| reference.is_write())
            .all(|reference| direct(reference.node_id()))
            && self
                .edits()
                .values()
                .filter(|edit| {
                    self.root_symbol(edit.receiver) == Some(symbol) && self.changes_unknown(edit)
                })
                .all(|edit| {
                    direct(edit.site)
                        || only_removes(edit)
                        || self.passes_one_of(edit.site, functions)
                })
    }
}
