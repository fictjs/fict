//! Match parameters and callbacks at synchronous call sites.
mod reductions;

use super::*;
use oxc::ast::ast::VariableDeclarator;
use oxc::syntax::node::NodeId;

pub(super) const ARRAY_CALLBACK_METHODS: &[&str] = &[
    "map",
    "filter",
    "flatMap",
    "forEach",
    "some",
    "every",
    "find",
    "findIndex",
    "findLast",
    "findLastIndex",
    "reduce",
    "reduceRight",
    "toSorted",
];

/// An overwritten iterator or an inherited numeric property can invalidate
/// the visit count even on a new sparse array.
pub(super) fn intact_array_prototypes(aliases: &StaticHookAliases) -> bool {
    ["Array", "Object"].into_iter().all(|name| {
        let prototype =
            StaticAliasPath::unresolved_global(name.into()).with_property("prototype".into());
        aliases.path_is_intact(&prototype)
            && !aliases
                .member_invalidated
                .iter()
                .any(|path| path.starts_with(&prototype))
    })
}

/// Prove that there is no callback invocation, without skipping evaluation
/// of the receiver, the callback expression, or the other arguments.
pub(super) fn skips_iteration<'a>(
    semantic: &Semantic<'a>,
    call: &CallExpression<'a>,
    inputs: Option<&Callbacks<'a>>,
) -> bool {
    let Some(member) = call.callee.get_member_expr() else {
        return false;
    };
    let Some(method) = member.static_property_name() else {
        return false;
    };
    let sort = matches!(method, "sort" | "toSorted");
    if (!sort && !ARRAY_CALLBACK_METHODS.contains(&method))
        || call.arguments.iter().any(Argument::is_spread)
        || !call
            .arguments
            .first()
            .and_then(Argument::as_expression)
            .is_some_and(|cb| literal_members::local_function(semantic, cb).is_some())
    {
        return false;
    }
    let holes = matches!(method, "find" | "findIndex" | "findLast" | "findLastIndex");
    let implicit_seed = matches!(method, "reduce" | "reduceRight") && call.arguments.len() == 1;
    let empty = |array: &Expression<'a>| {
        let mut count = 0;
        let mut pending = vec![(array, holes)];
        let mut seen = BTreeSet::new();
        while let Some((source, holes)) = pending.pop() {
            let Expression::ArrayExpression(a) = literal_members::stored(semantic, source) else {
                return false;
            };
            if !seen.insert(a.node_id.get()) {
                return false;
            }
            if !literal_members::single_use(semantic, source) {
                let Some(visits) = literal_members::isolated_edit_count(semantic, source, holes)
                else {
                    return false;
                };
                count += visits;
                if count > usize::from(sort || implicit_seed) {
                    return false;
                }
                continue;
            }
            for item in &a.elements {
                match item {
                    ArrayExpressionElement::Elision(_) if !holes || sort => continue,
                    ArrayExpressionElement::SpreadElement(spread) => {
                        pending.push((&spread.argument, true));
                        continue;
                    }
                    _ if sort
                        && item
                            .as_expression()
                            .and_then(Expression::get_identifier_reference)
                            .is_some_and(|id| {
                                id.name == "undefined"
                                    && identifier_symbol(semantic.scoping(), id).is_none()
                            }) =>
                    {
                        continue;
                    }
                    _ => {}
                }
                count += 1;
                if count > usize::from(sort || implicit_seed) {
                    return false;
                }
            }
        }
        true
    };
    let receiver = member.object();
    if let Some(inputs) = inputs
        && let Some(Input::Local(symbol)) = input(semantic, receiver)
        && let Some(source) = inputs.0.get(&Input::Local(symbol))
    {
        return semantic.symbol_references(symbol).count() == 1
            && !source.values.is_empty()
            && source
                .values
                .values()
                .all(|actual| actual.is_some_and(empty));
    }
    empty(receiver)
}

// Only node IDs are shared. The index belongs to one semantic program,
// while parameter bindings remain local to each independent traversal.
pub(super) type MemberWrites =
    std::sync::Arc<std::sync::OnceLock<BTreeMap<(NodeId, String), Vec<NodeId>>>>;

/// Treat a parameter as a callback only where it is actually invoked.
/// Values and uses can arrive in either order when two callers share a
/// forwarding function. Match each edge once, including in recursive calls.
#[derive(Default)]
pub(super) struct Callbacks<'a>(BTreeMap<Input, Parameter<'a>>, MemberWrites);

// Arrow functions inherit the closest non-arrow function's receiver.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Input {
    Local(SymbolId),
    Element(SymbolId, usize),
    This(NodeId),
}

fn input(semantic: &Semantic<'_>, expr: &Expression<'_>) -> Option<Input> {
    match expr.get_inner_expression() {
        Expression::Identifier(id) => identifier_symbol(semantic.scoping(), id).map(Input::Local),
        Expression::ThisExpression(e) => semantic
            .nodes()
            .ancestors(e.node_id.get())
            .find(|node| matches!(node.kind(), AstKind::Function(_)))
            .map(|node| Input::This(node.id())),
        _ => None,
    }
}

#[derive(Default)]
struct Parameter<'a> {
    values: BTreeMap<Option<NodeId>, Option<&'a Expression<'a>>>,
    forwards: BTreeMap<(NodeId, Selection), (Pattern<'a>, Actual<'a>)>,
    uses: BTreeSet<Use>,
    spread_calls: BTreeSet<NodeId>,
    rest: bool,
}

#[derive(PartialEq, Eq, PartialOrd, Ord)]
struct Use {
    path: Vec<String>,
    action: Action,
}

/// The same implementation can be reached at one call through differently
/// bound functions. Keep those argument lists separate throughout resolution.
#[derive(Clone, Default, PartialEq, Eq, PartialOrd, Ord)]
pub(super) struct Site {
    reflect: bool,
    node: Option<NodeId>,
    bindings: Vec<NodeId>,
    callback: Option<(NodeId, usize)>,
    spread: Option<(Input, NodeId)>,
    width: Option<(NodeId, usize)>,
}

impl Site {
    pub(super) fn reflect(call: &CallExpression<'_>) -> Self {
        Self {
            reflect: true,
            ..Self::new(call.node_id())
        }
    }

    pub(super) fn callback(call: &CallExpression<'_>, index: usize) -> Self {
        Self {
            callback: Some((call.node_id(), index)),
            ..Self::default()
        }
    }

    pub(super) fn new(node: NodeId) -> Self {
        Self {
            node: Some(node),
            ..Self::default()
        }
    }
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
enum Action {
    Invoke(Site),
    Bind,
    Get(NodeId),
    Copy,
}

impl Use {
    fn select<'r, 'a: 'r>(
        &self,
        semantic: &Semantic<'a>,
        source: &'r Expression<'a>,
    ) -> Vec<&'r Expression<'a>> {
        let (mut targets, replaced) = self.updated(semantic, source);
        if !replaced {
            targets.extend(self.literal(semantic, source));
        }
        targets
    }

