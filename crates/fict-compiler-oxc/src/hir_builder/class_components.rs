//! Track the values selected by local JSX tags. A binding copies a value,
//! an object alias shares its slots, and a spread copies those slots once.

use super::*;
use oxc::syntax::node::NodeId;

// A missing destructured field assigns undefined. Program nodes never occur
// as values, so this also works for holes that have no expression of their own.
const MISSING: NodeId = NodeId::ROOT;

#[derive(Default)]
struct Body {
    operations: Vec<NodeId>,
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
        if test != Some(false) {
            self.visit_statement(&s.consequent);
        }
        if test != Some(true)
            && let Some(other) = &s.alternate
        {
            self.visit_statement(other);
        }
    }

    fn visit_while_statement(&mut self, s: &WhileStatement<'a>) {
        self.visit_expression(&s.test);
        if literal_members::branch_truth(self.semantic, &s.test, None) != Some(false) {
            self.visit_statement(&s.body);
        }
    }

    fn visit_for_statement(&mut self, s: &ForStatement<'a>) {
        if let Some(init) = &s.init {
            self.visit_for_statement_init(init);
        }
        if let Some(test) = &s.test {
            self.visit_expression(test);
            if literal_members::branch_truth(self.semantic, test, None) == Some(false) {
                return;
            }
        }
        self.visit_statement(&s.body);
        if let Some(update) = &s.update {
            self.visit_expression(update);
        }
    }

    fn visit_conditional_expression(&mut self, e: &ConditionalExpression<'a>) {
        self.visit_expression(&e.test);
        let test = literal_members::branch_truth(self.semantic, &e.test, None);
        if test != Some(false) {
            self.visit_expression(&e.consequent);
        }
        if test != Some(true) {
            self.visit_expression(&e.alternate);
        }
    }

    fn visit_logical_expression(&mut self, e: &LogicalExpression<'a>) {
        self.visit_expression(&e.left);
        if logical_right(self.semantic, e) != Some(false) {
            self.visit_expression(&e.right);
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
        self.current().operations.push(p.node_id.get());
        if !p.r#static {
            self.stack.pop();
        }
    }

    fn enter_node(&mut self, node: AstKind<'a>) {
        match node {
            AstKind::Function(_) | AstKind::ArrowFunctionExpression(_) => {
                self.current().nested.push(node.node_id());
                self.stack.push(node.node_id());
            }
            AstKind::ClassBody(_) => {
                let class = self.semantic.nodes().parent_id(node.node_id());
                self.current().operations.push(class);
            }
            // The tag is selected before its attributes and children run.
            AstKind::JSXElement(_) => self.current().operations.push(node.node_id()),
            _ => {}
        }
    }

    fn leave_node(&mut self, node: AstKind<'a>) {
        match node {
            AstKind::Function(_) | AstKind::ArrowFunctionExpression(_) => {
                self.stack.pop();
            }
            AstKind::UnaryExpression(u) if u.operator == OxcUnaryOperator::Delete => {
                self.current().operations.push(node.node_id())
            }
            AstKind::VariableDeclarator(_)
            | AstKind::AssignmentExpression(_)
            | AstKind::ObjectExpression(_)
            | AstKind::ArrayExpression(_)
            | AstKind::NewExpression(_)
            | AstKind::CallExpression(_) => self.current().operations.push(node.node_id()),
            _ => {}
        }
    }
}

enum Change {
    Local(SymbolId, NodeId),
    Field(NodeId, String, Option<NodeId>),
    Visibility((NodeId, String), bool),
}

pub(super) struct ClassBindingCollector<'s> {
    semantic: &'s Semantic<'s>,
    // Reactive escapes need the original class body, even after a reassignment.
    pub(super) bindings: BTreeMap<SymbolId, SourceSpan>,
    rejected: BTreeSet<SourceSpan>,
    changes: Vec<Change>,
    hidden: BTreeSet<(NodeId, String)>,
    results: BTreeMap<NodeId, NodeId>,
    getters: BTreeMap<NodeId, NodeId>,
    methods: BTreeMap<NodeId, BTreeMap<String, NodeId>>,
    parents: BTreeMap<NodeId, NodeId>,
    initializers: BTreeMap<NodeId, Vec<NodeId>>,
    receivers: BTreeMap<NodeId, NodeId>,
    values: BTreeMap<SymbolId, NodeId>,
    fields: BTreeMap<NodeId, BTreeMap<String, NodeId>>,
}

