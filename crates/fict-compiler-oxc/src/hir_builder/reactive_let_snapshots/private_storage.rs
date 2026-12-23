//! Storage that only one local function uses.
//!
//! `if (!cache.has(key)) cache.set(key, build(key)); return cache.get(key)` gives the same result
//! whether or not an earlier call filled the cache, and a scratch buffer is emptied before each
//! use. Such a write is not a snapshot of setup. `seen.push(value); return seen.length` continues
//! from the earlier calls, so the ordinary rules apply to it.

use super::mutations::{Edit, Method};
use super::*;
use invocation::owner;
use literal_members::outer;
use oxc::syntax::operator::AssignmentOperator;

impl<'a> LetSnapshots<'_, 'a> {
    /// The function directly inside the scope of `symbol` that contains every use of it.
    fn hidden_in(&self, symbol: SymbolId) -> Option<NodeId> {
        if let Some(&known) = self.answers().hidden.borrow().get(&symbol) {
            return known;
        }
        let scope = owner(self.semantic, self.semantic.symbol_declaration(symbol).id());
        let mut users = self.semantic.symbol_references(symbol).map(|reference| {
            let mut user = None;
            let mut function = owner(self.semantic, reference.node_id());
            while function != scope {
                user = function;
                function = owner(self.semantic, function?);
            }
            user
        });
        let hidden = users.next().flatten().filter(|&first| {
            !self.owners.contains_key(&self.function_key(first))
                && users.all(|user| user == Some(first))
        });
        self.answers().hidden.borrow_mut().insert(symbol, hidden);
        hidden
    }

    /// Whether later calls cannot tell that this one wrote `symbol` at `site`.
    pub(super) fn leaves_no_trace(
        &self,
        symbol: SymbolId,
        site: NodeId,
        edit: Option<&Edit<'a>>,
    ) -> bool {
        let (Some(function), Some(writer)) = (self.hidden_in(symbol), owner(self.semantic, site))
        else {
            return false;
        };
        let kind = self.semantic.nodes().get_node(site).kind();
        let mut conditional = false;
        if let AstKind::AssignmentExpression(assignment) = kind {
            conditional = assignment.operator.is_logical();
            if !conditional && assignment.operator != AssignmentOperator::Assign {
                return false;
            }
        }
        let values = match (edit, kind) {
            (Some(edit), AstKind::AssignmentExpression(_) | AstKind::CallExpression(_)) => {
                edit.inputs.clone()
            }
            (None, AstKind::AssignmentExpression(assignment))
                if direct_assignment_target_identifier(&assignment.left).is_some() =>
            {
                vec![&assignment.right]
            }
            _ => return false,
        };
        // `total = total + value` continues from the previous total.
        if values.iter().any(|value| self.mentions(value, symbol)) {
            return false;
        }
        let keyed = edit.is_none_or(|edit| match &edit.method {
            Some(Method::Own(method)) => matches!(method.as_str(), "set" | "delete" | "clear"),
            _ => true,
        });
        if !keyed {
            return self.is_emptied(symbol, function);
        }
        conditional |=
            !self.is_unconditional_setup(site, writer) || self.follows_early_return(site);
        if conditional {
            !values
                .iter()
                .any(|value| self.reads_source(value, &mut BTreeSet::new()))
                && self.is_determined(site, function, &values, edit)
        } else {
            let start = kind.span().start;
            !self
                .semantic
                .symbol_references(symbol)
                .any(|reference| self.uses_value(reference.node_id(), start))
        }
    }

    /// Whether the key or the guard of a conditional write covers every argument that the value
    /// depends on. Otherwise the first call decides what all later calls receive.
    fn is_determined(
        &self,
        site: NodeId,
        function: NodeId,
        values: &[&'a Expression<'a>],
        edit: Option<&Edit<'a>>,
    ) -> bool {
        let Some((&value, keys)) = values.split_last() else {
            return true;
        };
        if matches!(edit.and_then(|edit| edit.method.as_ref()), Some(Method::Own(method)) if method != "set")
        {
            return true;
        }
        let mut covered = Names::default();
        for key in keys {
            covered.visit_expression(key);
        }
        if let Some(edit) = edit {
            covered.visit_expression(edit.receiver);
        }
        let nodes = self.semantic.nodes();
        let written = nodes.get_node(site).kind().span();
        for ancestor in nodes.ancestors(site) {
            match ancestor.kind() {
                AstKind::IfStatement(check) if !check.test.span().contains_inclusive(written) => {
                    covered.visit_expression(&check.test);
                }
                AstKind::ConditionalExpression(check) => covered.visit_expression(&check.test),
                AstKind::LogicalExpression(check)
                    if check.right.span().contains_inclusive(written) =>
                {
                    covered.visit_expression(&check.left);
                }
                AstKind::FunctionBody(body) => {
                    for check in early_returns(&body.statements, written.start) {
                        covered.visit_expression(&check.test);
                    }
                }
                _ if ancestor.id() == function => break,
                _ => {}
            }
        }
        let scoping = self.semantic.scoping();
        let covered: BTreeSet<_> = covered
            .0
            .into_iter()
            .filter_map(|id| identifier_symbol(scoping, id))
            .collect();
        let mut used = Names::default();
        used.visit_expression(value);
        let mut seen = BTreeSet::new();
        while let Some(symbol) = used.0.pop().map(|id| identifier_symbol(scoping, id)) {
            let Some(symbol) = symbol.filter(|s| !covered.contains(s) && seen.insert(*s)) else {
                continue;
            };
            let declaration = self.semantic.symbol_declaration(symbol);
            // Locals of a function inside the value, and storage outside of this function.
            if value.span().contains_inclusive(declaration.kind().span())
                || !nodes
                    .ancestors(declaration.id())
                    .any(|ancestor| ancestor.id() == function)
            {
                continue;
            }
            let AstKind::VariableDeclarator(declarator) = declaration.kind() else {
                return false;
            };
            let Some(init) = &declarator.init else {
                return false;
            };
            used.visit_expression(init);
            for reference in self.semantic.symbol_references(symbol) {
                if reference.is_write() {
                    let node = reference.node_id();
                    let Some(write) = literal_members::assignment(self.semantic, node) else {
                        return false;
                    };
                    used.visit_expression(&write.right);
                }
            }
        }
        true
    }

    fn mentions(&self, value: &Expression<'a>, symbol: SymbolId) -> bool {
        let nodes = self.semantic.nodes();
        self.semantic.symbol_references(symbol).any(|reference| {
            let span = nodes.get_node(reference.node_id()).kind().span();
            value.span().contains_inclusive(span)
        })
    }

    /// Whether the function removes what its calls add to the container.
    fn is_emptied(&self, symbol: SymbolId, function: NodeId) -> bool {
        self.semantic.symbol_references(symbol).any(|reference| {
            let node = reference.node_id();
            if reference.is_write() {
                return literal_members::assignment(self.semantic, node).is_some_and(
                    |assignment| {
                        assignment.operator == AssignmentOperator::Assign
                            && self.is_unconditional_setup(assignment.node_id(), function)
                    },
                );
            }
            let (value, parent) = outer(self.semantic, node);
            let AstKind::StaticMemberExpression(member) = parent else {
                return false;
            };
            if member.object.node_id() != value {
                return false;
            }
            let (target, user) = outer(self.semantic, member.node_id.get());
            match user {
                AstKind::AssignmentExpression(assignment) => {
                    member.property.name == "length"
                        && assignment.left.span() == member.span
                        && assignment.operator == AssignmentOperator::Assign
                }
                AstKind::CallExpression(call) => {
                    call.callee.node_id() == target
                        && matches!(
                            member.property.name.as_str(),
                            "clear" | "delete" | "pop" | "shift" | "splice"
                        )
                }
                _ => false,
            }
        })
    }

    /// Whether `if (known) return result;` precedes `site` in the same function.
    fn follows_early_return(&self, site: NodeId) -> bool {
        let nodes = self.semantic.nodes();
        let start = nodes.get_node(site).kind().span().start;
        nodes
            .ancestors(site)
            .find_map(|ancestor| match ancestor.kind() {
                AstKind::FunctionBody(body) => Some(body),
                _ => None,
            })
            .is_some_and(|body| early_returns(&body.statements, start).next().is_some())
    }

    /// Whether the value of a local is used before `end`, and not only replaced or edited.
    fn uses_value(&self, reference: NodeId, end: u32) -> bool {
        let nodes = self.semantic.nodes();
        if nodes.get_node(reference).kind().span().end > end || self.only_edits(reference) {
            return false;
        }
        let (value, parent) = outer(self.semantic, reference);
        let written = |target: Span, user: AstKind<'a>| {
            matches!(user, AstKind::AssignmentExpression(assignment)
                if assignment.left.span() == target
                    && assignment.operator == AssignmentOperator::Assign)
        };
        match parent {
            AstKind::StaticMemberExpression(member) if member.object.node_id() == value => {
                !written(member.span, outer(self.semantic, member.node_id.get()).1)
            }
            AstKind::ComputedMemberExpression(member) if member.object.node_id() == value => {
                !written(member.span, outer(self.semantic, member.node_id.get()).1)
            }
            parent => !written(nodes.get_node(value).kind().span(), parent),
        }
    }
}

/// The `if` statements before `end` that can leave the function.
fn early_returns<'r, 'a>(
    statements: &'r [Statement<'a>],
    end: u32,
) -> impl Iterator<Item = &'r IfStatement<'a>> {
    statements
        .iter()
        .take_while(move |statement| statement.span().end <= end)
        .filter_map(|statement| match statement {
            Statement::IfStatement(check) => Some(&**check),
            _ => None,
        })
        .filter(|check| match &check.consequent {
            Statement::ReturnStatement(_) => true,
            Statement::BlockStatement(block) => {
                matches!(block.body.last(), Some(Statement::ReturnStatement(_)))
            }
            _ => false,
        })
}

/// Every identifier that an expression mentions.
#[derive(Default)]
struct Names<'a>(Vec<&'a IdentifierReference<'a>>);

impl<'a> Visit<'a> for Names<'a> {
    fn visit_identifier_reference(&mut self, id: &IdentifierReference<'a>) {
        self.0.push(self.alloc(id));
    }
}