    // An intermediate member can be replaced even when no one writes the
    // final method or getter. Resolve the receiver at its own read site, so
    // a stored alias is not affected by later replacements of its parent.
    fn updated<'a>(
        &self,
        semantic: &Semantic<'a>,
        mut source: &Expression<'a>,
    ) -> (Vec<&'a Expression<'a>>, bool) {
        let mut targets = Vec::new();
        let mut seen = BTreeSet::new();
        let mut usage = Use {
            path: self.path.clone(),
            action: self.action.clone(),
        };
        while seen.insert(source.node_id())
            && let Some((parent, key)) =
                literal_members::invoked_slot(semantic, literal_members::stored(semantic, source))
        {
            let (receivers, replaced) = literal_members::replacements(semantic, parent, &key);
            let mut complete = !receivers.is_empty();
            for receiver in receivers {
                let selected = usage.literal(semantic, receiver);
                complete &= !selected.is_empty();
                targets.extend(selected);
            }
            if replaced {
                // A missing getter is a data read. A missing method cannot
                // establish purity, so keep the unresolved call as well.
                return (
                    targets,
                    complete || matches!(self.action, Action::Get(_) | Action::Copy),
                );
            }
            usage.path.push(key);
            source = parent;
        }
        (targets, false)
    }

    fn literal<'r, 'a: 'r>(
        &self,
        semantic: &Semantic<'a>,
        source: &'r Expression<'a>,
    ) -> Vec<&'r Expression<'a>> {
        let slot = if self.path.is_empty() {
            Some(source)
        } else {
            if matches!(self.action, Action::Invoke(_) | Action::Bind)
                && let Some(getter) = literal_members::lookup(
                    semantic,
                    source,
                    self.path.clone(),
                    PropertyKind::Get,
                    false,
                )
            {
                return literal_members::results(semantic, getter);
            }
            let kind = if matches!(self.action, Action::Get(_)) {
                PropertyKind::Get
            } else {
                PropertyKind::Init
            };
            literal_members::lookup(semantic, source, self.path.clone(), kind, false)
        };
        if self.action == Action::Copy {
            return slot
                .map(|obj| literal_members::copied_getters(semantic, obj))
                .unwrap_or_default();
        }
        slot.into_iter().collect()
    }
}

impl<'a> Callbacks<'a> {
    pub(super) fn with_writes(writes: &MemberWrites) -> Self {
        Self(BTreeMap::new(), writes.clone())
    }

