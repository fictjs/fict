//! Record evaluation order once. Each synchronous call can then select
//! its own branches without walking the function body again.

use super::*;

#[derive(Default)]
pub(super) struct Body {
    pub(super) operations: Vec<Step>,
    pub(super) nested: Vec<NodeId>,
    may_throw: bool,
}

struct Schedule<'s> {
    semantic: &'s Semantic<'s>,
    stack: Vec<NodeId>,
    bodies: BTreeMap<NodeId, Body>,
}

pub(super) fn collect<'s>(
    semantic: &'s Semantic<'s>,
    program: &Program<'s>,
) -> BTreeMap<NodeId, Body> {
    let mut schedule = Schedule {
        semantic,
        stack: Vec::new(),
        bodies: BTreeMap::new(),
    };
    schedule.visit_program(program);
    schedule.bodies
}

impl Schedule<'_> {
    fn run(&mut self, id: NodeId) {
        self.current().operations.push(Step::Run(id));
    }

    fn branch(
        &mut self,
        id: NodeId,
        known: Option<bool>,
        yes: impl FnOnce(&mut Self),
        no: impl FnOnce(&mut Self),
    ) {
        match known {
            Some(true) => yes(self),
            Some(false) => no(self),
            None => {
                // Record contiguous arm lengths so each call can skip unselected
                // writes after binding its arguments. Both arms count toward the budget.
                let start = self.current().operations.len();
                self.run(id);
                yes(self);
                let mid = self.current().operations.len();
                no(self);
                let ops = &mut self.current().operations;
                ops[start] = Step::Branch(id, mid - start - 1, ops.len() - mid);
            }
        }
    }

    fn current(&mut self) -> &mut Body {
        self.bodies
            .entry(self.stack.last().copied().unwrap_or(NodeId::ROOT))
            .or_default()
    }
}

