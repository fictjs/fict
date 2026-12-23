//! Functions and getters that answer with a local after setup finished.
//!
//! A caller expects `{ get total() { return total } }` or `{ total: () => total }` to return the
//! current value. When `total` is plain storage that only setup writes, the caller keeps
//! receiving the first value. A local that later code updates itself, such as the last value a
//! function has seen, is ordinary state of the hook.
use super::*;
use invocation::owner;
use literal_members::outer;

impl<'a> LetSnapshots<'_, 'a> {
    /// Whether the result of `function` depends on a value that it reads. `returned` tells whether
    /// a `return` of its body does.
    pub(super) fn answers_with_read(&self, function: AstKind<'a>, returned: bool) -> bool {
        invocation::synchronous(function).is_some()
            && (returned
                || matches!(function, AstKind::ArrowFunctionExpression(f) if f.expression)
                    && !self.is_handler(function.node_id()))
    }

    /// Whether a function is named like an event handler, whose result nobody uses.
    fn is_handler(&self, function: NodeId) -> bool {
        let is_handler_name = |name: &str| {
            let event = name
                .strip_prefix("on")
                .or_else(|| name.strip_prefix("handle"));
            event.is_some_and(|event| event.starts_with(|c: char| c.is_ascii_uppercase()))
        };
        match outer(self.semantic, function).1 {
            AstKind::ObjectProperty(property) => property
                .key
                .static_name()
                .is_some_and(|name| is_handler_name(&name)),
            AstKind::VariableDeclarator(declarator) => declarator
                .id
                .get_binding_identifier()
                .is_some_and(|id| is_handler_name(&id.name)),
            _ => false,
        }
    }

    /// Whether code that runs after setup may assign or edit the local that `read` names.
    pub(super) fn changes_later(&self, read: NodeId, home: NodeId) -> bool {
        let AstKind::IdentifierReference(id) = self.semantic.nodes().get_node(read).kind() else {
            return false;
        };
        // A later change of a value that is computed again is lost at the next update.
        let Some(symbol) = identifier_symbol(self.semantic.scoping(), id).filter(|&symbol| {
            self.recomputed(symbol).is_none() && !self.is_source(symbol, &mut BTreeSet::new())
        }) else {
            return false;
        };
        let later = |node| self.runs_later(node, home, &mut BTreeSet::new());
        self.semantic
            .symbol_references(symbol)
            .any(|reference| reference.is_write() && later(reference.node_id()))
            || self.edits().values().any(|edit| {
                later(edit.site)
                    && self
                        .observed(edit)
                        .iter()
                        .any(|(_, reach)| reach.symbol == symbol)
            })
    }

    /// Whether `node` belongs to a function that something else than setup may call.
    fn runs_later(&self, node: NodeId, home: NodeId, seen: &mut BTreeSet<NodeId>) -> bool {
        let Some(function) = owner(self.semantic, node).filter(|&function| function != home) else {
            return false;
        };
        if !seen.insert(function) {
            return false;
        }
        let kind = self.semantic.nodes().get_node(function).kind();
        let (value, parent) = outer(self.semantic, function);
        let name = match (kind, parent) {
            (AstKind::Function(f), _) if f.is_declaration() => f.id.as_ref(),
            (_, AstKind::VariableDeclarator(d)) => d.id.get_binding_identifier(),
            _ => {
                return self
                    .run_by(value, parent)
                    .is_none_or(|call| self.runs_later(call, home, seen));
            }
        };
        let Some(symbol) = name.map(BindingIdentifier::symbol_id) else {
            return true;
        };
        self.semantic.symbol_references(symbol).any(|reference| {
            let (value, parent) = outer(self.semantic, reference.node_id());
            self.run_by(value, parent)
                .is_none_or(|call| self.runs_later(call, home, seen))
        })
    }

    /// The call that runs the function `value` before it returns, when `parent` is one.
    fn run_by(&self, value: NodeId, parent: AstKind<'a>) -> Option<NodeId> {
        let AstKind::CallExpression(call) = parent else {
            return None;
        };
        let runs = call.callee.node_id() == value
            || implicit_reads::callback_index(self.semantic, self.aliases, call)
                .and_then(|index| call.arguments.get(index))
                .is_some_and(|argument| argument.node_id() == value);
        runs.then(|| call.node_id())
    }
}