    // A shallow copy stores the same object. A replacement stores a new
    // one. Compare literal identities at the two accesses, not path text.
    fn nested_writes(
        &self,
        semantic: &Semantic<'a>,
        source: &Expression<'a>,
        key: &str,
    ) -> Option<literal_members::Replacements<'a>> {
        literal_members::invoked_slot(semantic, literal_members::stored(semantic, source))?;
        let target = literal_members::receiver_id(semantic, source)?;
        let nodes = semantic.nodes();
        let assignments = self.1.get_or_init(|| {
            let mut index = BTreeMap::new();
            for node in nodes.iter() {
                if let AstKind::AssignmentExpression(a) = node.kind()
                    && a.operator == oxc::syntax::operator::AssignmentOperator::Assign
                    && let Some(m) = assignment_target_member(&a.left)
                    && let Some(name) = literal_members::member_key(semantic, m)
                    && let Some(id) = literal_members::receiver_id(semantic, m.object())
                {
                    index
                        .entry((id, name))
                        .or_insert_with(Vec::new)
                        .push(node.id());
                }
            }
            index
        });
        let home = owner(semantic, source.node_id());
        let (mut values, mut replaced) = literal_members::Replacements::default();
        for &id in assignments.get(&(target, key.to_owned()))? {
            let AstKind::AssignmentExpression(a) = nodes.get_node(id).kind() else {
                continue;
            };
            if a.span.end > source.span().start || owner(semantic, a.node_id.get()) != home {
                continue;
            }
            if literal_members::unconditional(semantic, id) {
                values.clear();
                replaced = true;
            }
            values.push(&a.right);
        }
        (!values.is_empty()).then_some((values, replaced))
    }

    fn is_input(&self, semantic: &Semantic<'a>, key: Input) -> bool {
        self.0.contains_key(&key)
            || match key {
                Input::This(_) | Input::Element(..) => true,
                Input::Local(symbol) => matches!(
                    semantic.symbol_declaration(symbol).kind(),
                    AstKind::FormalParameter(_)
                ),
            }
    }

    /// A call can arrive before its factory has supplied the receiver. Remember
    /// the selected path so a later argument only activates the requested slot.
    fn project(
        &mut self,
        semantic: &Semantic<'a>,
        source: &Expression<'a>,
        mut usage: Use,
    ) -> (Vec<&'a Expression<'a>>, bool) {
        let direct = input(semantic, source).filter(|key| self.0.contains_key(key));
        let root = direct.or_else(|| {
            let e = literal_members::base(semantic, source, &mut usage.path, &mut BTreeMap::new())?;
            let key = input(semantic, e)?;
            self.is_input(semantic, key).then_some(key)
        });
        if let Some(mut symbol) = root {
            if let Input::Local(id) = symbol
                && let Some(key) = usage.path.last()
                && let Ok(i) = key.parse::<usize>()
                && i.to_string() == *key
                && self.0.contains_key(&Input::Element(id, i))
            {
                symbol = Input::Element(id, i);
                usage.path.pop();
            }
            let binding = self.0.entry(symbol).or_default();
            let mut selected = Vec::new();
            let mut complete = !binding.values.is_empty();
            for value in binding.values.values().flatten() {
                if matches!(usage.action, Action::Invoke(_) | Action::Bind)
                    && let [key] = usage.path.as_slice()
                {
                    let (writes, replaced) = literal_members::replacements(semantic, value, key);
                    selected.extend(writes);
                    if replaced {
                        complete = false;
                        continue;
                    }
                }
                selected.extend(usage.select(semantic, value));
                // A possible body is not sufficient proof of purity for a
                // named object whose other uses could have changed the slot.
                complete &= usage.path.is_empty() || literal_members::single_use(semantic, value);
            }
            complete &= selected.len() == binding.values.len();
            if usage.action != Action::Bind {
                binding.uses.insert(usage);
            }
            return (selected, complete);
        }
        (Vec::new(), false)
    }

    pub(super) fn getters<'r>(
        &mut self,
        semantic: &Semantic<'a>,
        member: &'r MemberExpression<'a>,
    ) -> Vec<&'r Expression<'a>>
    where
        'a: 'r,
    {
        let Some(key) = literal_members::member_key(semantic, member) else {
            return Vec::new();
        };
        self.read(
            semantic,
            member.object(),
            vec![key],
            Action::Get(member.node_id()),
        )
    }

    pub(super) fn reflected_getters<'r>(
        &mut self,
        semantic: &Semantic<'a>,
        call: &'r CallExpression<'a>,
    ) -> Vec<&'r Expression<'a>>
    where
        'a: 'r,
    {
        let Some((source, key)) = literal_members::reflected(semantic, call) else {
            return Vec::new();
        };
        self.read(semantic, source, vec![key], Action::Get(call.node_id()))
    }

    pub(super) fn copied_getters<'r>(
        &mut self,
        semantic: &Semantic<'a>,
        source: &'r Expression<'a>,
    ) -> Vec<&'r Expression<'a>>
    where
        'a: 'r,
    {
        self.read(semantic, source, Vec::new(), Action::Copy)
    }

    // Read a literal immediately and retain the same operation for receivers
    // supplied through this parameter, including later forwarded arguments.
    fn read<'r>(
        &mut self,
        semantic: &Semantic<'a>,
        source: &'r Expression<'a>,
        path: Vec<String>,
        action: Action,
    ) -> Vec<&'r Expression<'a>>
    where
        'a: 'r,
    {
        let usage = Use { path, action };
        let mut getters = usage.select(semantic, source);
        getters.extend(self.project(semantic, source, usage).0);
        getters
    }

    /// Selecting a callback doesn't execute it. Resolve the possible functions
    /// only when a use invokes the selected value.
    pub(super) fn targets<'r>(
        &mut self,
        semantic: &Semantic<'a>,
        callee: &'r Expression<'a>,
        site: Site,
    ) -> Vec<(&'r Expression<'a>, Site)>
    where
        'a: 'r,
    {
        let mut targets = self.resolve(semantic, callee, Action::Invoke(site));
        let mut shorter = Vec::new();
        for i in 0..targets.len() {
            let (function, site) = &targets[i];
            if site.spread.is_some() || site.width.is_some() {
                continue;
            }
            let mut sources = Vec::new();
            let mut reduction = false;
            if let Some((node, index)) = site.callback
                && let AstKind::CallExpression(c) = semantic.nodes().get_node(node).kind()
                && let Some(m) = c.callee.get_member_expr()
            {
                let data = if index == 1 && m.static_property_name() == Some("from") {
                    c.arguments.first().and_then(Argument::as_expression)
                } else {
                    Some(m.object())
                };
                reduction = matches!(m.static_property_name(), Some("reduce" | "reduceRight"));
                if reduction {
                    // Revisit a reducer when another caller supplies a different
                    // array or seed, even if the callback itself is unchanged.
                    sources.extend(c.arguments.get(1).and_then(Argument::as_expression));
                }
                sources.extend(data.filter(|e| {
                    reduction || {
                        matches!(
                            literal_members::stored(semantic, e),
                            Expression::ArrayExpression(_)
                        )
                    }
                }));
            }
            for id in site.node.iter().chain(&site.bindings) {
                if let AstKind::CallExpression(call) = semantic.nodes().get_node(*id).kind() {
                    if site.reflect && site.node == Some(*id) {
                        sources.extend(call.arguments.get(2).and_then(Argument::as_expression));
                    } else if call
                        .callee
                        .get_member_expr()
                        .and_then(|m| m.static_property_name())
                        == Some("apply")
                    {
                        sources.extend(call.arguments.get(1).and_then(Argument::as_expression));
                    }
                    sources.extend(call.arguments.iter().filter_map(|a| match a {
                        Argument::SpreadElement(s) => Some(&s.argument),
                        _ => None,
                    }));
                }
            }
            // Conditional edits can expose a default or move a trailing
            // argument. Revisit every distinct width, including forwarded arrays.
            let mut widths = |source: &Expression<'a>, spread| {
                if site.callback.is_none()
                    && let Some(array) = literal_members::array_writes(semantic, source)
                {
                    for width in array.widths {
                        let mut other = site.clone();
                        other.width = Some((source.node_id(), width));
                        other.spread = spread;
                        shorter.push((*function, other));
                    }
                }
            };
            for source in &sources {
                widths(source, None);
            }
            // The position of arguments following a spread, including the
            // receiver of call/bind, depends on this particular caller.
            let mut seen = BTreeSet::new();
            let mut choices = Vec::new();
            while let Some(source) = sources.pop() {
                let source = literal_members::stored(semantic, source);
                if !seen.insert(source.node_id()) {
                    continue;
                }
                if let Expression::ArrayExpression(array) = source {
                    sources.extend(array.elements.iter().filter_map(|e| match e {
                        ArrayExpressionElement::SpreadElement(s) => Some(&s.argument),
                        _ => None,
                    }));
                } else if let Some(key) = input(semantic, source)
                    && self.is_input(semantic, key)
                {
                    let binding = self.0.entry(key).or_default();
                    binding
                        .spread_calls
                        .extend(site.node.or_else(|| site.callback.map(|v| v.0)));
                    choices.extend(binding.values.values().flatten().filter_map(|expr| {
                        widths(expr, Some((key, expr.node_id())));
                        (reduction
                            || matches!(
                                literal_members::stored(semantic, expr),
                                Expression::ArrayExpression(_)
                            ))
                        .then_some((key, expr.node_id()))
                    }));
                }
            }
            if let Some(first) = choices.pop() {
                let (function, site) = (*function, site.clone());
                targets[i].1.spread = Some(first);
                targets.extend(choices.into_iter().map(|value| {
                    (
                        function,
                        Site {
                            spread: Some(value),
                            ..site.clone()
                        },
                    )
                }));
            }
        }
        targets.extend(shorter);
        targets
    }

    /// Determine whether bind has a known function receiver. This query
    /// must not register a call when a later argument reaches the same site.
    pub(super) fn can_bind(&mut self, semantic: &Semantic<'a>, receiver: &Expression<'a>) -> bool {
        let choices = self.resolve(semantic, receiver, Action::Bind);
        !choices.is_empty()
            && choices
                .iter()
                .all(|(value, _)| literal_members::callable(semantic, value).is_some())
    }

    fn resolve<'r>(
        &mut self,
        semantic: &Semantic<'a>,
        callee: &'r Expression<'a>,
        action: Action,
    ) -> Vec<(&'r Expression<'a>, Site)>
    where
        'a: 'r,
    {
        let mut values = Vec::new();
        let mut seen = BTreeSet::new();
        let mut groups = vec![(callee, action)];
        while let Some((callee, action)) = groups.pop() {
            let mut pending = vec![callee];
            'targets: while let Some(expression) = pending.pop() {
                let value = literal_members::stored(semantic, expression);
                if !seen.insert((value.node_id(), action.clone())) {
                    continue;
                }
                if matches!(value, Expression::Identifier(_)) {
                    let (selected, complete) = self.project(
                        semantic,
                        value,
                        Use {
                            path: Vec::new(),
                            action: action.clone(),
                        },
                    );
                    pending.extend(selected);
                    if complete {
                        continue;
                    }
                }
                if let Some((source, key)) = literal_members::invoked_slot(semantic, value) {
                    use literal_members::Slot;
                    let mut sources = vec![Slot::Receiver(source)];
                    let mut copies = BTreeSet::new();
                    let mut isolated = true;
                    while let Some(slot) = sources.pop() {
                        let source = match slot {
                            Slot::Receiver(source) => source,
                            Slot::Field(prop) => {
                                if prop.kind == PropertyKind::Get {
                                    pending.extend(literal_members::results(semantic, &prop.value));
                                } else {
                                    pending.push(&prop.value);
                                }
                                continue 'targets;
                            }
                        };
                        if !copies.insert(source.node_id()) {
                            continue;
                        }
                        // Use the position at which this source was copied. Later
                        // writes to it cannot change the value stored in a copy.
                        let (writes, replaced) = self
                            .nested_writes(semantic, source, &key)
                            .unwrap_or_else(|| {
                                literal_members::replacements(semantic, source, &key)
                            });
                        pending.extend(writes);
                        if replaced {
                            continue 'targets;
                        }
                        if literal_members::copy_sources(semantic, source, &key, &mut sources) {
                            isolated &= literal_members::single_use(semantic, source);
                            continue;
                        }
                        let usage = Use {
                            path: vec![key.clone()],
                            action: action.clone(),
                        };
                        let (updated, replaced) = usage.updated(semantic, source);
                        pending.extend(updated);
                        if replaced {
                            continue 'targets;
                        }
                        let (selected, complete) = self.project(semantic, source, usage);
                        pending.extend(selected);
                        if complete {
                            continue 'targets;
                        }
                        let slot = |kind| {
                            literal_members::lookup(
                                semantic,
                                source,
                                vec![key.clone()],
                                kind,
                                false,
                            )
                        };
                        if let Some(getter) = slot(PropertyKind::Get) {
                            pending.extend(literal_members::results(semantic, getter));
                            continue 'targets;
                        }
                        if let Some(field) = slot(PropertyKind::Init) {
                            pending.push(field);
                            let bound = action == Action::Bind
                                || matches!(
                                    semantic.nodes().parent_kind(value.node_id()),
                                    AstKind::StaticMemberExpression(b) if b.property.name == "bind"
                                );
                            if isolated
                                && (literal_members::single_use(semantic, source)
                                    || (bound
                                        && !literal_members::may_have_changed(
                                            semantic, source, &key,
                                        )))
                            {
                                continue 'targets;
                            }
                            break;
                        }
                    }
                } else if matches!(value, Expression::Identifier(_)) {
                    // Destructured bindings may project through multiple levels.
                    pending.extend(literal_members::lookup(
                        semantic,
                        value,
                        Vec::new(),
                        PropertyKind::Init,
                        false,
                    ));
                }
                match value {
                    Expression::CallExpression(call)
                        if let Some(member) = call.callee.get_member_expr()
                            && member.static_property_name() == Some("bind")
                            && literal_members::access(semantic, member, PropertyKind::Init)
                                .is_none() =>
                    {
                        if let Action::Invoke(site) = &action {
                            let id = call.node_id.get();
                            if !site.bindings.contains(&id) {
                                let mut bound = site.clone();
                                bound.bindings.push(id);
                                groups.push((member.object(), Action::Invoke(bound)));
                            }
                        } else {
                            pending.push(member.object());
                        }
                    }
                    Expression::CallExpression(call)
                        if let Some(result) = literal_members::returned(semantic, &call.callee) =>
                    {
                        pending.push(result);
                    }
                    Expression::SequenceExpression(e) => pending.extend(e.expressions.last()),
                    Expression::ConditionalExpression(e) => {
                        pending.extend([&e.alternate, &e.consequent])
                    }
                    Expression::LogicalExpression(e)
                        if literal_members::callable(semantic, &e.left).is_some() =>
                    {
                        pending.push(if e.operator == OxcLogicalOperator::And {
                            &e.right
                        } else {
                            &e.left
                        })
                    }
                    Expression::LogicalExpression(e) => pending.extend([&e.right, &e.left]),
                    _ => {
                        let site = match &action {
                            Action::Invoke(site) => site.clone(),
                            _ => Site::default(),
                        };
                        values.push((value, site));
                    }
                }
            }
        }
        values
    }
}