impl<'a> Visit<'a> for Schedule<'a> {
    fn visit_if_statement(&mut self, s: &IfStatement<'a>) {
        self.visit_expression(&s.test);
        let test = literal_members::branch_truth(self.semantic, &s.test, None);
        self.branch(
            s.node_id.get(),
            test,
            |v| v.visit_statement(&s.consequent),
            |v| {
                if let Some(other) = &s.alternate {
                    v.visit_statement(other);
                }
            },
        );
    }

    fn visit_while_statement(&mut self, s: &WhileStatement<'a>) {
        self.visit_expression(&s.test);
        let known = literal_members::branch_truth(self.semantic, &s.test, None);
        self.branch(
            s.node_id.get(),
            known,
            |v| {
                v.visit_statement(&s.body);
                v.current().operations.extend([
                    Step::NextIteration(s.node_id.get()),
                    Step::BreakTarget(s.node_id.get()),
                ]);
            },
            |_| {},
        );
    }

    fn visit_do_while_statement(&mut self, s: &DoWhileStatement<'a>) {
        self.visit_statement(&s.body);
        self.current()
            .operations
            .push(Step::NextIteration(s.node_id.get()));
        self.visit_expression(&s.test);
        self.current()
            .operations
            .push(Step::BreakTarget(s.node_id.get()));
    }

    fn visit_for_statement(&mut self, s: &ForStatement<'a>) {
        if let Some(init) = &s.init {
            self.visit_for_statement_init(init);
        }
        let known = s.test.as_ref().map_or(Some(true), |test| {
            self.visit_expression(test);
            literal_members::branch_truth(self.semantic, test, None)
        });
        self.branch(
            s.node_id.get(),
            known,
            |v| {
                v.visit_statement(&s.body);
                v.current()
                    .operations
                    .push(Step::NextIteration(s.node_id.get()));
                if let Some(update) = &s.update {
                    v.visit_expression(update);
                }
                v.current()
                    .operations
                    .push(Step::BreakTarget(s.node_id.get()));
            },
            |_| {},
        );
    }

    fn visit_conditional_expression(&mut self, e: &ConditionalExpression<'a>) {
        self.visit_expression(&e.test);
        let test = literal_members::branch_truth(self.semantic, &e.test, None);
        self.branch(
            e.node_id.get(),
            test,
            |v| v.visit_expression(&e.consequent),
            |v| v.visit_expression(&e.alternate),
        );
        if test.is_none() {
            self.run(e.node_id.get());
        }
    }

    fn visit_logical_expression(&mut self, e: &LogicalExpression<'a>) {
        self.visit_expression(&e.left);
        self.branch(
            e.node_id.get(),
            logical_right(self.semantic, e),
            |v| v.visit_expression(&e.right),
            |_| {},
        );
    }

    fn visit_switch_statement(&mut self, s: &SwitchStatement<'a>) {
        self.visit_expression(&s.discriminant);
        self.run(s.node_id.get());
        // Test clauses only up to the first match, then enter the matching
        // body (or default) and let ordinary break and return steps stop it.
        for c in &s.cases {
            if let Some(test) = &c.test {
                self.branch(
                    c.node_id.get(),
                    None,
                    |v| {
                        v.visit_expression(test);
                        v.run(c.node_id.get());
                    },
                    |_| {},
                );
            }
        }
        self.run(s.node_id.get());
        for c in &s.cases {
            self.branch(
                c.node_id.get(),
                None,
                |v| v.visit_statements(&c.consequent),
                |_| {},
            );
        }
        self.current()
            .operations
            .push(Step::BreakTarget(s.node_id.get()));
    }

    fn visit_try_statement(&mut self, s: &TryStatement<'a>) {
        let at = self.current().operations.len();
        self.run(s.node_id.get());
        if let Some(handler) = &s.handler {
            let id = handler.node_id.get();
            let outer = std::mem::take(&mut self.current().may_throw);
            let mut uncertain = None;
            for statement in &s.block.body {
                let start = self.current().operations.len();
                self.visit_statement(statement);
                if self.current().may_throw {
                    uncertain.get_or_insert(start);
                }
            }
            self.current().may_throw = outer;
            let end = self.current().operations.len();
            self.run(id);
            self.visit_catch_clause(handler);
            let ops = &mut self.current().operations;
            let len = ops.len() - end - 1;
            // Calls and accessors may transfer control to the handler. Keep the
            // common prefix and join normal completion with the exceptional path.
            if let Some(start) = uncertain {
                ops.remove(end);
                ops.insert(start, Step::Branch(id, end - start, len));
            } else {
                ops[end] = Step::Catch(id, len);
            }
        } else {
            self.visit_block_statement(&s.block);
        }
        if let Some(f) = &s.finalizer {
            let end = self.current().operations.len();
            self.visit_block_statement(f);
            let ops = &mut self.current().operations;
            ops[at] = Step::Try(end - at - 1, ops.len() - end);
        }
    }

    fn visit_property_definition(&mut self, p: &PropertyDefinition<'a>) {
        // Computed keys run when the class is defined. Instance initializers
        // run later and cannot replace a component at declaration time.
        self.visit_property_key(&p.key);
        if !p.r#static {
            self.current().nested.push(p.node_id.get());
            self.stack.push(p.node_id.get());
        }
        if let Some(v) = &p.value {
            self.visit_expression(v);
        }
        self.run(p.node_id.get());
        if !p.r#static {
            self.stack.pop();
        }
    }

    fn enter_node(&mut self, node: AstKind<'a>) {
        match node {
            AstKind::Function(_) | AstKind::ArrowFunctionExpression(_) => {
                self.current().nested.push(node.node_id());
                self.stack.push(node.node_id());
                self.bodies.entry(node.node_id()).or_default();
            }
            AstKind::ClassBody(_) => {
                let class = self.semantic.nodes().parent_id(node.node_id());
                self.run(class);
            }
            // The tag is selected before its attributes and children run.
            AstKind::JSXElement(_) => self.run(node.node_id()),
            _ => {}
        }
    }

    fn leave_node(&mut self, node: AstKind<'a>) {
        if matches!(
            node,
            AstKind::CallExpression(_)
                | AstKind::NewExpression(_)
                | AstKind::StaticMemberExpression(_)
                | AstKind::ComputedMemberExpression(_)
                | AstKind::AwaitExpression(_)
        ) {
            self.current().may_throw = true;
        }
        match node {
            AstKind::ThrowStatement(_) => self
                .current()
                .operations
                .push(Step::Jump(node.node_id(), None)),
            AstKind::Function(_) | AstKind::ArrowFunctionExpression(_) => {
                self.stack.pop();
            }
            AstKind::UnaryExpression(u) if u.operator == OxcUnaryOperator::Delete => {
                self.run(node.node_id())
            }
            AstKind::ForOfStatement(_) | AstKind::ForInStatement(_) => {
                self.current().operations.extend([
                    Step::NextIteration(node.node_id()),
                    Step::BreakTarget(node.node_id()),
                ]);
            }
            AstKind::BreakStatement(b) if b.label.is_none() => self
                .current()
                .operations
                .push(Step::Jump(node.node_id(), None)),
            AstKind::ContinueStatement(c) if c.label.is_none() => self
                .current()
                .operations
                .push(Step::Jump(node.node_id(), None)),
            AstKind::VariableDeclarator(_)
            | AstKind::ReturnStatement(_)
            | AstKind::AssignmentExpression(_)
            | AstKind::ObjectExpression(_)
            | AstKind::ArrayExpression(_)
            | AstKind::NewExpression(_)
            | AstKind::CallExpression(_) => self.run(node.node_id()),
            _ => {}
        }
    }
}