impl<'s> ClassBindingCollector<'s> {
    pub(super) fn new(semantic: &'s Semantic<'s>) -> Self {
        Self {
            semantic,
            bindings: BTreeMap::new(),
            rejected: BTreeSet::new(),
            changes: Vec::new(),
            hidden: BTreeSet::new(),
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
        enum Entry {
            Deferred,
            Call,
            Instance(NodeId),
        }
        enum Step {
            Run(NodeId),
            Replace(NodeId, NodeId),
            Enter(NodeId, Entry),
            Leave(NodeId, Option<usize>),
        }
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
        let mut pending = vec![Step::Enter(NodeId::ROOT, Entry::Call)];
        while let Some(step) = pending.pop() {
            match step {
                Step::Replace(instance, object) => {
                    if let Some(fields) = self.fields.get(&object) {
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
                    pending.push(Step::Leave(id, deferred.then_some(self.changes.len())));
                    // A body without an observed call sees the final state of its
                    // enclosing scope. Its own writes must not leak to a sibling.
                    pending.extend(
                        body.nested
                            .iter()
                            .rev()
                            .map(|&id| Step::Enter(id, Entry::Deferred)),
                    );
                    pending.extend(body.operations.iter().rev().copied().map(Step::Run));
                }
                Step::Leave(id, checkpoint) => {
                    active.remove(&id);
                    self.receivers.remove(&id);
                    if let Some(from) = checkpoint {
                        self.restore(from);
                    }
                }
                Step::Run(id) => match self.semantic.nodes().get_node(id).kind() {
                    AstKind::Class(c) => self.class(c),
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
                        let mut class = self.value(&n.callee);
                        if let AstKind::Class(c) = self.semantic.nodes().get_node(class).kind() {
                            self.parents.insert(id, c.body.node_id.get());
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
                            if let AstKind::Class(c) = self.semantic.nodes().get_node(class).kind()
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
                        let callee = self.value(&c.callee);
                        if invocation::synchronous(self.semantic.nodes().get_node(callee).kind())
                            .is_some()
                        {
                            pending.push(Step::Enter(callee, Entry::Call));
                        } else if let Some(value) = self.builtin(c, aliases) {
                            self.results.insert(id, value);
                        }
                    }
                    _ => {}
                },
            }
        }
    }

    fn builtin(&mut self, c: &CallExpression<'s>, aliases: &StaticHookAliases) -> Option<NodeId> {
        let (global, method) = literal_members::global_method(self.semantic, aliases, c)?;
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
                    let id = c.node_id.get();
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

    fn define(&mut self, dest: NodeId, key: String, desc: NodeId) {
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
            .map(|e| match self.semantic.nodes().get_node(e).kind() {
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
            let marker = match self.semantic.nodes().get_node(desc).kind() {
                AstKind::ObjectExpression(o) => o
                    .properties
                    .iter()
                    .find_map(|p| match p {
                        OxcObjectPropertyKind::ObjectProperty(p)
                            if p.key.static_name().as_deref() == Some("get") =>
                        {
                            Some(p.node_id.get())
                        }
                        _ => None,
                    })
                    .unwrap_or(desc),
                _ => desc,
            };
            self.getters.insert(marker, getter);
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

    fn check(&mut self, element: &JSXElement<'s>) {
        let tag = raw_jsx_name(self.semantic.scoping(), &element.opening_element.name);
        let value = match tag {
            RawJsxName::Component(s) => Some(self.local(s)),
            RawJsxName::Member { root, properties } => self.select(self.local(root), &properties),
            _ => None,
        };
        if value
            .is_some_and(|v| matches!(self.semantic.nodes().get_node(v).kind(), AstKind::Class(_)))
        {
            self.rejected.insert(source_span(element.span));
        }
    }

    fn write(&mut self, symbol: SymbolId, value: NodeId) {
        self.changes.push(Change::Local(symbol, self.local(symbol)));
        self.values.insert(symbol, value);
        if let AstKind::Class(c) = self.semantic.nodes().get_node(value).kind() {
            self.bindings.insert(symbol, source_span(c.span));
        }
    }

    fn remove(&mut self, dest: NodeId, key: String) {
        let slot = (dest, key.clone());
        if self.hidden.remove(&slot) {
            self.changes.push(Change::Visibility(slot, true));
        }
        if let Some(old) = self.fields.get_mut(&dest).and_then(|f| f.remove(&key)) {
            self.changes.push(Change::Field(dest, key, Some(old)));
        }
    }

    fn put(&mut self, dest: NodeId, key: String, value: NodeId) {
        let old = self
            .fields
            .entry(dest)
            .or_default()
            .insert(key.clone(), value);
        self.changes.push(Change::Field(dest, key, old));
    }

    fn restore(&mut self, from: usize) {
        for change in self.changes.drain(from..).rev() {
            match change {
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

    fn local(&self, id: SymbolId) -> NodeId {
        self.values
            .get(&id)
            .copied()
            .unwrap_or_else(|| self.semantic.scoping().symbol_declaration(id))
    }

    fn class_owner(&self, node: NodeId) -> Option<NodeId> {
        for parent in self.semantic.nodes().ancestor_kinds(node) {
            match parent {
                AstKind::Class(_) => return Some(parent.node_id()),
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
    fn copy(&self, source: NodeId) -> BTreeMap<String, NodeId> {
        self.fields
            .get(&source)
            .into_iter()
            .flat_map(|f| f.keys())
            .filter(|k| !self.hidden.contains(&(source, (*k).clone())))
            .map(|k| (k.clone(), self.member(source, k).unwrap_or(MISSING)))
            .collect()
    }

    fn member(&self, owner: NodeId, key: &str) -> Option<NodeId> {
        self.read(owner, key, owner)
    }

    fn read(&self, source: NodeId, key: &str, mut owner: NodeId) -> Option<NodeId> {
        let mut slot = self.raw_member(source, key)?;
        let mut path: Vec<String> = Vec::new();
        let mut seen = BTreeSet::new();
        loop {
            if let Some(&getter) = self.getters.get(&slot) {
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

    fn raw_member(&self, mut owner: NodeId, key: &str) -> Option<NodeId> {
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

    fn select(&self, mut value: NodeId, path: &[String]) -> Option<NodeId> {
        for key in path {
            value = self.member(value, key)?;
        }
        Some(value)
    }

    fn defaulted(&self, value: NodeId, default: &Expression<'s>) -> NodeId {
        let undefined = match self.semantic.nodes().get_node(value).kind() {
            AstKind::Program(_) => true,
            AstKind::UnaryExpression(e) => e.operator == OxcUnaryOperator::Void,
            AstKind::IdentifierReference(i) if i.name == "undefined" => {
                identifier_symbol(self.semantic.scoping(), i).is_none()
            }
            _ => false,
        };
        if undefined {
            self.value(default)
        } else {
            value
        }
    }

    fn array_rest(&mut self, id: NodeId, value: NodeId, start: usize) {
        let slots = self.fields[&value]
            .iter()
            .filter_map(|(key, &v)| {
                let index = literal_members::array_index(key)?.checked_sub(start)?;
                Some((index.to_string(), v))
            })
            .collect();
        self.fields.insert(id, slots);
    }

    fn value(&self, expr: &Expression<'s>) -> NodeId {
        let mut path = Vec::new();
        let value = self.base(expr, &mut path, None);
        path.reverse();
        self.select(value, &path).unwrap_or_else(|| expr.node_id())
    }

    fn base(
        &self,
        expr: &Expression<'s>,
        path: &mut Vec<String>,
        receiver: Option<NodeId>,
    ) -> NodeId {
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
                        literal_members::branch_truth(self.semantic, &c.test, None) =>
                {
                    if test {
                        &c.consequent
                    } else {
                        &c.alternate
                    }
                }
                Expression::LogicalExpression(e)
                    if let Some(right) = logical_right(self.semantic, e) =>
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
                inner => break inner.node_id(),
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
        let id = class.node_id.get();
        if let Some(base) = &class.super_class {
            let base = self.value(base);
            self.parents.insert(id, base);
            if let AstKind::Class(c) = self.semantic.nodes().get_node(base).kind() {
                self.parents
                    .insert(class.body.node_id.get(), c.body.node_id.get());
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
                    class.body.node_id.get()
                };
                let slots = self.methods.entry(owner).or_default();
                let function = m.value.node_id.get();
                match m.kind {
                    MethodDefinitionKind::Get => {
                        self.getters.insert(m.node_id.get(), function);
                        slots.insert(key, m.node_id.get());
                    }
                    MethodDefinitionKind::Set
                        if slots
                            .get(&key)
                            .is_some_and(|v| self.getters.contains_key(v)) => {}
                    _ => {
                        slots.insert(key, function);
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
        let mut pending = vec![(&d.id, self.value(init))];
        while let Some((pattern, value)) = pending.pop() {
            if let BindingPattern::AssignmentPattern(p) = pattern {
                pending.push((&p.left, self.defaulted(value, &p.right)));
                continue;
            }
            if let BindingPattern::BindingIdentifier(id) = pattern {
                self.values.insert(id.symbol_id(), value);
                continue;
            }
            let Some(fields) = self.fields.get(&value) else {
                continue;
            };
            let first = pending.len();
            if let BindingPattern::ArrayPattern(a) = pattern {
                for (i, item) in a.elements.iter().enumerate() {
                    if let Some(next) = item {
                        pending
                            .push((next, fields.get(&i.to_string()).copied().unwrap_or(MISSING)));
                    }
                }
                if let Some(r) = &a.rest {
                    self.array_rest(r.node_id.get(), value, a.elements.len());
                    pending.push((&r.argument, r.node_id.get()));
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
                    self.fields.insert(r.node_id.get(), rest);
                    pending.push((&r.argument, r.node_id.get()));
                }
            }
            // A default can refer to a name initialized earlier in this pattern.
            pending[first..].reverse();
        }
    }

    fn object(&mut self, object: &ObjectExpression<'s>) {
        let mut slots = BTreeMap::new();
        for entry in &object.properties {
            match entry {
                OxcObjectPropertyKind::ObjectProperty(p) => {
                    if let Some(key) = self.key(&p.key) {
                        match p.kind {
                            PropertyKind::Get => {
                                self.getters.insert(p.node_id.get(), self.value(&p.value));
                                slots.insert(key, p.node_id.get());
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
        self.fields.insert(object.node_id.get(), slots);
    }

    fn array(&mut self, array: &ArrayExpression<'s>) {
        let mut slots = BTreeMap::new();
        for (i, element) in array.elements.iter().enumerate() {
            if element.is_spread() {
                break;
            }
            if let Some(v) = element.as_expression() {
                slots.insert(i.to_string(), self.value(v));
            }
        }
        self.fields.insert(array.node_id.get(), slots);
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
            } else if let Some(fields) = self.fields.get(&value) {
                let first = pending.len();
                if let AssignmentTarget::ArrayAssignmentTarget(p) = target {
                    for (i, item) in p.elements.iter().enumerate() {
                        if let Some(t) = item {
                            pending.push((
                                Write::Element(t),
                                fields.get(&i.to_string()).copied().unwrap_or(MISSING),
                            ));
                        }
                    }
                    if let Some(r) = &p.rest {
                        self.array_rest(r.node_id.get(), value, p.elements.len());
                        pending.push((Write::Target(&r.target), r.node_id.get()));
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
                        self.fields.insert(r.node_id.get(), rest);
                        pending.push((Write::Target(&r.target), r.node_id.get()));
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