type Supplied<'a> = (Actual<'a>, Selection);
type Arguments<'a> = (Actual<'a>, Vec<Supplied<'a>>);

#[derive(Clone, Copy, Default)]
struct Spread<'a> {
    source: Option<(Input, &'a Expression<'a>)>,
    width: Option<(NodeId, usize)>,
}

fn actual_source<'a>(
    semantic: &Semantic<'a>,
    source: &'a Expression<'a>,
    spread: Spread<'a>,
) -> &'a Expression<'a> {
    if let Some((key, value)) = spread.source
        && input(semantic, literal_members::stored(semantic, source)) == Some(key)
    {
        value
    } else {
        source
    }
}

/// A spread iterates holes as undefined. Unlike a spread, a sparse array
/// passed to map skips its own holes. Expand only the positions a function
/// can observe, and do not recursively expand a cyclic alias.
pub(super) fn array_values<'a>(
    semantic: &Semantic<'a>,
    source: &'a Expression<'a>,
    holes: bool,
    limit: usize,
) -> Option<Vec<Actual<'a>>> {
    expanded_array(semantic, source, holes, limit, Spread::default())
}

fn expanded_array<'a>(
    semantic: &Semantic<'a>,
    source: &'a Expression<'a>,
    holes: bool,
    limit: usize,
    forwarded: Spread<'a>,
) -> Option<Vec<Actual<'a>>> {
    let Expression::ArrayExpression(root) = literal_members::stored(semantic, source) else {
        return None;
    };
    let mut out = Vec::new();
    let mut seen = BTreeMap::from([(root.node_id.get(), None)]);
    let mut pending = vec![(root, root.elements.iter(), holes, 0)];
    while let Some((current, iter, include_holes, start)) = pending.last_mut() {
        if out.len() >= limit {
            break;
        }
        match iter.next() {
            None => {
                seen.insert(current.node_id.get(), Some(*start..out.len()));
                pending.pop();
            }
            Some(ArrayExpressionElement::Elision(_)) if !*include_holes => {}
            Some(ArrayExpressionElement::SpreadElement(spread)) => {
                let Expression::ArrayExpression(array) = literal_members::stored(
                    semantic,
                    actual_source(semantic, &spread.argument, forwarded),
                ) else {
                    out.push(None);
                    continue;
                };
                match seen.get(&array.node_id.get()) {
                    Some(Some(range)) => {
                        // Rest slots and reductions observe both position and
                        // multiplicity. Keep ordinary repetitions exact. Only
                        // summarize repetitions beyond the existing array
                        // provenance limit, retaining both endpoints.
                        if limit == usize::MAX
                            && out.len() >= MAX_PRECISE_ARRAY_PROVENANCE_SLOTS
                            && range.len() > 2
                        {
                            out.push(out[range.start]);
                            out.push(out[range.end - 1]);
                        } else {
                            out.extend_from_within(
                                range.start..range.start + range.len().min(limit - out.len()),
                            );
                        }
                    }
                    Some(None) => out.push(None),
                    None => {
                        seen.insert(array.node_id.get(), None);
                        pending.push((array, array.elements.iter(), true, out.len()));
                    }
                }
            }
            Some(element) => out.push(element.as_expression()),
        }
    }
    Some(out)
}

fn spread<'a>(
    callbacks: &Callbacks<'a>,
    semantic: &Semantic<'a>,
    source: &'a Expression<'a>,
    limit: Option<usize>,
    forwarded: Spread<'a>,
    out: &mut Vec<Supplied<'a>>,
) {
    let source = actual_source(semantic, source, forwarded);
    let remaining = limit.map(|n| n.saturating_sub(out.len()));
    if let Some(array) = literal_members::array_writes(semantic, source) {
        let limit =
            remaining.unwrap_or_else(|| MAX_PRECISE_ARRAY_PROVENANCE_SLOTS.max(array.slots.len()));
        let len = match forwarded.width {
            Some((id, width)) if id == source.node_id() => width,
            _ => array.len,
        };
        out.extend(
            (0..len.min(limit)).map(|i| match array.slots.get(&i).map(Vec::as_slice) {
                None => (None, Selection::Direct),
                Some([value]) => (*value, Selection::Direct),
                _ => (Some(source), Selection::Slot(i)),
            }),
        );
    } else if let Some(values) = expanded_array(
        semantic,
        source,
        true,
        remaining.unwrap_or(usize::MAX),
        forwarded,
    ) {
        out.extend(values.into_iter().map(|value| (value, Selection::Direct)));
    } else {
        // A forwarded array can arrive after this call is visited.
        let width = input(semantic, literal_members::stored(semantic, source)).and_then(|key| {
            let binding = callbacks.0.get(&key)?;
            if let Input::Local(id) = key
                && binding.rest
            {
                return Some(
                    callbacks
                        .0
                        .range(Input::Element(id, 0)..=Input::Element(id, usize::MAX))
                        .count(),
                );
            }
            binding
                .values
                .values()
                .flatten()
                .filter_map(|e| {
                    literal_members::array_writes(semantic, e)
                        .map(|a| {
                            a.len
                                .min(MAX_PRECISE_ARRAY_PROVENANCE_SLOTS.max(a.slots.len()))
                        })
                        .or_else(|| array_values(semantic, e, true, usize::MAX).map(|v| v.len()))
                })
                .max()
        });
        let length =
            width.map_or_else(|| remaining.unwrap_or(1), |w| w.min(remaining.unwrap_or(w)));
        out.extend((0..length).map(|i| (Some(source), Selection::Slot(i))));
    }
}

