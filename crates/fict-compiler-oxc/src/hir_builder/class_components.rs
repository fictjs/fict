//! Track the values selected by local JSX tags. A binding copies a value,
//! an object alias shares its slots, and a spread copies those slots once.

use super::*;
use oxc::syntax::node::NodeId;

// A missing destructured field assigns undefined. Program nodes never occur
// as values, so this also works for holes that have no expression of their own.
const MISSING: Value = Value(NodeId::ROOT, 0);
// An unresolved spread has an unknown length and must not activate defaults.
const UNKNOWN: Value = Value(NodeId::ROOT, 1);

#[derive(Clone, Copy, PartialEq, Eq)]
struct ArrayShape {
    prefix: usize,
    complete: bool,
}

// The same literal can allocate independent objects on different calls.
// Keep the source node for type queries and the allocation for property reads.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
struct Value(NodeId, usize);

#[derive(Clone, Copy)]
enum Entry {
    Deferred,
    Root,
    Call(NodeId),
    Instance(Value),
}
#[derive(Clone, Copy)]
enum Step {
    Jump(NodeId),
    NextIteration(NodeId),
    BreakTarget(NodeId),
    Branch(NodeId, usize, usize),
    Alternate(usize),
    EndUnknownArm(usize),
    Try(usize, usize),
    Finally(usize),
    Resume(Option<Value>, Option<Value>),
    Run(NodeId),
    Replace(Value, NodeId),
    Result(NodeId, NodeId),
    Enter(NodeId, Entry),
    Leave(NodeId, Option<usize>),
}

#[derive(Default)]
struct Body {
    operations: Vec<Step>,
    nested: Vec<NodeId>,
}

struct Schedule<'s> {
    semantic: &'s Semantic<'s>,
    stack: Vec<NodeId>,
    bodies: BTreeMap<NodeId, Body>,
}