fn supplied<'a>(
    callbacks: &Callbacks<'a>,
    semantic: &Semantic<'a>,
    list: &'a [Argument<'a>],
    limit: Option<usize>,
    forwarded: Spread<'a>,
) -> Vec<Supplied<'a>> {
    let mut out = Vec::new();
    for argument in list {
        if limit.is_some_and(|n| out.len() >= n) {
            break;
        }
        if let Argument::SpreadElement(s) = argument {
            spread(callbacks, semantic, &s.argument, limit, forwarded, &mut out);
        } else {
            out.push((argument.as_expression(), Selection::Direct));
        }
    }
    out
}

fn arguments<'a>(
    callbacks: &Callbacks<'a>,
    semantic: &Semantic<'a>,
    site: Site,
    forwarded: Spread<'a>,
    width: Option<usize>,
) -> Option<Arguments<'a>> {
    let nodes = semantic.nodes();
    let mut receiver = site.callback.and_then(|(node, index)| {
        let AstKind::CallExpression(call) = nodes.get_node(node).kind() else {
            return None;
        };
        let method = call.callee.get_member_expr()?.static_property_name()?;
        // Neither a reduction seed nor a comparator input is a receiver.
        match method {
            "from" if index == 1 => (),
            "reduce" | "reduceRight" | "toSorted" => return None,
            name if ARRAY_CALLBACK_METHODS.contains(&name) => (),
            _ => return None,
        }
        call.arguments.get(index + 1)?.as_expression()
    });
    let mut args = Vec::new();
    if let Some(node) = site.node {
        let call = match nodes.get_node(node).kind() {
            AstKind::StaticMemberExpression(m) => return Some((Some(&m.object), Vec::new())),
            AstKind::ComputedMemberExpression(m) => return Some((Some(&m.object), Vec::new())),
            AstKind::CallExpression(call) => call,
            _ => return None,
        };
        if let Some((source, _)) = literal_members::reflected(semantic, call) {
            let receiver = call
                .arguments
                .get(2)
                .and_then(Argument::as_expression)
                .unwrap_or(source);
            return Some((Some(receiver), Vec::new()));
        }
        receiver = call.callee.get_member_expr().map(MemberExpression::object);
        if site.reflect {
            receiver = call.arguments.get(1).and_then(Argument::as_expression);
            let source = call.arguments.get(2)?.as_expression()?;
            spread(callbacks, semantic, source, width, forwarded, &mut args);
        } else if let Some(member) = call.callee.get_member_expr()
            && let Some(method @ ("call" | "apply")) = member.static_property_name()
            && literal_members::access(semantic, member, PropertyKind::Init).is_none()
        {
            let apply = method == "apply";
            let mut values = supplied(
                callbacks,
                semantic,
                &call.arguments,
                if apply { Some(2) } else { width.map(|n| n + 1) },
                forwarded,
            )
            .into_iter();
            receiver = values.next().and_then(|v| v.0);
            if apply {
                if let Some((Some(source), Selection::Direct)) = values.next() {
                    spread(callbacks, semantic, source, width, forwarded, &mut args);
                }
            } else {
                args.extend(values);
            }
        } else {
            args = supplied(callbacks, semantic, &call.arguments, width, forwarded);
        }
    }
    // Resolution encounters the outermost bind first. Put inner bindings
    // first and let only the innermost bind determine the receiver.
    if !site.bindings.is_empty() {
        let mut bound_args = Vec::new();
        for (index, id) in site.bindings.into_iter().rev().enumerate() {
            let AstKind::CallExpression(bound) = nodes.get_node(id).kind() else {
                return None;
            };
            let mut values = supplied(
                callbacks,
                semantic,
                &bound.arguments,
                width.map(|n| n - bound_args.len() + 1),
                forwarded,
            )
            .into_iter();
            let this_arg = values.next().and_then(|v| v.0);
            if index == 0 {
                receiver = this_arg;
            }
            bound_args.extend(values);
        }
        bound_args.extend(args);
        args = bound_args;
    }
    Some((receiver, args))
}

// Only an intact Reflect.apply has a target, receiver and argument-list
// triple. A shadowed property still uses ordinary method resolution.
pub(super) fn reflect_target<'r, 'a>(
    scoping: &Scoping,
    aliases: &StaticHookAliases,
    call: &'r CallExpression<'a>,
) -> Option<&'r Expression<'a>> {
    if call.arguments.len() < 3
        || !resolves_to_intact_global_method(scoping, aliases, &call.callee, "Reflect", "apply")
    {
        return None;
    }
    call.arguments.get(2)?.as_expression()?;
    call.arguments.first()?.as_expression()
}

// Use the same projected positions for snapshot checks as for invocation
// dependencies. Binding a function retains the values; only a call consumes them.
pub(super) fn expanded_inputs<'a>(
    semantic: &Semantic<'a>,
    aliases: &StaticHookAliases,
    call: &'a CallExpression<'a>,
    mut visit: impl FnMut(&'a Expression<'a>, Vec<Vec<&'a Expression<'a>>>),
) {
    let member = call.callee.get_member_expr();
    let method = member.and_then(|m| m.static_property_name());
    let bound = matches!(literal_members::stored(semantic,&call.callee), Expression::CallExpression(c)
        if c.callee.get_member_expr().and_then(|m|m.static_property_name())==Some("bind"));
    if method == Some("bind")
        || (!bound
            && !matches!(method, Some("apply" | "call"))
            && !call.arguments.iter().any(|a| {
                a.is_spread()
                    || a.as_expression().is_some_and(|e| {
                        matches!(
                            literal_members::stored(semantic, e),
                            Expression::ArrayExpression(_) | Expression::ObjectExpression(_)
                        )
                    })
            }))
    {
        return;
    }
    let reflect = reflect_target(semantic.scoping(), aliases, call);
    let target = if let Some(f) = reflect {
        f
    } else if let Some(m) = member
        && matches!(method, Some("call" | "apply"))
        && literal_members::access(semantic, m, PropertyKind::Init).is_none()
    {
        m.object()
    } else {
        &call.callee
    };
    let mut callbacks = Callbacks::with_writes(&aliases.member_writes);
    let site = if reflect.is_some() {
        Site::reflect(call)
    } else {
        Site::new(call.node_id.get())
    };
    for (callee, site) in callbacks.targets(semantic, target, site) {
        let forwarded = Spread {
            width: site.width,
            source: None,
        };
        let values = arguments(&callbacks, semantic, site, forwarded, None)
            .unwrap_or_default()
            .1;
        let projected = values
            .into_iter()
            .map(|(arg, selection)| {
                if selection == Selection::Direct {
                    arg.into_iter().collect()
                } else {
                    elements(&callbacks, semantic, arg, selection, forwarded)
                        .into_iter()
                        .flatten()
                        .collect()
                }
            })
            .collect();
        visit(callee, projected);
    }
}

type Call<'a> = (&'a Expression<'a>, Site);
#[derive(Clone, Copy)]
enum Pattern<'a> {
    This(NodeId),
    Local(&'a BindingPattern<'a>, Actual<'a>),
    Selected(&'a FormalParameter<'a>, Selection, Spread<'a>),
    Rest(&'a BindingPattern<'a>, usize),
}

impl Pattern<'_> {
    fn id(self) -> (NodeId, Selection) {
        match self {
            Self::This(id) => (id, Selection::Direct),
            Self::Rest(pattern, index) => (pattern.node_id(), Selection::Slot(index)),
            Self::Local(pattern, _) => (pattern.node_id(), Selection::Direct),
            Self::Selected(param, selection, _) => (param.pattern.node_id(), selection),
        }
    }
}
type Actual<'a> = Option<&'a Expression<'a>>;

/// No expression node exists for a freshly collected rest array. Keep its
/// indexed inputs separate, including holes and offsets of nested patterns.
fn rest_slot<'a>(
    mut pattern: &'a BindingPattern<'a>,
    mut index: usize,
    value: Actual<'a>,
    work: &mut Vec<(&'a BindingPattern<'a>, Actual<'a>)>,
    values: &mut Vec<(Input, Actual<'a>)>,
) {
    loop {
        match pattern {
            BindingPattern::BindingIdentifier(id) => {
                values.push((Input::Element(id.symbol_id(), index), value));
            }
            BindingPattern::ArrayPattern(p) => {
                if let Some(rest) = &p.rest
                    && index >= p.elements.len()
                {
                    index -= p.elements.len();
                    pattern = &rest.argument;
                    continue;
                }
                if let Some(Some(item)) = p.elements.get(index) {
                    work.push((item, value));
                }
            }
            BindingPattern::ObjectPattern(p) => {
                for entry in &p.properties {
                    if entry
                        .key
                        .static_name()
                        .is_some_and(|k| k == index.to_string())
                    {
                        work.push((&entry.value, value));
                    }
                }
            }
            _ => {}
        }
        break;
    }
}

/// Evaluate property reads at projection time. Even an empty nested pattern
/// reads its parent slot. Data properties only supply a value for later use.
fn inputs<'a, V: Visit<'a>>(
    visitor: &mut V,
    callbacks: fn(&mut V) -> &mut Callbacks<'a>,
    semantic: &Semantic<'a>,
    pattern: &'a BindingPattern<'a>,
    arg: Actual<'a>,
    offset: Option<usize>,
    calls: &mut Vec<Call<'a>>,
) -> Vec<(Input, Actual<'a>)> {
    let mut values = Vec::new();
    let mut work = Vec::new();
    if let Some(i) = offset {
        rest_slot(pattern, i, arg, &mut work, &mut values);
    } else {
        work.push((pattern, arg));
    }
    while let Some((pattern, arg)) = work.pop() {
        let mut rest = BTreeMap::new();
        if matches!(
            pattern,
            BindingPattern::ArrayPattern(_) | BindingPattern::ObjectPattern(_)
        ) && let Some(Input::Local(id)) =
            arg.and_then(|e| input(semantic, literal_members::stored(semantic, e)))
        {
            for (&slot, values) in callbacks(visitor)
                .0
                .range(Input::Element(id, 0)..=Input::Element(id, usize::MAX))
            {
                if let Input::Element(_, i) = slot {
                    rest.insert(i, values.values.values().copied().collect::<Vec<_>>());
                }
            }
        }
        let mut field = |pattern: &'a BindingPattern<'a>, key: Option<String>| {
            let mut selected = None;
            if let (Some(source), Some(key)) = (arg, key) {
                if let Ok(i) = key.parse::<usize>()
                    && i.to_string() == key
                    && let Some(entries) = rest.get(&i)
                {
                    work.extend(entries.iter().map(|&v| (pattern, v)));
                    return;
                }
                let lookup = |kind, stable| {
                    literal_members::lookup(semantic, source, vec![key.clone()], kind, stable)
                };
                if let Some(getter) = lookup(PropertyKind::Get, false) {
                    values.push((Input::This(getter.node_id()), Some(source)));
                    calls.push((getter, Site::default()));
                }
                let (writes, replaced) = literal_members::replacements(semantic, source, &key);
                work.extend(writes.iter().map(|&value| (pattern, Some(value))));
                if replaced {
                    if writes.is_empty() {
                        work.push((pattern, None));
                    }
                    return;
                }
                selected = lookup(PropertyKind::Init, false);
                // A mutable slot may supply a function, but cannot exclude the
                // default. A literal consumed through a single-use alias can.
                if selected.is_some()
                    && matches!(pattern, BindingPattern::AssignmentPattern(_))
                    && lookup(PropertyKind::Init, true).is_none()
                    && literal_members::may_have_changed(semantic, source, &key)
                {
                    work.push((pattern, None));
                }
            }
            work.push((pattern, selected));
        };
        match pattern {
            BindingPattern::BindingIdentifier(id) => {
                values.push((Input::Local(id.symbol_id()), arg))
            }
            BindingPattern::AssignmentPattern(p) => {
                if !arg.is_some_and(|e| definitely_defined(semantic, e, None)) {
                    visitor.visit_expression(&p.right);
                    work.push((&p.left, Some(&p.right)));
                }
                if arg.is_some() {
                    work.push((&p.left, arg));
                }
            }
            BindingPattern::ObjectPattern(obj) => {
                for p in &obj.properties {
                    let key = if p.computed {
                        p.key.as_expression().and_then(|e| {
                            visitor.visit_expression(e);
                            static_from_entries_key_name(literal_members::stored(semantic, e))
                        })
                    } else {
                        p.key.static_name().map(|s| s.into_owned())
                    };
                    field(&p.value, key);
                }
                if let Some(rest) = &obj.rest {
                    if let Some(source) = arg {
                        for getter in literal_members::copied_getters(semantic, source) {
                            values.push((Input::This(getter.node_id()), Some(source)));
                            calls.push((getter, Site::default()));
                        }
                    }
                    work.push((&rest.argument, arg));
                }
            }
            BindingPattern::ArrayPattern(array) => {
                for (index, p) in array.elements.iter().enumerate() {
                    if let Some(p) = p {
                        field(p, Some(index.to_string()));
                    }
                }
                if let Some(tail) = &array.rest {
                    if let Some(source) = arg {
                        if let Some(state) = literal_members::array_writes(semantic, source) {
                            rest.extend(state.slots);
                        } else if let Some(items) = array_values(semantic, source, true, usize::MAX)
                        {
                            rest.extend(items.into_iter().enumerate().map(|(i, v)| (i, vec![v])));
                        }
                    }
                    for (index, items) in
                        rest.into_iter().filter(|(i, _)| *i >= array.elements.len())
                    {
                        for item in items {
                            rest_slot(
                                &tail.argument,
                                index - array.elements.len(),
                                item,
                                &mut work,
                                &mut values,
                            );
                        }
                    }
                }
            }
        }
    }
    values
}

pub(super) fn declaration<'a, V: Visit<'a>>(
    visitor: &mut V,
    callbacks: fn(&mut V) -> &mut Callbacks<'a>,
    semantic: &Semantic<'a>,
    decl: &VariableDeclarator<'a>,
) -> Vec<Call<'a>> {
    if !matches!(decl.id, BindingPattern::BindingIdentifier(_))
        && let AstKind::VariableDeclarator(d) = semantic.nodes().get_node(decl.node_id.get()).kind()
        && let Some(init) = &d.init
    {
        visitor.visit_expression(init);
        return bind(
            visitor,
            callbacks,
            semantic,
            Pattern::Local(&d.id, None),
            Some(init),
            None,
        );
    }
    oxc::ast_visit::walk::walk_variable_declarator(visitor, decl);
    Vec::new()
}