fn logical_right<'s>(semantic: &Semantic<'s>, e: &LogicalExpression<'s>) -> Option<bool> {
    match e.operator {
        OxcLogicalOperator::Coalesce => {
            let left = literal_members::stored(semantic, &e.left);
            if matches!(left, Expression::NullLiteral(_)) {
                Some(true)
            } else {
                destructuring_value_is_undefined(semantic.scoping(), left)
            }
        }
        op => literal_members::branch_truth(semantic, &e.left, None)
            .map(|v| v == (op == OxcLogicalOperator::And)),
    }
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
        self.visit_block_statement(&s.block);
        if let Some(handler) = &s.handler {
            self.visit_catch_clause(handler);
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
        match node {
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
            AstKind::BreakStatement(b) if b.label.is_none() => {
                self.current().operations.push(Step::Jump(node.node_id()))
            }
            AstKind::ContinueStatement(c) if c.label.is_none() => {
                self.current().operations.push(Step::Jump(node.node_id()))
            }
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

enum Change {
    Shape(Value, ArrayShape),
    Local(SymbolId, Value),
    Field(Value, String, Option<Value>),
    Visibility((Value, String), bool),
}

// Only record locations touched by either arm. Cloning the complete scope
// for every unknown branch would make independent conditions quadratic.
#[derive(Default)]
struct BranchWrites {
    locals: BTreeMap<SymbolId, Value>,
    fields: BTreeMap<(Value, String), Option<Value>>,
    arrays: BTreeMap<Value, ArrayShape>,
    visibility: BTreeMap<(Value, String), bool>,
}

impl BranchWrites {
    // A saved exit may override an earlier value. In that case the next
    // earlier exit still needs to see the value preceding that write.
    fn inherit(&mut self, earlier: &mut Self) {
        fn take<K: Clone + Ord, V: Copy>(to: &mut BTreeMap<K, V>, from: &mut BTreeMap<K, V>) {
            from.retain(|k, v| {
                if let std::collections::btree_map::Entry::Vacant(slot) = to.entry(k.clone()) {
                    slot.insert(*v);
                    false
                } else {
                    true
                }
            });
        }
        take(&mut self.locals, &mut earlier.locals);
        take(&mut self.fields, &mut earlier.fields);
        take(&mut self.arrays, &mut earlier.arrays);
        take(&mut self.visibility, &mut earlier.visibility);
    }
}

struct SwitchSearch {
    value: Option<LiteralValue>,
    matched: Option<NodeId>,
    uncertain: bool,
}

#[derive(Default)]
struct ReturnScope {
    called: bool,
    branches: Vec<usize>,
    exits: Vec<(usize, Value, BranchWrites)>,
}

pub(super) struct ClassBindingCollector<'s> {
    semantic: &'s Semantic<'s>,
    // Reactive escapes need the original class body, even after a reassignment.
    pub(super) bindings: BTreeMap<SymbolId, SourceSpan>,
    rejected: BTreeSet<SourceSpan>,
    class_choices: BTreeSet<Value>,
    choices: BTreeMap<NodeId, bool>,
    changes: Vec<Change>,
    hidden: BTreeSet<(Value, String)>,
    serial: usize,
    arrays: BTreeMap<Value, ArrayShape>,
    spread_budget: usize,
    results: BTreeMap<NodeId, Value>,
    getters: BTreeMap<Value, (NodeId, Option<Value>)>,
    methods: BTreeMap<Value, BTreeMap<String, Value>>,
    parents: BTreeMap<Value, Value>,
    initializers: BTreeMap<Value, Vec<NodeId>>,
    receivers: BTreeMap<NodeId, Value>,
    values: BTreeMap<SymbolId, Value>,
    fields: BTreeMap<Value, BTreeMap<String, Value>>,
}

impl<'s> ClassBindingCollector<'s> {
    pub(super) fn new(semantic: &'s Semantic<'s>) -> Self {
        Self {
            semantic,
            bindings: BTreeMap::new(),
            rejected: BTreeSet::new(),
            class_choices: BTreeSet::new(),
            choices: BTreeMap::new(),
            changes: Vec::new(),
            hidden: BTreeSet::new(),
            serial: 0,
            arrays: BTreeMap::new(),
            spread_budget: projection_budget::MAX_SYNTHESIZED_ALIAS_STATES,
            results: BTreeMap::new(),
            getters: BTreeMap::new(),
            methods: BTreeMap::new(),
            parents: BTreeMap::new(),
            initializers: BTreeMap::new(),
            receivers: BTreeMap::new(),
            values: BTreeMap::new(),
            fields: BTreeMap::new(),
        }
    }

    pub(super) fn analyze(&mut self, program: &Program<'s>, aliases: &StaticHookAliases) {
        let mut schedule = Schedule {
            semantic: self.semantic,
            stack: Vec::new(),
            bodies: BTreeMap::new(),
        };
        schedule.visit_program(program);
        let mut constructed = BTreeSet::new();
        let mut active = BTreeSet::new();
        let mut seen = BTreeSet::new();
        let mut remaining = projection_budget::MAX_SYNTHESIZED_ALIAS_STATES;
        let mut searches = BTreeMap::<NodeId, SwitchSearch>::new();
        let mut branches = Vec::new();
        let mut returned = None;
        let mut scopes = vec![ReturnScope::default()];
        let mut pending = vec![Step::Enter(NodeId::ROOT, Entry::Root)];
        while let Some(step) = pending.pop() {
            let scope = scopes.last_mut().expect("enclosing scope");
            match step {
                Step::Branch(id, yes, no) => {
                    let choice = match self.semantic.nodes().get_node(id).kind() {
                        AstKind::SwitchCase(_) => match searches
                            .get(&self.semantic.nodes().parent_id(id))
                        {
                            Some(search) => (!search.uncertain).then_some(search.matched.is_none()),
                            None => self.choices.get(&id).copied(),
                        },
                        AstKind::BreakStatement(_) | AstKind::ContinueStatement(_) => None,
                        AstKind::IfStatement(s) => self.test(&s.test, false),
                        AstKind::WhileStatement(s) => self.test(&s.test, false),
                        AstKind::ForStatement(s) => {
                            s.test.as_ref().and_then(|e| self.test(e, false))
                        }
                        AstKind::ConditionalExpression(e) => self.test(&e.test, false),
                        AstKind::LogicalExpression(e) => match e.operator {
                            OxcLogicalOperator::Coalesce => self.test(&e.left, true),
                            op => self
                                .test(&e.left, false)
                                .map(|v| v == (op == OxcLogicalOperator::And)),
                        },
                        _ => unreachable!(),
                    };
                    if let Some(take) = choice {
                        self.choices.insert(id, take);
                        let split = pending.len() - yes;
                        if take {
                            pending.drain(split - no..split);
                        } else {
                            pending.truncate(split);
                        }
                    } else {
                        self.choices.remove(&id);
                        let from = self.changes.len();
                        let split = pending.len() - yes;
                        scope.branches.push(from);
                        pending.insert(split, Step::Alternate(from));
                        pending.insert(split - no, Step::EndUnknownArm(from));
                    }
                }
                Step::NextIteration(_) | Step::BreakTarget(_) => {}
                Step::Jump(id) => {
                    // The pending stack also contains loops that have not started yet.
                    let nodes = self.semantic.nodes();
                    let next = matches!(nodes.get_node(id).kind(), AstKind::ContinueStatement(_));
                    let boundary = |s: &Step| match s {
                        Step::BreakTarget(target) if !next => {
                            nodes.ancestor_ids(id).any(|a| a == *target)
                        }
                        Step::NextIteration(target) if next => {
                            nodes.ancestor_ids(id).any(|a| a == *target)
                        }
                        Step::Alternate(_)
                        | Step::EndUnknownArm(_)
                        | Step::Finally(_)
                        | Step::Leave(..)
                        | Step::Result(..) => true,
                        _ => false,
                    };
                    let Some(at) = pending.iter().rposition(boundary) else {
                        continue;
                    };
                    if matches!(pending[at], Step::Leave(..) | Step::Result(..)) {
                        continue;
                    }
                    pending.truncate(at + 1);
                    // Continue evaluates a for update. Both exits still run
                    // each enclosing finalizer before reaching their target.
                    if let Step::Finally(len) = pending[at] {
                        pending.insert(at - len, step);
                    } else if matches!(pending[at], Step::Alternate(_) | Step::EndUnknownArm(_))
                        && let Some(end) = pending
                            .iter()
                            .rposition(|s| matches!(s, Step::EndUnknownArm(_)))
                        && let Some(target) = pending[..end].iter().rposition(boundary)
                        && matches!(
                            pending[target],
                            Step::BreakTarget(_) | Step::NextIteration(_)
                        )
                        && target + 1 < end
                    {
                        // The rest of the loop body is reachable only along
                        // the path that did not leave this iteration.
                        pending.insert(end, Step::Branch(id, end - target - 1, 0));
                    }
                }
                Step::Try(protected, length) => {
                    let called = scope.called;
                    scopes.push(ReturnScope {
                        called,
                        ..Default::default()
                    });
                    pending.insert(pending.len() - protected, Step::Finally(length));
                }
                Step::Alternate(from) => {
                    let start = if returned.is_some() {
                        scope.branches[0]
                    } else {
                        from
                    };
                    let left = self.snapshot(start);
                    self.restore(from);
                    branches.push((left, returned.take()));
                }
                Step::EndUnknownArm(from) => {
                    scope.branches.pop();
                    let (mut left, first) = branches.pop().expect("matching branch");
                    if first.is_some() == returned.is_some() {
                        let mut previous = BranchWrites::default();
                        self.branch_writes(&self.changes[from..], &mut previous, false);
                        left.inherit(&mut previous);
                        self.join(left);
                        if let (Some(a), Some(b)) = (first, returned) {
                            returned = Some(self.join_value(a, b));
                        }
                    } else {
                        // Only the arm that fell through can reach the next
                        // statement. Keep the other exit until the call ends.
                        let start = scope.branches.first().copied().unwrap_or(from);
                        let value = if let Some(v) = first {
                            v
                        } else {
                            let right = self.snapshot(start);
                            self.restore(from);
                            self.apply(left, false);
                            left = right;
                            returned.take().expect("one arm returned")
                        };
                        scope.exits.push((start, value, left));
                    }
                }
                Step::Finally(length) => {
                    // Join just the paths entering this finalizer. Earlier exits
                    // and exits made by the finalizer belong to the outer scope.
                    let had_return = returned.is_some();
                    let saved = self.finish_exits(scopes.pop().unwrap(), returned.take());
                    let resume = if had_return {
                        Step::Resume(saved, None)
                    } else {
                        Step::Resume(None, saved)
                    };
                    pending.insert(pending.len() - length, resume);
                }
                Step::Resume(saved, possible) => {
                    if returned.is_none() {
                        returned = saved;
                        if let Some(value) = possible {
                            let start = scope
                                .branches
                                .first()
                                .copied()
                                .unwrap_or(self.changes.len());
                            scope.exits.push((start, value, self.snapshot(start)));
                        }
                    }
                }
                Step::Result(callee, site) => {
                    if let AstKind::ArrowFunctionExpression(arrow) =
                        self.semantic.nodes().get_node(callee).kind()
                        && let Some(result) = arrow.get_expression()
                    {
                        returned = Some(self.value(result));
                    }
                    // Falling off a function returns undefined.
                    if returned.is_none() && !scope.exits.is_empty() {
                        returned = Some(MISSING);
                    }
                    if let Some(value) = self.finish_exits(std::mem::take(scope), returned.take()) {
                        self.results.insert(site, value);
                    }
                }
                Step::Replace(instance, object) => {
                    if let Some(fields) = self.fields.get(&self.at(object)) {
                        self.fields.insert(instance, fields.clone());
                        self.parents.remove(&instance);
                    }
                }
                Step::Enter(id, entry) => {
                    let deferred = matches!(entry, Entry::Deferred);
                    let Some(body) = schedule.bodies.get(&id) else {
                        continue;
                    };
                    if active.contains(&id) {
                        continue;
                    }
                    if !seen.insert(id) {
                        if deferred {
                            continue;
                        }
                        // Bound repeated calls without charging the first visit to any body.
                        let Some(left) =
                            remaining.checked_sub(body.operations.len() + body.nested.len())
                        else {
                            continue;
                        };
                        remaining = left;
                    }
                    if let Entry::Instance(instance) = entry {
                        self.receivers.insert(id, instance);
                    }
                    active.insert(id);
                    scopes.push(ReturnScope {
                        called: matches!(entry, Entry::Call(_)),
                        ..Default::default()
                    });
                    pending.push(Step::Leave(id, deferred.then_some(self.changes.len())));
                    // A body without an observed call sees the final state of its
                    // enclosing scope. Its own writes must not leak to a sibling.
                    pending.extend(
                        body.nested
                            .iter()
                            .rev()
                            .map(|&id| Step::Enter(id, Entry::Deferred)),
                    );
                    if let Entry::Call(site) = entry {
                        self.bind_call(id, site);
                        pending.push(Step::Result(id, site));
                    }
                    pending.extend(body.operations.iter().rev().copied());
                }
                Step::Leave(id, checkpoint) => {
                    scopes.pop();
                    active.remove(&id);
                    self.receivers.remove(&id);
                    if let Some(from) = checkpoint {
                        self.restore(from);
                    }
                }
                Step::Run(id) => match self.semantic.nodes().get_node(id).kind() {
                    AstKind::SwitchStatement(s) => {
                        if let Some(search) = searches.remove(&id) {
                            let start = search.matched.or_else(|| {
                                s.cases
                                    .iter()
                                    .find(|c| c.test.is_none())
                                    .map(|c| c.node_id.get())
                            });
                            let mut active = false;
                            // With a default and only returns or fallthrough before
                            // the final clause, no path can skip every clause.
                            let mut exhaustive = start.is_some();
                            for (i, c) in s.cases.iter().enumerate() {
                                let case = c.node_id.get();
                                active |= Some(case) == start;
                                if search.uncertain && exhaustive && i + 1 == s.cases.len() {
                                    self.choices.insert(case, true);
                                } else if search.uncertain {
                                    self.choices.remove(&case);
                                } else {
                                    self.choices.insert(case, active);
                                }
                                exhaustive &= matches!(
                                    c.consequent.as_slice(),
                                    [] | [Statement::ReturnStatement(_)]
                                );
                            }
                        } else {
                            searches.insert(
                                id,
                                SwitchSearch {
                                    value: self.primitive(&s.discriminant),
                                    matched: None,
                                    uncertain: false,
                                },
                            );
                        }
                    }
                    AstKind::SwitchCase(c) => {
                        let switch = self.semantic.nodes().parent_id(id);
                        let search = searches.get_mut(&switch).expect("active switch");
                        if !search.uncertain {
                            match (
                                &search.value,
                                c.test.as_ref().and_then(|t| self.primitive(t)),
                            ) {
                                (Some(x), Some(y)) => {
                                    if x == &y {
                                        search.matched = Some(id)
                                    }
                                }
                                _ => search.uncertain = true,
                            }
                        }
                    }
                    AstKind::Class(c) => self.class(c),
                    AstKind::ReturnStatement(r) if scope.called => {
                        returned = Some(r.argument.as_ref().map_or(MISSING, |v| self.value(v)));
                    }
                    AstKind::ConditionalExpression(e) => {
                        let left = self.value(&e.consequent);
                        let right = self.value(&e.alternate);
                        let result = self.join_value(left, right);
                        self.results.insert(id, result);
                    }
                    AstKind::PropertyDefinition(p) => {
                        let dest = if p.r#static {
                            self.class_owner(id)
                        } else {
                            self.receivers.get(&id).copied()
                        };
                        if let Some(dest) = dest
                            && let Some(key) = self.key(&p.key)
                        {
                            let value = p.value.as_ref().map_or(MISSING, |v| self.value(v));
                            self.put(dest, key, value);
                        }
                    }
                    AstKind::VariableDeclarator(d) => self.declare(d),
                    AstKind::ObjectExpression(o) => self.object(o),
                    AstKind::ArrayExpression(a) => self.array(a),
                    AstKind::AssignmentExpression(a) => self.assign(a),
                    AstKind::UnaryExpression(u) => {
                        if let Some(m) = u.argument.get_inner_expression().get_member_expr()
                            && let Some(key) = literal_members::member_key(self.semantic, m)
                        {
                            self.remove(self.value(m.object()), key);
                        }
                    }
                    AstKind::JSXElement(e) => self.check(e),
                    AstKind::NewExpression(n) => {
                        // Push derived classes first. Their fields run after the
                        // base constructor, on the same receiver at this site.
                        let id = self.fresh(id);
                        let mut class = self.value(&n.callee);
                        if let AstKind::Class(c) = self.semantic.nodes().get_node(class.0).kind() {
                            self.parents
                                .insert(id, Value(c.body.node_id.get(), class.1));
                        }
                        let mut chain = BTreeSet::new();
                        while let Some(inits) = self.initializers.get(&class) {
                            if !chain.insert(class) {
                                break;
                            }
                            if !constructed.insert(class) {
                                let Some(left) = remaining.checked_sub(1 + inits.len()) else {
                                    break;
                                };
                                remaining = left;
                            }
                            self.fields.entry(id).or_default();
                            if let AstKind::Class(c) =
                                self.semantic.nodes().get_node(class.0).kind()
                                && let Some(obj) = class_guaranteed_returned_object(c)
                            {
                                pending.push(Step::Replace(id, obj.node_id.get()));
                            }
                            pending.extend(
                                inits
                                    .iter()
                                    .rev()
                                    .map(|&init| Step::Enter(init, Entry::Instance(id))),
                            );
                            let Some(base) = self.parents.get(&class) else {
                                break;
                            };
                            class = *base;
                        }
                    }
                    AstKind::CallExpression(c) => {
                        self.results.remove(&id);
                        let callee = self.value(&c.callee).0;
                        if invocation::synchronous(self.semantic.nodes().get_node(callee).kind())
                            .is_some()
                        {
                            pending.push(Step::Enter(callee, Entry::Call(id)));
                        } else if let Some(value) = self.builtin(c, aliases) {
                            self.results.insert(id, value);
                        }
                    }
                    _ => {}
                },
            }
            if returned.is_some() {
                let next = pending
                    .iter()
                    .rposition(|s| {
                        matches!(
                            s,
                            Step::Result(..)
                                | Step::Alternate(_)
                                | Step::EndUnknownArm(_)
                                | Step::Finally(_)
                                | Step::Resume(..)
                        )
                    })
                    .expect("return in active call");
                pending.truncate(next + 1);
            }
        }
    }

    fn at(&self, id: NodeId) -> Value {
        self.results.get(&id).copied().unwrap_or(Value(id, 0))
    }

    fn fresh(&mut self, id: NodeId) -> Value {
        self.serial += 1;
        let value = Value(id, self.serial);
        self.results.insert(id, value);
        value
    }

    fn register_getter(&mut self, marker: Value, function: NodeId) {
        let scope = self.semantic.scoping();
        let captured =
            literal_members::return_expression(self.semantic.nodes().get_node(function).kind())
                .and_then(|e| e.get_identifier_reference())
                .and_then(|i| identifier_symbol(scope, i))
                .filter(|&s| !scope.symbol_is_mutated(s))
                .and_then(|s| self.values.get(&s).copied());
        self.getters.insert(marker, (function, captured));
    }

    fn bind_call(&mut self, callee: NodeId, site: NodeId) {
        let nodes = self.semantic.nodes();
        let AstKind::CallExpression(call) = nodes.get_node(site).kind() else {
            return;
        };
        if let Some(m) = call.callee.get_inner_expression().get_member_expr() {
            self.receivers.insert(callee, self.value(m.object()));
        }
        let Some((params, _)) = invocation::synchronous(nodes.get_node(callee).kind()) else {
            return;
        };
        let limit = if params.rest.is_some() {
            usize::MAX
        } else {
            params.items.len()
        };
        let (args, complete) = self.arguments(call, limit);
        for (i, p) in params.items.iter().enumerate() {
            let mut value =
                args.get(i)
                    .copied()
                    .flatten()
                    .unwrap_or(if complete { MISSING } else { UNKNOWN });
            if let Some(d) = &p.initializer {
                value = self.defaulted(value, d);
            }
            self.bind(&p.pattern, value);
        }
        if let Some(rest) = &params.rest {
            let id = self.fresh(rest.rest.node_id.get());
            self.store_array(id, args.into_iter().skip(params.items.len()), complete);
            self.bind(&rest.rest.argument, id);
        }
    }

    fn arguments(&mut self, call: &CallExpression<'s>, limit: usize) -> (Vec<Option<Value>>, bool) {
        let mut args = Vec::new();
        let mut complete = true;
        for arg in &call.arguments {
            if args.len() >= limit {
                break;
            }
            if let Argument::SpreadElement(spread) = arg {
                if !self.spread(&spread.argument, &mut args) {
                    complete = false;
                    break;
                }
            } else if let Some(e) = arg.as_expression() {
                args.push(Some(self.value(e)));
            }
        }
        (args, complete)
    }

    fn mutate_array(
        &mut self,
        c: &CallExpression<'s>,
        aliases: &StaticHookAliases,
    ) -> Option<Value> {
        let member = c.callee.get_inner_expression().get_member_expr()?;
        let source = self.value(member.object());
        let shape = *self.arrays.get(&source)?;
        let method = literal_members::member_key(self.semantic, member)?;
        if !is_mutating_array_method(&method)
            || self.fields[&source].contains_key(&method)
            || !aliases.builtin_prototype_method_is_intact(StateReceiverKind::Array, &method)
        {
            return None;
        }
        use PreciseArrayMutation as Edit;
        let len = shape.prefix;
        let edit =
            StaticHookAliasCollector::parse_array_mutation(&method, c.arguments.len(), |i| {
                let e = c.arguments.get(i)?.as_expression()?;
                StaticHookAliasCollector::static_array_integer(literal_members::stored(
                    self.semantic,
                    e,
                ))
            });
        let (args, complete) = self.arguments(c, usize::MAX);
        // Never materialize an arbitrary length assignment. Unknown edits
        // invalidate the old slots rather than retaining a stale class value.
        if !complete || !shape.complete || len > self.spread_budget {
            self.resize(source, 0, false);
            return None;
        }
        self.spread_budget -= len;
        let mut slots: Vec<_> = (0..len)
            .map(|i| self.member(source, &i.to_string()))
            .collect();
        let index = |n| StaticHookAliasCollector::normalized_array_start(n, len);
        let mut result = None;
        match edit {
            Some(Edit::Push(_)) => slots.extend(args),
            Some(Edit::Unshift(_)) => {
                slots.splice(0..0, args);
            }
            Some(Edit::Pop) => result = Some(slots.pop().flatten().unwrap_or(MISSING)),
            Some(Edit::Shift) => {
                result = Some(if len == 0 {
                    MISSING
                } else {
                    slots.remove(0).unwrap_or(MISSING)
                })
            }
            Some(Edit::Reverse) => slots.reverse(),
            Some(Edit::Splice { start, delete, .. }) => {
                let start = index(start);
                let count = delete.map_or(len, |n| n.max(0) as usize).min(len - start);
                let removed: Vec<_> = slots
                    .splice(start..start + count, args.into_iter().skip(2))
                    .collect();
                let id = self.fresh(c.node_id.get());
                self.store_array(id, removed.into_iter(), true);
                result = Some(id);
            }
            Some(Edit::Fill { start, end }) => {
                let start = index(start);
                slots[start..end.map_or(len, index).max(start)]
                    .fill(Some(args.first().copied().flatten().unwrap_or(MISSING)));
            }
            Some(Edit::CopyWithin { target, start, end }) => {
                let to = index(target);
                let start = index(start);
                let count = end.map_or(len, index).saturating_sub(start).min(len - to);
                slots.copy_within(start..start + count, to);
            }
            Some(Edit::Sort) if len <= 1 => {}
            Some(Edit::Sort) | None => {
                self.resize(source, 0, false);
                return None;
            }
        }
        self.resize(source, slots.len(), true);
        for (i, value) in slots.into_iter().enumerate() {
            let key = i.to_string();
            if self.fields[&source].get(&key).copied() != value {
                if let Some(v) = value {
                    self.put(source, key, v);
                } else {
                    self.remove(source, key);
                }
            }
        }
        if array_mutation_returns_receiver(&method) {
            Some(source)
        } else {
            result
        }
    }

    fn builtin(&mut self, c: &CallExpression<'s>, aliases: &StaticHookAliases) -> Option<Value> {
        let Some((global, method)) = literal_members::global_method(self.semantic, aliases, c)
        else {
            return self.mutate_array(c, aliases);
        };
        let arg = |i: usize| c.arguments.get(i)?.as_expression();
        let dest = self.value(arg(0)?);
        match (global.as_str(), method.as_str()) {
            ("Reflect", "get" | "set" | "deleteProperty") => {
                let key =
                    static_from_entries_key_name(literal_members::stored(self.semantic, arg(1)?))?;
                let receiver = |index| arg(index).map_or(dest, |x| self.value(x));
                match method.as_str() {
                    "get" => return self.read(dest, &key, receiver(2)),
                    "set" => self.put(receiver(3), key, self.value(arg(2)?)),
                    _ => self.remove(dest, key),
                }
                None
            }
            ("Object" | "Reflect", "defineProperty") => {
                let key =
                    static_from_entries_key_name(literal_members::stored(self.semantic, arg(1)?))?;
                self.define(dest, key, self.value(arg(2)?));
                (global == "Object").then_some(dest)
            }
            ("Object", "defineProperties" | "create") => {
                let target = if method == "create" {
                    let id = self.fresh(c.node_id.get());
                    self.parents.insert(id, dest);
                    self.fields.insert(id, BTreeMap::new());
                    id
                } else {
                    dest
                };
                if let Some(descriptors) = arg(1) {
                    for (key, desc) in self.copy(self.value(descriptors)) {
                        self.define(target, key, desc);
                    }
                }
                Some(target)
            }
            ("Object", "assign") => {
                for source in c.arguments.iter().skip(1) {
                    for (key, value) in self.copy(self.value(source.as_expression()?)) {
                        self.put(dest, key, value);
                    }
                }
                Some(dest)
            }
            ("Object", "freeze" | "seal" | "preventExtensions") => Some(dest),
            _ => None,
        }
    }

    fn define(&mut self, dest: Value, key: String, desc: Value) {
        if !self.fields.contains_key(&desc) {
            return;
        }
        let prior = self
            .fields
            .get(&dest)
            .and_then(|fields| fields.get(&key))
            .copied();
        let slot = (dest, key.clone());
        let was_hidden = self.hidden.contains(&slot);
        // Updating an existing property preserves omitted attributes. A new
        // descriptor starts non-enumerable, unlike an ordinary assignment.
        let hidden = self
            .member(desc, "enumerable")
            .map(|e| match self.semantic.nodes().get_node(e.0).kind() {
                AstKind::BooleanLiteral(v) => !v.value,
                AstKind::NumericLiteral(v) => v.value == 0.0,
                AstKind::StringLiteral(v) => v.value.is_empty(),
                AstKind::NullLiteral(_) | AstKind::IdentifierReference(_) => true,
                _ => false,
            })
            .unwrap_or(prior.is_none() || was_hidden);
        if hidden != was_hidden {
            self.changes
                .push(Change::Visibility(slot.clone(), was_hidden));
            if hidden {
                self.hidden.insert(slot);
            } else {
                self.hidden.remove(&slot);
            }
        }
        let value = if let Some(getter) = self.member(desc, "get") {
            let marker = match self.semantic.nodes().get_node(desc.0).kind() {
                AstKind::ObjectExpression(o) => o
                    .properties
                    .iter()
                    .find_map(|p| match p {
                        OxcObjectPropertyKind::ObjectProperty(p)
                            if p.key.static_name().as_deref() == Some("get") =>
                        {
                            Some(Value(p.node_id.get(), desc.1))
                        }
                        _ => None,
                    })
                    .unwrap_or(desc),
                _ => desc,
            };
            self.register_getter(marker, getter.0);
            marker
        } else if self.member(desc, "set").is_some() {
            prior
                .filter(|id| self.getters.contains_key(id))
                .unwrap_or(MISSING)
        } else {
            self.member(desc, "value").or(prior).unwrap_or(MISSING)
        };
        self.put(dest, key, value);
    }

    fn is_class(&self, v: Value) -> bool {
        self.class_choices.contains(&v)
            || matches!(
                self.semantic.nodes().get_node(v.0).kind(),
                AstKind::Class(_)
            )
    }

    fn check(&mut self, element: &JSXElement<'s>) {
        let tag = raw_jsx_name(self.semantic.scoping(), &element.opening_element.name);
        let value = match tag {
            RawJsxName::Component(s) => Some(self.local(s)),
            RawJsxName::Member { root, properties } => self.select(self.local(root), &properties),
            _ => None,
        };
        if value.is_some_and(|v| self.is_class(v)) {
            self.rejected.insert(source_span(element.span));
        }
    }

    fn write(&mut self, symbol: SymbolId, value: Value) {
        self.changes.push(Change::Local(symbol, self.local(symbol)));
        self.values.insert(symbol, value);
        if let AstKind::Class(c) = self.semantic.nodes().get_node(value.0).kind() {
            self.bindings.insert(symbol, source_span(c.span));
        }
    }

    fn remove(&mut self, dest: Value, key: String) {
        let slot = (dest, key.clone());
        if self.hidden.remove(&slot) {
            self.changes.push(Change::Visibility(slot, true));
        }
        if let Some(old) = self.fields.get_mut(&dest).and_then(|f| f.remove(&key)) {
            self.changes.push(Change::Field(dest, key, Some(old)));
        }
    }

    fn resize(&mut self, dest: Value, prefix: usize, complete: bool) {
        let shape = self.arrays[&dest];
        self.changes.push(Change::Shape(dest, shape));
        self.arrays.insert(dest, ArrayShape { prefix, complete });
        if prefix < shape.prefix || !shape.complete {
            let deleted: Vec<_> = self.fields[&dest]
                .keys()
                .filter(|k| literal_members::array_index(k).is_some_and(|i| i >= prefix))
                .cloned()
                .collect();
            for key in deleted {
                self.remove(dest, key);
            }
        }
    }

    fn put(&mut self, dest: Value, key: String, value: Value) {
        if let Some(&shape) = self.arrays.get(&dest) {
            if key == "length" {
                // Truncation deletes entries. Extending later only creates holes.
                let length = match self.semantic.nodes().get_node(value.0).kind() {
                    AstKind::NumericLiteral(v)
                        if v.value <= f64::from(u32::MAX) && v.value.fract() == 0.0 =>
                    {
                        Some(v.value as usize)
                    }
                    AstKind::StringLiteral(v) => v.value.parse::<u32>().ok().map(|n| n as usize),
                    _ => None,
                };
                match length {
                    Some(n) if shape.complete || n <= shape.prefix => self.resize(dest, n, true),
                    Some(_) => self.resize(dest, shape.prefix, false),
                    None => self.resize(dest, 0, false),
                }
                return;
            }
            if shape.complete
                && let Some(i) = literal_members::array_index(&key)
                && i >= shape.prefix
            {
                self.resize(dest, i + 1, true);
            }
        }
        let old = self
            .fields
            .entry(dest)
            .or_default()
            .insert(key.clone(), value);
        self.changes.push(Change::Field(dest, key, old));
    }

    // Record the first arm's final values, then fill in locations written
    // only by the second arm using their original values from the undo log.
    fn snapshot(&self, from: usize) -> BranchWrites {
        let mut writes = BranchWrites::default();
        self.branch_writes(&self.changes[from..], &mut writes, true);
        writes
    }

    fn finish_exits(&mut self, scope: ReturnScope, mut result: Option<Value>) -> Option<Value> {
        // Walk each interval once. Do not replay writes produced by the
        // merges themselves as part of the original execution history.
        let mut previous = BranchWrites::default();
        let mut end = self.changes.len();
        for (from, value, mut data) in scope.exits.into_iter().rev() {
            self.branch_writes(&self.changes[from..end], &mut previous, false);
            end = from;
            data.inherit(&mut previous);
            self.join(data);
            result = Some(result.map_or(value, |v| self.join_value(value, v)));
        }
        result
    }

    fn branch_writes(&self, changes: &[Change], writes: &mut BranchWrites, current: bool) {
        for change in changes.iter().rev() {
            match change {
                Change::Local(id, old) => {
                    writes
                        .locals
                        .insert(*id, if current { self.local(*id) } else { *old });
                }
                Change::Field(owner, key, old) => {
                    let value = if current {
                        self.fields[owner].get(key).copied()
                    } else {
                        *old
                    };
                    writes.fields.insert((*owner, key.clone()), value);
                }
                Change::Shape(owner, old) => {
                    writes
                        .arrays
                        .insert(*owner, if current { self.arrays[owner] } else { *old });
                }
                Change::Visibility(slot, old) => {
                    let hidden = if current {
                        self.hidden.contains(slot)
                    } else {
                        *old
                    };
                    writes.visibility.insert(slot.clone(), hidden);
                }
            }
        }
    }

    fn join_value(&mut self, left: Value, right: Value) -> Value {
        if left == right {
            return left;
        }
        // A union of classes is still invalid as a JSX tag. Never share
        // its properties with another choice, even in the same conditional.
        self.serial += 1;
        let result = Value(NodeId::ROOT, self.serial + 1);
        if self.is_class(left) && self.is_class(right) {
            self.class_choices.insert(result);
        }
        result
    }

    fn join(&mut self, left: BranchWrites) {
        self.apply(left, true);
    }

    fn apply(&mut self, left: BranchWrites, merge: bool) {
        for (id, value) in left.locals {
            let current = self.local(id);
            if current != value {
                let merged = if merge {
                    self.join_value(value, current)
                } else {
                    value
                };
                self.write(id, merged);
            }
        }
        for ((owner, key), value) in left.fields {
            let current = self.fields[&owner].get(&key).copied();
            if current != value {
                if merge {
                    let merged =
                        self.join_value(value.unwrap_or(MISSING), current.unwrap_or(MISSING));
                    self.put(owner, key, merged);
                } else if let Some(v) = value {
                    self.put(owner, key, v);
                } else {
                    self.remove(owner, key);
                }
            }
        }
        for (owner, shape) in left.arrays {
            let current = self.arrays[&owner];
            if current != shape {
                if merge {
                    self.resize(owner, shape.prefix.min(current.prefix), false);
                } else {
                    self.resize(owner, shape.prefix, shape.complete);
                }
            }
        }
        for (slot, hidden) in left.visibility {
            if hidden && self.hidden.insert(slot.clone()) {
                self.changes.push(Change::Visibility(slot, false));
            } else if !merge && !hidden && self.hidden.remove(&slot) {
                self.changes.push(Change::Visibility(slot, true));
            }
        }
    }

    fn restore(&mut self, from: usize) {
        for change in self.changes.drain(from..).rev() {
            match change {
                Change::Shape(dest, old) => {
                    self.arrays.insert(dest, old);
                }
                Change::Local(symbol, old) => {
                    self.values.insert(symbol, old);
                }
                Change::Visibility(slot, was_hidden) => {
                    if was_hidden {
                        self.hidden.insert(slot);
                    } else {
                        self.hidden.remove(&slot);
                    }
                }
                Change::Field(dest, key, old) => {
                    let slots = self.fields.entry(dest).or_default();
                    if let Some(v) = old {
                        slots.insert(key, v);
                    } else {
                        slots.remove(&key);
                    }
                }
            }
        }
    }

    fn local(&self, id: SymbolId) -> Value {
        self.values
            .get(&id)
            .copied()
            .unwrap_or_else(|| self.at(self.semantic.scoping().symbol_declaration(id)))
    }

    fn class_owner(&self, node: NodeId) -> Option<Value> {
        for parent in self.semantic.nodes().ancestor_kinds(node) {
            match parent {
                AstKind::Class(_) => return Some(self.at(parent.node_id())),
                AstKind::PropertyDefinition(p) if !p.r#static => {
                    return self.receivers.get(&parent.node_id()).copied();
                }
                AstKind::Function(_) => return self.receivers.get(&parent.node_id()).copied(),
                _ => {}
            }
        }
        None
    }

    // Accessors read the live receiver. Spreads and rest copies store the value
    // once, without carrying over the accessor or non-enumerable class methods.
    fn copy(&self, source: Value) -> BTreeMap<String, Value> {
        self.fields
            .get(&source)
            .into_iter()
            .flat_map(|f| f.keys())
            .filter(|k| !self.hidden.contains(&(source, (*k).clone())))
            .map(|k| (k.clone(), self.member(source, k).unwrap_or(MISSING)))
            .collect()
    }

    fn member(&self, owner: Value, key: &str) -> Option<Value> {
        self.read(owner, key, owner)
    }

    fn read(&self, source: Value, key: &str, mut owner: Value) -> Option<Value> {
        let mut slot = self.raw_member(source, key)?;
        let mut path: Vec<String> = Vec::new();
        let mut seen = BTreeSet::new();
        loop {
            if let Some(&(getter, captured)) = self.getters.get(&slot) {
                if let Some(value) = captured {
                    slot = value;
                    continue;
                }
                if !seen.insert((owner, slot)) {
                    return None;
                }
                let expr = literal_members::return_expression(
                    self.semantic.nodes().get_node(getter).kind(),
                )?;
                slot = self.base(expr, &mut path, Some(owner));
            } else if let Some(key) = path.pop() {
                owner = slot;
                slot = self.raw_member(owner, &key)?;
            } else {
                return Some(slot);
            }
        }
    }

    fn raw_member(&self, mut owner: Value, key: &str) -> Option<Value> {
        let mut seen = BTreeSet::new();
        loop {
            if let Some(v) = self.fields.get(&owner).and_then(|fields| fields.get(key)) {
                return Some(*v);
            }
            if let Some(v) = self.methods.get(&owner).and_then(|m| m.get(key)) {
                return Some(*v);
            }
            owner = *self.parents.get(&owner)?;
            if !seen.insert(owner) {
                return None;
            }
        }
    }

    fn select(&self, mut value: Value, path: &[String]) -> Option<Value> {
        for key in path {
            value = self.member(value, key)?;
        }
        Some(value)
    }

    fn undefined(&self, value: Value) -> bool {
        match self.semantic.nodes().get_node(value.0).kind() {
            AstKind::Program(_) => value == MISSING,
            AstKind::UnaryExpression(e) => e.operator == OxcUnaryOperator::Void,
            AstKind::IdentifierReference(i) if i.name == "undefined" => {
                identifier_symbol(self.semantic.scoping(), i).is_none()
            }
            _ => false,
        }
    }

    fn signed_number(unary: &oxc::ast::ast::UnaryExpression<'_>) -> Option<f64> {
        let Expression::NumericLiteral(n) = unary.argument.get_inner_expression() else {
            return None;
        };
        match unary.operator {
            // Strict equality treats the two signed zeros as the same number.
            OxcUnaryOperator::UnaryNegation if n.value != 0.0 => Some(-n.value),
            OxcUnaryOperator::UnaryNegation | OxcUnaryOperator::UnaryPlus => Some(n.value),
            _ => None,
        }
    }

    // Only compare primitive values. Object identity and coercion can depend
    // on runtime state, and a missing argument is distinct from an unknown one.
    fn primitive(&self, expr: &Expression<'s>) -> Option<LiteralValue> {
        let value = self.value(expr);
        Some(match self.semantic.nodes().get_node(value.0).kind() {
            AstKind::BooleanLiteral(v) => LiteralValue::Boolean(v.value),
            AstKind::NumericLiteral(v) => LiteralValue::Number(NumberLiteral::from_f64(v.value)),
            AstKind::StringLiteral(v) => {
                LiteralValue::String(oxc_javascript_string(&v.value, v.lone_surrogates)?)
            }
            AstKind::NullLiteral(_) => LiteralValue::Null,
            _ if self.undefined(value) => LiteralValue::Undefined,
            AstKind::UnaryExpression(u) => {
                LiteralValue::Number(NumberLiteral::from_f64(Self::signed_number(u)?))
            }
            _ => return None,
        })
    }

    // Resolve members through the same cycle-checked slots as JSX reads.
    // Getter traversal only consults choices that have already been made.
    fn test(&self, expr: &Expression<'s>, nullish: bool) -> Option<bool> {
        let mut test = expr.get_inner_expression();
        let mut negate = false;
        while let Expression::UnaryExpression(u) = test
            && u.operator == OxcUnaryOperator::LogicalNot
        {
            if nullish {
                return Some(false);
            }
            negate = !negate;
            test = u.argument.get_inner_expression();
        }
        if let Expression::BinaryExpression(b) = test
            && matches!(
                b.operator,
                OxcBinaryOperator::StrictEquality | OxcBinaryOperator::StrictInequality
            )
        {
            if nullish {
                return Some(false);
            }
            let equal = self.primitive(&b.left)? == self.primitive(&b.right)?;
            return Some(equal ^ negate ^ (b.operator == OxcBinaryOperator::StrictInequality));
        }
        let value = self.value(test);
        let kind = self.semantic.nodes().get_node(value.0).kind();
        if self.undefined(value) || matches!(kind, AstKind::NullLiteral(_)) {
            return Some(nullish || negate);
        }
        let truth = match kind {
            AstKind::BooleanLiteral(v) => v.value,
            AstKind::UnaryExpression(u) => Self::signed_number(u)? != 0.0,
            AstKind::NumericLiteral(v) => v.value != 0.0,
            AstKind::StringLiteral(v) => !v.value.is_empty(),
            AstKind::Class(_)
            | AstKind::Function(_)
            | AstKind::ArrowFunctionExpression(_)
            | AstKind::ArrayExpression(_)
            | AstKind::ObjectExpression(_) => true,
            _ => return None,
        };
        Some(!nullish && truth != negate)
    }

    fn defaulted(&self, value: Value, default: &Expression<'s>) -> Value {
        if self.undefined(value) {
            self.value(default)
        } else {
            value
        }
    }

    fn array_rest(&mut self, id: Value, value: Value, start: usize) {
        if let Some(a) = self.arrays.get(&value) {
            self.arrays.insert(
                id,
                ArrayShape {
                    prefix: a.prefix.saturating_sub(start),
                    complete: a.complete,
                },
            );
        }
        let slots = self.fields[&value]
            .iter()
            .filter_map(|(key, &v)| {
                let index = literal_members::array_index(key)?.checked_sub(start)?;
                Some((index.to_string(), v))
            })
            .collect();
        self.fields.insert(id, slots);
    }

    fn value(&self, expr: &Expression<'s>) -> Value {
        let mut path = Vec::new();
        let value = self.base(expr, &mut path, None);
        path.reverse();
        self.select(value, &path)
            .unwrap_or_else(|| self.at(expr.node_id()))
    }

    fn base(
        &self,
        expr: &Expression<'s>,
        path: &mut Vec<String>,
        receiver: Option<Value>,
    ) -> Value {
        let mut current = expr;
        loop {
            current = match current.get_inner_expression() {
                Expression::CallExpression(c)
                    if let Some(v) = self.results.get(&c.node_id.get()) =>
                {
                    break *v;
                }
                Expression::ThisExpression(t)
                    if let Some(class) = receiver.or_else(|| self.class_owner(t.node_id.get())) =>
                {
                    break class;
                }
                Expression::Identifier(id)
                    if let Some(s) = identifier_symbol(self.semantic.scoping(), id) =>
                {
                    break self.local(s);
                }
                Expression::AssignmentExpression(a)
                    if a.operator == OxcAssignmentOperator::Assign =>
                {
                    &a.right
                }
                Expression::ConditionalExpression(c)
                    if let Some(test) =
                        literal_members::branch_truth(self.semantic, &c.test, None)
                            .or_else(|| self.choices.get(&c.node_id.get()).copied()) =>
                {
                    if test {
                        &c.consequent
                    } else {
                        &c.alternate
                    }
                }
                Expression::LogicalExpression(e)
                    if let Some(right) = logical_right(self.semantic, e)
                        .or_else(|| self.choices.get(&e.node_id.get()).copied()) =>
                {
                    if right {
                        &e.right
                    } else {
                        &e.left
                    }
                }
                Expression::SequenceExpression(s) if let Some(last) = s.expressions.last() => last,
                inner
                    if let Some(m) = inner.get_member_expr()
                        && let Some(key) = literal_members::member_key(self.semantic, m) =>
                {
                    path.push(key);
                    m.object()
                }
                inner => break self.at(inner.node_id()),
            };
        }
    }

    fn key(&self, key: &OxcPropertyKey<'s>) -> Option<String> {
        if key.is_private_identifier() {
            return None;
        }
        key.as_expression()
            .and_then(|e| static_from_entries_key_name(literal_members::stored(self.semantic, e)))
            .or_else(|| key.static_name().map(|k| k.into_owned()))
    }

    fn class(&mut self, class: &Class<'s>) {
        let id = self.fresh(class.node_id.get());
        if let Some(base) = &class.super_class {
            let base = self.value(base);
            self.parents.insert(id, base);
            if let AstKind::Class(c) = self.semantic.nodes().get_node(base.0).kind() {
                self.parents.insert(
                    Value(class.body.node_id.get(), id.1),
                    Value(c.body.node_id.get(), base.1),
                );
            }
        }
        self.fields.entry(id).or_default();
        let mut inits = Vec::new();
        let mut constructor = None;
        for element in &class.body.body {
            if let ClassElement::PropertyDefinition(p) = element
                && !p.r#static
            {
                inits.push(p.node_id.get());
            }
            if let ClassElement::MethodDefinition(m) = element
                && m.kind == MethodDefinitionKind::Constructor
            {
                constructor = Some(m.value.node_id.get());
            }
            if let ClassElement::MethodDefinition(m) = element
                && m.kind != MethodDefinitionKind::Constructor
                && let Some(key) = self.key(&m.key)
            {
                let owner = if m.r#static {
                    id
                } else {
                    Value(class.body.node_id.get(), id.1)
                };
                let function = m.value.node_id.get();
                let marker = Value(m.node_id.get(), id.1);
                if m.kind == MethodDefinitionKind::Get {
                    self.register_getter(marker, function);
                }
                let slots = self.methods.entry(owner).or_default();
                match m.kind {
                    MethodDefinitionKind::Get => {
                        slots.insert(key, marker);
                    }
                    MethodDefinitionKind::Set
                        if slots
                            .get(&key)
                            .is_some_and(|v| self.getters.contains_key(v)) => {}
                    _ => {
                        slots.insert(key, Value(function, id.1));
                    }
                }
            }
        }
        inits.extend(constructor);
        self.initializers.insert(id, inits);
        if let Some(symbol) = class.id.as_ref().and_then(|id| id.symbol_id.get()) {
            self.bindings.insert(symbol, source_span(class.span));
        }
    }

    fn declare(&mut self, d: &VariableDeclarator<'s>) {
        let Some(init) = &d.init else { return };
        if let Some(id) = d.id.get_binding_identifier()
            && let Expression::ClassExpression(c) = init.get_inner_expression()
        {
            self.bindings.insert(id.symbol_id(), source_span(c.span));
        }
        self.bind(&d.id, self.value(init));
    }

    fn bind(&mut self, pattern: &BindingPattern<'s>, value: Value) {
        let mut pending = vec![(pattern, value)];
        while let Some((pattern, value)) = pending.pop() {
            if let BindingPattern::AssignmentPattern(p) = pattern {
                pending.push((&p.left, self.defaulted(value, &p.right)));
                continue;
            }
            if let BindingPattern::BindingIdentifier(id) = pattern {
                self.values.insert(id.symbol_id(), value);
                continue;
            }
            if !self.fields.contains_key(&value) {
                // A later invocation must not inherit a destructured argument.
                for id in pattern.get_binding_identifiers() {
                    self.values.insert(id.symbol_id(), UNKNOWN);
                }
                continue;
            }
            let first = pending.len();
            if let BindingPattern::ArrayPattern(a) = pattern {
                for (i, item) in a.elements.iter().enumerate() {
                    if let Some(next) = item {
                        pending.push((next, self.index(value, i)));
                    }
                }
                if let Some(r) = &a.rest {
                    let dest = self.fresh(r.node_id.get());
                    self.array_rest(dest, value, a.elements.len());
                    pending.push((&r.argument, dest));
                }
            } else if let BindingPattern::ObjectPattern(o) = pattern {
                let mut rest = o.rest.as_ref().map(|_| self.copy(value));
                for p in &o.properties {
                    if let Some(k) = self.key(&p.key) {
                        if let Some(tail) = &mut rest {
                            tail.remove(&k);
                        }
                        pending.push((&p.value, self.member(value, &k).unwrap_or(MISSING)));
                    }
                }
                if let (Some(r), Some(rest)) = (&o.rest, rest) {
                    let dest = self.fresh(r.node_id.get());
                    self.fields.insert(dest, rest);
                    pending.push((&r.argument, dest));
                }
            }
            // A default can refer to a name initialized earlier in this pattern.
            pending[first..].reverse();
        }
    }

    fn object(&mut self, object: &ObjectExpression<'s>) {
        let dest = self.fresh(object.node_id.get());
        let mut slots = BTreeMap::new();
        for entry in &object.properties {
            match entry {
                OxcObjectPropertyKind::ObjectProperty(p) => {
                    if let Some(key) = self.key(&p.key) {
                        match p.kind {
                            PropertyKind::Get => {
                                let marker = Value(p.node_id.get(), dest.1);
                                self.register_getter(marker, self.value(&p.value).0);
                                slots.insert(key, marker);
                            }
                            PropertyKind::Set
                                if slots
                                    .get(&key)
                                    .is_some_and(|v| self.getters.contains_key(v)) => {}
                            _ => {
                                slots.insert(key, self.value(&p.value));
                            }
                        }
                    }
                }
                OxcObjectPropertyKind::SpreadProperty(p) => {
                    slots.extend(self.copy(self.value(&p.argument)));
                }
            }
        }
        self.fields.insert(dest, slots);
    }

    fn index(&self, source: Value, i: usize) -> Value {
        if self
            .arrays
            .get(&source)
            .is_some_and(|a| !a.complete && i >= a.prefix)
        {
            return UNKNOWN;
        }
        self.member(source, &i.to_string()).unwrap_or(MISSING)
    }

    fn spread(&mut self, expr: &Expression<'s>, out: &mut Vec<Option<Value>>) -> bool {
        let source = self.value(expr);
        let Some(shape) = self.arrays.get(&source) else {
            return false;
        };
        // Array iteration emits undefined for holes, including trailing holes.
        let count = shape.prefix.min(self.spread_budget);
        self.spread_budget -= count;
        out.extend((0..count).map(|i| Some(self.index(source, i))));
        shape.complete && count == shape.prefix
    }

    fn store_array(
        &mut self,
        id: Value,
        values: impl ExactSizeIterator<Item = Option<Value>>,
        complete: bool,
    ) {
        self.arrays.insert(
            id,
            ArrayShape {
                prefix: values.len(),
                complete,
            },
        );
        let slots = values
            .enumerate()
            .filter_map(|(i, v)| Some((i.to_string(), v?)))
            .collect();
        self.fields.insert(id, slots);
    }

    fn array(&mut self, array: &ArrayExpression<'s>) {
        let mut items = Vec::new();
        let mut complete = true;
        for element in &array.elements {
            if let ArrayExpressionElement::SpreadElement(spread) = element {
                if !self.spread(&spread.argument, &mut items) {
                    complete = false;
                    break;
                }
            } else {
                items.push(element.as_expression().map(|e| self.value(e)));
            }
        }
        let dest = self.fresh(array.node_id.get());
        self.store_array(dest, items.into_iter(), complete);
    }

    fn assign(&mut self, a: &AssignmentExpression<'s>) {
        if a.operator != OxcAssignmentOperator::Assign {
            return;
        }
        enum Write<'r, 'a> {
            Target(&'r AssignmentTarget<'a>),
            Element(&'r AssignmentTargetMaybeDefault<'a>),
            Name(&'r oxc::ast::ast::AssignmentTargetPropertyIdentifier<'a>),
        }
        let mut pending = vec![(Write::Target(&a.left), self.value(&a.right))];
        while let Some((next, mut value)) = pending.pop() {
            let target = match next {
                Write::Target(t) => t,
                Write::Element(t) => {
                    if let AssignmentTargetMaybeDefault::AssignmentTargetWithDefault(d) = t {
                        value = self.defaulted(value, &d.init);
                    }
                    let Some(t) = assignment_binding(t) else {
                        continue;
                    };
                    t
                }
                Write::Name(t) => {
                    if let Some(id) = identifier_symbol(self.semantic.scoping(), &t.binding) {
                        if let Some(d) = &t.init {
                            value = self.defaulted(value, d);
                        }
                        self.write(id, value);
                    }
                    continue;
                }
            };
            if let Some(id) = direct_assignment_target_identifier(target)
                && let Some(symbol) = identifier_symbol(self.semantic.scoping(), id)
            {
                self.write(symbol, value);
            } else if let Some(m) = assignment_target_member(target)
                && let Some(key) = literal_members::member_key(self.semantic, m)
            {
                let dest = self.value(m.object());
                self.put(dest, key, value);
            } else if self.fields.contains_key(&value) {
                let first = pending.len();
                if let AssignmentTarget::ArrayAssignmentTarget(p) = target {
                    for (i, item) in p.elements.iter().enumerate() {
                        if let Some(t) = item {
                            pending.push((Write::Element(t), self.index(value, i)));
                        }
                    }
                    if let Some(r) = &p.rest {
                        let dest = self.fresh(r.node_id.get());
                        self.array_rest(dest, value, p.elements.len());
                        pending.push((Write::Target(&r.target), dest));
                    }
                } else if let AssignmentTarget::ObjectAssignmentTarget(p) = target {
                    let mut rest = p.rest.as_ref().map(|_| self.copy(value));
                    for prop in &p.properties {
                        let (key, write) = match prop {
                            AssignmentTargetProperty::AssignmentTargetPropertyIdentifier(t) => {
                                (t.binding.name.to_string(), Write::Name(t))
                            }
                            AssignmentTargetProperty::AssignmentTargetPropertyProperty(t) => {
                                let Some(k) = self.key(&t.name) else {
                                    continue;
                                };
                                (k, Write::Element(&t.binding))
                            }
                        };
                        pending.push((write, self.member(value, &key).unwrap_or(MISSING)));
                        if let Some(tail) = &mut rest {
                            tail.remove(&key);
                        }
                    }
                    if let (Some(r), Some(rest)) = (&p.rest, rest) {
                        let dest = self.fresh(r.node_id.get());
                        self.fields.insert(dest, rest);
                        pending.push((Write::Target(&r.target), dest));
                    }
                }
                // Expand only this level in reverse so writes execute left to right.
                pending[first..].reverse();
            }
        }
    }
}

impl Builder<'_, '_> {
    pub(super) fn validate_class_components(
        &mut self,
        classes: &ClassBindingCollector<'_>,
        tags: &[(RawJsxName, SourceSpan)],
    ) {
        for (tag, span) in tags {
            let (root, properties) = match tag {
                RawJsxName::Component(symbol) => (*symbol, &[][..]),
                RawJsxName::Member { root, properties } => (*root, properties.as_slice()),
                _ => continue,
            };
            if !classes.rejected.contains(span) {
                continue;
            }
            let mut name = self.semantic.scoping().symbol_name(root).to_owned();
            for property in properties {
                name.push('.');
                name.push_str(property);
            }
            self.diagnostics.push(
                error(
                    "FICT-COMPONENT-CLASS",
                    "class components are not supported; Fict components must be functions",
                    *span,
                )
                .with_note(format!("class JSX component: {name}"))
                .with_help("replace the class with a function component"),
            );
        }
    }
}