/// Apply the projection to *each* source reaching a forwarded argument,
/// including arrays supplied later by another caller of the same helper.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Selection {
    Direct,
    Index,
    Elements,
    WithHoles,
    First,
    Last,
    Tail,
    Prefix,
    Slot(usize),
}

fn iteration<'a>(
    semantic: &Semantic<'a>,
    (node, index): (NodeId, usize),
) -> Option<Vec<Supplied<'a>>> {
    use Selection::*;
    let AstKind::CallExpression(call) = semantic.nodes().get_node(node).kind() else {
        return None;
    };
    let member = call.callee.get_member_expr()?;
    let method = member.static_property_name()?;
    if method == "from" && index == 1 {
        return Some(vec![
            (call.arguments.first()?.as_expression(), WithHoles),
            (None, Index),
        ]);
    }
    let source = Some(member.object());
    let mut slots = Vec::new();
    let selection = match method {
        "sort" | "toSorted" => return Some(vec![(source, Elements); 2]),
        "reduce" | "reduceRight" => {
            if let Some(seed) = call.arguments.get(1) {
                slots.push((seed.as_expression(), Direct));
                Elements
            } else if method == "reduceRight" {
                slots.push((source, Last));
                Prefix
            } else {
                slots.push((source, First));
                Tail
            }
        }
        "find" | "findIndex" | "findLast" | "findLastIndex" => WithHoles,
        name if ARRAY_CALLBACK_METHODS.contains(&name) => Elements,
        _ => return None,
    };
    slots.extend([(source, selection), (None, Index), (source, Direct)]);
    Some(slots)
}

fn elements<'a>(
    callbacks: &Callbacks<'a>,
    semantic: &Semantic<'a>,
    arg: Actual<'a>,
    selection: Selection,
    forwarded: Spread<'a>,
) -> Vec<Actual<'a>> {
    let Some(source) = arg else {
        return vec![None];
    };
    if let Some(Input::Local(id)) = input(semantic, literal_members::stored(semantic, source)) {
        let get = |i| callbacks.0.get(&Input::Element(id, i));
        if let Selection::Slot(i) = selection
            && let Some(slot) = get(i)
        {
            return slot.values.values().copied().collect();
        }
        if get(0).is_some() {
            let slots = callbacks
                .0
                .range(Input::Element(id, 0)..=Input::Element(id, usize::MAX))
                .map(|(_, b)| b.values.values().copied());
            return select_slots(slots, selection);
        }
    }
    let holes = selection == Selection::WithHoles;
    if let Some(mut array) = literal_members::array_writes(semantic, source) {
        if let Selection::Slot(i) = selection {
            return array.slots.remove(&i).unwrap_or_else(|| vec![None]);
        }
        // find and its variants visit holes. Only one undefined input is
        // needed to analyze a default, even if the array is very sparse.
        let missing = holes && array.slots.len() < array.len;
        let mut values = select_slots(array.slots.into_values(), selection);
        if missing {
            values.push(None);
        }
        return values;
    }
    if let Selection::Slot(i) = selection {
        return vec![literal_members::lookup(
            semantic,
            source,
            vec![i.to_string()],
            PropertyKind::Init,
            false,
        )];
    }
    let Some(values) = expanded_array(semantic, source, holes, usize::MAX, forwarded) else {
        return vec![None];
    };
    select_slots(values.into_iter().map(std::iter::once), selection)
}

fn select_slots<'a, T: IntoIterator<Item = Actual<'a>>>(
    mut slots: impl DoubleEndedIterator<Item = T>,
    selection: Selection,
) -> Vec<Actual<'a>> {
    match selection {
        Selection::First => return slots.next().into_iter().flatten().collect(),
        Selection::Last => return slots.next_back().into_iter().flatten().collect(),
        Selection::Tail => {
            slots.next();
        }
        Selection::Prefix => {
            slots.next_back();
        }
        _ => {}
    }
    slots.flatten().collect()
}

pub(super) fn parameters<'a, V: Visit<'a>>(
    visitor: &mut V,
    callbacks: fn(&mut V) -> &mut Callbacks<'a>,
    semantic: &Semantic<'a>,
    params: &'a FormalParameters<'a>,
    site: Site,
    defined: Option<&BTreeSet<SymbolId>>,
) -> Vec<Call<'a>> {
    let callback = site.callback;
    let mut iterated = callback
        .and_then(|callback| iteration(semantic, callback))
        .unwrap_or_default()
        .into_iter();
    let forwarded = Spread {
        width: site.width,
        source: site.spread.and_then(|(key, node)| {
            let binding = callbacks(visitor).0.get(&key)?;
            Some((key, binding.values.get(&Some(node))?.as_ref().copied()?))
        }),
    };
    let (receiver, args) = arguments(
        callbacks(visitor),
        semantic,
        site,
        forwarded,
        params.rest.is_none().then_some(params.items.len()),
    )
    .unwrap_or_default();
    let mut args = args.into_iter();
    let mut calls = Vec::new();
    if let Some((node, 0)) = callback {
        let target = if let Some(param) = params.items.get(args.len()) {
            Some(Pattern::Local(&param.pattern, param.initializer.as_deref()))
        } else {
            params
                .rest
                .as_ref()
                .map(|rest| Pattern::Rest(&rest.rest.argument, args.len() - params.items.len()))
        };
        if let Some(target) = target {
            for previous in reductions::accumulators(
                callbacks(visitor),
                semantic,
                params,
                args.len(),
                node,
                forwarded,
            ) {
                calls.extend(bind(
                    visitor, callbacks, semantic, target, previous, defined,
                ));
            }
        }
    }
    if receiver.is_some()
        && let AstKind::Function(f) = semantic.nodes().parent_kind(params.node_id())
    {
        calls.extend(bind(
            visitor,
            callbacks,
            semantic,
            Pattern::This(f.node_id.get()),
            receiver,
            defined,
        ));
    }
    for param in &params.items {
        // Bound arguments precede the iterator's arguments. The numeric
        // index is always defined and cannot contain a callable or accessor.
        let (actual, selection) = args
            .next()
            .or_else(|| iterated.next())
            .unwrap_or((None, Selection::Direct));
        let target = match selection {
            Selection::Index => continue,
            Selection::Direct => Pattern::Local(&param.pattern, param.initializer.as_deref()),
            _ => Pattern::Selected(param, selection, forwarded),
        };
        calls.extend(bind(visitor, callbacks, semantic, target, actual, defined));
    }
    if let Some(rest) = &params.rest {
        let pattern = &rest.rest.argument;
        if let Some(id) = pattern.get_binding_identifier() {
            callbacks(visitor)
                .0
                .entry(Input::Local(id.symbol_id()))
                .or_default()
                .rest = true;
        }
        let count = args.len() + iterated.len();
        let mut supplied = args.chain(iterated);
        let mut minimum = 0;
        let mut nested = pattern;
        while let BindingPattern::ArrayPattern(p) = nested {
            minimum += p.elements.len();
            let Some(rest) = &p.rest else {
                break;
            };
            nested = &rest.argument;
        }
        for index in 0..minimum.max(count) {
            let (arg, selection) = supplied.next().unwrap_or((None, Selection::Direct));
            let values = match selection {
                Selection::Index => continue,
                Selection::Direct => vec![arg],
                _ => elements(callbacks(visitor), semantic, arg, selection, forwarded),
            };
            for value in values {
                calls.extend(bind(
                    visitor,
                    callbacks,
                    semantic,
                    Pattern::Rest(pattern, index),
                    value,
                    defined,
                ));
            }
        }
    }
    calls
}

fn bind<'a, V: Visit<'a>>(
    visitor: &mut V,
    callbacks: fn(&mut V) -> &mut Callbacks<'a>,
    semantic: &Semantic<'a>,
    target: Pattern<'a>,
    arg: Actual<'a>,
    defined: Option<&BTreeSet<SymbolId>>,
) -> Vec<Call<'a>> {
    let mut calls = Vec::new();
    let mut revisit = BTreeSet::new();
    let mut pending = Vec::new();
    // Forward actual values, including absence, across each edge only once.
    if let Some(symbol) = arg.and_then(|e| input(semantic, literal_members::stored(semantic, e)))
        && callbacks(visitor).is_input(semantic, symbol)
    {
        // A returned bound function may execute before its factory has been
        // visited. Retain the edge even when no argument has arrived yet.
        let source = callbacks(visitor).0.entry(symbol).or_default();
        source.forwards.insert(target.id(), (target, arg));
        pending.extend(source.values.values().map(|&value| (target, value)));
    }
    if pending.is_empty() {
        pending.push((target, arg));
    }
    while let Some((target, arg)) = pending.pop() {
        let init = match target {
            Pattern::Selected(param, selection, forwarded) => {
                let local = Pattern::Local(&param.pattern, param.initializer.as_deref());
                pending.extend(
                    elements(callbacks(visitor), semantic, arg, selection, forwarded)
                        .into_iter()
                        .map(|value| (local, value)),
                );
                continue;
            }
            Pattern::Local(_, init) => init,
            Pattern::This(_) | Pattern::Rest(..) => None,
        };
        let default =
            init.filter(|_| !arg.is_some_and(|arg| definitely_defined(semantic, arg, defined)));
        if let Some(default) = default {
            visitor.visit_expression(default);
        }
        // Missing without a default also flows through a forwarding call.
        let fallback = default.filter(|_| arg.is_some());
        for actual in std::iter::once(arg.or(default)).chain(fallback.map(Some)) {
            let values = match target {
                Pattern::This(id) => vec![(Input::This(id), actual)],
                Pattern::Selected(..) => unreachable!(),
                Pattern::Local(pattern, _) => inputs(
                    visitor, callbacks, semantic, pattern, actual, None, &mut calls,
                ),
                Pattern::Rest(pattern, i) => inputs(
                    visitor,
                    callbacks,
                    semantic,
                    pattern,
                    actual,
                    Some(i),
                    &mut calls,
                ),
            };
            for (symbol, value) in values {
                if matches!(symbol, Input::Local(id)|Input::Element(id,_) if semantic.scoping().symbol_is_mutated(id))
                {
                    continue;
                }
                let binding = callbacks(visitor).0.entry(symbol).or_default();
                let key = value.map(Expression::node_id);
                if binding.values.insert(key, value).is_some() {
                    continue;
                }
                if let Some(value) = value {
                    revisit.extend(binding.spread_calls.iter().copied());
                    for usage in &binding.uses {
                        let site = match &usage.action {
                            Action::Invoke(site)
                                if !usage.path.is_empty()
                                    && let Some(node) = site.node =>
                            {
                                revisit.insert(node);
                                continue;
                            }
                            Action::Invoke(site) => site.clone(),
                            Action::Get(site) => Site::new(*site),
                            _ => Site::default(),
                        };
                        calls.extend(
                            usage
                                .select(semantic, value)
                                .into_iter()
                                .map(|target| (target, site.clone())),
                        );
                    }
                }
                pending.extend(
                    binding
                        .forwards
                        .values()
                        .map(|&(target, _)| (target, value)),
                );
                if let Input::Element(id, _) = symbol {
                    // Re-select the original rest source for a later call. A
                    // new value at slot i must not flow to unrelated slots.
                    let rest = callbacks(visitor).0.entry(Input::Local(id)).or_default();
                    rest.rest = true;
                    pending.extend(rest.forwards.values().copied());
                }
            }
        }
    }
    // Another caller may supply an array where a previous one supplied a
    // custom method. Recheck the operation as well as its new target.
    for site in revisit {
        if let AstKind::CallExpression(call) = semantic.nodes().get_node(site).kind() {
            visitor.visit_call_expression(call);
        }
    }
    calls
}

/// The function whose body evaluates this expression directly. An enclosing
/// branch or a short-circuit assignment can skip it.
pub(super) fn direct_body(semantic: &Semantic<'_>, node: NodeId) -> Option<NodeId> {
    let nodes = semantic.nodes();
    for ancestor in nodes.ancestors(node) {
        match ancestor.kind() {
            AstKind::FunctionBody(_) => return Some(nodes.parent_id(ancestor.id())),
            kind if literal_members::transparent(kind) => {}
            AstKind::AssignmentExpression(assignment)
                if matches!(
                    assignment.operator,
                    OxcAssignmentOperator::LogicalAnd
                        | OxcAssignmentOperator::LogicalOr
                        | OxcAssignmentOperator::LogicalNullish
                ) =>
            {
                return None;
            }
            AstKind::SequenceExpression(_)
            | AstKind::AssignmentExpression(_)
            | AstKind::ExpressionStatement(_)
            | AstKind::VariableDeclarator(_)
            | AstKind::VariableDeclaration(_) => {}
            _ => return None,
        }
    }
    None
}

pub(super) fn owner(semantic: &Semantic<'_>, node: NodeId) -> Option<NodeId> {
    semantic
        .nodes()
        .ancestors(node)
        .find(|n| {
            matches!(
                n.kind(),
                AstKind::Function(_) | AstKind::ArrowFunctionExpression(_)
            )
        })
        .map(|n| n.id())
}

pub(super) fn synchronous(
    function: AstKind<'_>,
) -> Option<(&FormalParameters<'_>, &FunctionBody<'_>)> {
    match function {
        AstKind::ArrowFunctionExpression(f) if !f.r#async => Some((&f.params, &f.body)),
        AstKind::Function(f) if !f.r#async && !f.generator => Some((&f.params, f.body.as_deref()?)),
        _ => None,
    }
}

pub(super) fn definitely_defined<'a>(
    semantic: &Semantic<'a>,
    mut arg: &Expression<'a>,
    defined: Option<&BTreeSet<SymbolId>>,
) -> bool {
    let mut seen = BTreeSet::new();
    loop {
        match arg.get_inner_expression() {
            Expression::Identifier(id) => {
                let Some(symbol) = identifier_symbol(semantic.scoping(), id) else {
                    return false;
                };
                if defined.is_some_and(|states| states.contains(&symbol)) {
                    return true;
                }
                if !seen.insert(symbol) || semantic.scoping().symbol_is_mutated(symbol) {
                    return false;
                }
                match semantic.symbol_declaration(symbol).kind() {
                    AstKind::VariableDeclarator(decl)
                        if matches!(decl.id, BindingPattern::BindingIdentifier(_))
                            && decl.kind == VariableDeclarationKind::Const
                            && let Some(init) = &decl.init =>
                    {
                        arg = init
                    }
                    AstKind::Function(_) => return true,
                    _ => return false,
                }
            }
            Expression::UnaryExpression(e) => return e.operator != OxcUnaryOperator::Void,
            Expression::ArrayExpression(_)
            | Expression::ObjectExpression(_)
            | Expression::ArrowFunctionExpression(_)
            | Expression::FunctionExpression(_)
            | Expression::BinaryExpression(_)
            | Expression::UpdateExpression(_)
            | Expression::TemplateLiteral(_)
            | Expression::NewExpression(_) => return true,
            value => return value.is_literal(),
        }
    }
}
