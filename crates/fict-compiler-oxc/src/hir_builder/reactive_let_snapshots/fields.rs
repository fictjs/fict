//! Reads of a plain object or array do not subscribe to later setup writes.
//! Track the written slot, not the entire object, across immutable aliases.

mod arguments;
mod arrays;
mod calls;
pub(super) mod receivers;

use super::*;
use invocation::owner;
use literal_members::{descriptors, global_method, possible_member};

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Property {
    Data(String),
    Hidden(String),
    Element(NodeId),
    HiddenElement(NodeId, String),
}

pub(super) struct Update<'a> {
    key: Property,
    value: &'a Expression<'a>,
    protected: bool,
}

type Slot = (NodeId, String);

#[derive(Clone, Copy)]
enum Use {
    Value,
    Binding(SymbolId),
    // The helper may store its input even when its return is discarded.
    Argument(NodeId),
}

type Reads = Vec<(NodeId, Use)>;

struct ProjectedCall<'a> {
    call: &'a CallExpression<'a>,
    args: Vec<Vec<&'a Expression<'a>>>,
}

#[derive(Default)]
pub(super) struct Index<'a> {
    calls: BTreeMap<NodeId, Vec<ProjectedCall<'a>>>,
    reads: BTreeMap<Slot, Reads>,
    elements: BTreeMap<NodeId, Reads>,
    element_copies: BTreeMap<NodeId, Vec<(NodeId, String)>>,
    pub(super) overwrites: BTreeMap<Slot, Vec<u32>>,
    copies: BTreeMap<NodeId, Vec<NodeId>>,
    copied_getters: BTreeMap<Slot, Vec<(NodeId, String)>>,
}

impl<'a> LetSnapshots<'_, 'a> {
    pub(super) fn literal_id(&self, source: &Expression<'a>) -> Option<NodeId> {
        let mut value = literal_members::stored(self.semantic, source);
        let mut seen = BTreeSet::new();
        while let Expression::CallExpression(c) = value
            && let Some((global, method)) = global_method(self.semantic, self.aliases, c)
            && global == "Object"
            && matches!(method.as_str(), "defineProperty" | "defineProperties")
            && seen.insert(c.node_id.get())
        {
            value = literal_members::stored(self.semantic, c.arguments.first()?.as_expression()?);
        }
        let value = if value.get_member_expr().is_some() {
            literal_members::stored(
                self.semantic,
                literal_members::lookup(
                    self.semantic,
                    value,
                    Vec::new(),
                    PropertyKind::Init,
                    false,
                )?,
            )
        } else {
            value
        };
        matches!(
            value,
            Expression::ObjectExpression(_) | Expression::ArrayExpression(_)
        )
        .then(|| value.node_id())
    }

    // New properties default to read-only and non-configurable. Redefining
    // an existing data property instead preserves its omitted attributes.
    fn attributes(&self, target: &Expression<'a>, key: &str, d: &Expression<'a>) -> (bool, bool) {
        use literal_members::{known_truthiness, replacements, stored};
        let existing = (key == "length"
            && matches!(
                stored(self.semantic, target),
                Expression::ArrayExpression(_)
            ))
            || possible_member(self.semantic, target, key, PropertyKind::Init).is_some()
            || replacements(self.semantic, target, key).1;
        let attribute = |name: &str, possible: bool| {
            let (mut values, replaced) = replacements(self.semantic, d, name);
            let mut fallback = None;
            if !replaced {
                if let Some(initial) = possible_member(self.semantic, d, name, PropertyKind::Init) {
                    values.push(initial);
                } else {
                    // Omitted descriptor attributes retain the previous flags.
                    fallback = Some(Some(existing));
                }
            }
            let mut flags = values
                .into_iter()
                .map(|v| known_truthiness(stored(self.semantic, v)))
                .chain(fallback);
            if possible {
                flags.any(|v| v != Some(false))
            } else {
                flags.all(|v| v == Some(true))
            }
        };
        (
            !attribute("writable", false) && !attribute("configurable", false),
            attribute("enumerable", true),
        )
    }

    fn array_slot(&self, target: &Expression<'a>, key: &str) -> bool {
        literal_members::array_index(key).is_some()
            && target.get_identifier_reference().is_some()
            && matches!(
                literal_members::stored(self.semantic, target),
                Expression::ArrayExpression(_)
            )
    }

    pub(super) fn updates(
        &self,
        kind: AstKind<'a>,
    ) -> Option<(&'a Expression<'a>, Vec<Update<'a>>)> {
        let mut values = Vec::new();
        let target = match kind {
            AstKind::AssignmentExpression(a) => {
                let m = assignment_target_member(&a.left)?;
                let key = literal_members::member_key(self.semantic, m)?;
                if let Some(updates) =
                    self.receiver_updates(m.object(), &key, a.span.start, true, |i| {
                        (i == 0).then_some(&a.right)
                    })
                {
                    return Some((m.object(), updates));
                }
                if literal_members::access(self.semantic, m, PropertyKind::Set).is_some() {
                    return None;
                }
                let key = if a.operator == OxcAssignmentOperator::Assign
                    && self.array_slot(m.object(), &key)
                {
                    Property::Element(a.right.node_id())
                } else {
                    Property::Data(key)
                };
                values.push(Update {
                    key,
                    value: &a.right,
                    protected: false,
                });
                m.object()
            }
            AstKind::CallExpression(c) => {
                if let Some(update) = self.array_edits(c) {
                    return Some(update);
                }
                if let Some(m) = c.callee.get_member_expr() {
                    let bound = m.static_property_name() == Some("call");
                    let method = if bound {
                        m.object().get_member_expr()
                    } else {
                        Some(m)
                    };
                    if let Some(method) = method
                        && let Some(key) = literal_members::member_key(self.semantic, method)
                        && let Some(values) =
                            self.receiver_updates(method.object(), &key, c.span.start, false, |i| {
                                c.arguments.get(i + usize::from(bound))?.as_expression()
                            })
                    {
                        let receiver = if bound {
                            c.arguments.first()?.as_expression()?
                        } else {
                            method.object()
                        };
                        return Some((receiver, values));
                    }
                }
                let (global, method) = global_method(self.semantic, self.aliases, c)?;
                if global == "Reflect" && method == "set" {
                    // A distinct fourth argument receives the new property.
                    let arg = |i: usize| c.arguments.get(i)?.as_expression();
                    let key = static_from_entries_key_name(literal_members::stored(
                        self.semantic,
                        arg(1)?,
                    ))?;
                    let receiver = arg(3).unwrap_or(arg(0)?);
                    if let Some(values) =
                        self.receiver_updates(arg(0)?, &key, c.span.start, true, |i| {
                            if i == 0 { arg(2) } else { None }
                        })
                    {
                        return Some((receiver, values));
                    }
                    let value = arg(2)?;
                    let key = if self.array_slot(receiver, &key) {
                        Property::Element(value.node_id())
                    } else {
                        Property::Data(key)
                    };
                    values.push(Update {
                        key,
                        value,
                        protected: false,
                    });
                    return Some((receiver, values));
                }
                let target = c.arguments.first()?.as_expression()?;
                for (name, d) in descriptors(self.semantic, c, &global, &method)? {
                    let (mut data, replaced) =
                        literal_members::replacements(self.semantic, d, "value");
                    if !replaced {
                        data.extend(possible_member(
                            self.semantic,
                            d,
                            "value",
                            PropertyKind::Init,
                        ));
                    }
                    if !data.is_empty() {
                        let (protected, enumerable) = self.attributes(target, &name, d);
                        let indexed =
                            !replaced && data.len() == 1 && self.array_slot(target, &name);
                        values.extend(data.into_iter().map(|value| Update {
                            key: match (indexed, enumerable) {
                                (true, true) => Property::Element(value.node_id()),
                                (true, false) => {
                                    Property::HiddenElement(value.node_id(), name.clone())
                                }
                                (false, true) => Property::Data(name.clone()),
                                (false, false) => Property::Hidden(name.clone()),
                            },
                            value,
                            protected: global == "Object" && protected,
                        }));
                    }
                }
                target
            }
            _ => return None,
        };
        Some((target, values))
    }

    pub(super) fn validate_fields(
        &self,
        owners: &BTreeMap<(u32, u32), bool>,
        diagnostics: &mut Vec<Diagnostic>,
    ) {
        if self.roots.is_empty() || owners.is_empty() {
            return;
        }
        let nodes = self.semantic.nodes();
        let mut emitted = BTreeSet::new();
        for node in nodes.iter() {
            let Some((target, values)) = self.updates(node.kind()) else {
                continue;
            };
            if self.derived_edit(node.id()) {
                continue;
            }
            let Some(root) = self.literal_id(target) else {
                continue;
            };
            // Inline literals are rebuilt when the enclosing expression reruns.
            if node
                .kind()
                .span()
                .contains_inclusive(nodes.get_node(root).kind().span())
            {
                continue;
            }
            let Some(home) = owner(self.semantic, root) else {
                continue;
            };
            let span = nodes.get_node(home).kind().span();
            let Some(&hook) = owners.get(&(span.start, span.end)) else {
                continue;
            };
            // A hook recomputes the locals a construct assigns, never the fields it edits.
            if !hook && self.in_region_control_flow(node.id(), home)
                || self.in_live_region(nodes.get_node(root).kind().span())
            {
                continue;
            }
            let site = node.kind().span();
            let replayed = self.overwrites.replayed.get(&site.end).filter(|_| {
                values
                    .iter()
                    .any(|u| self.reads_source(u.value, &mut BTreeSet::new()))
            });
            for Update {
                key,
                value,
                protected,
            } in values
            {
                // Passing the component's props object preserves its identity. Reading
                // a prop or passing a destructured parameter still copies its value.
                let symbol = literal_members::stored(self.semantic, value)
                    .get_identifier_reference()
                    .and_then(|id| identifier_symbol(self.semantic.scoping(), id));
                let props = !hook && symbol.is_some_and(|symbol| {
                    let decl = self.semantic.symbol_declaration(symbol);
                    owner(self.semantic,decl.id())==Some(home)
                        && matches!(decl.kind(), AstKind::FormalParameter(p) if matches!(p.pattern, BindingPattern::BindingIdentifier(_)))
                });
                if props || self.is_container_reference(value) {
                    continue;
                }
                // Repeating a protected definition can throw without a reader.
                let restored = matches!(&key, Property::Data(k) | Property::Hidden(k) if replayed.is_some_and(|keys| keys.contains(k)));
                let stale = self.find_stale(hook, || {
                    let sites = self.setup_sites(node.id(), home, (!restored).then_some(value));
                    let start = |site| (Storage::Field(root, key.clone()), site, None);
                    let read = !sites.is_empty()
                        && (protected
                            || self.follow_transfers(
                                home,
                                hook,
                                sites.into_iter().map(start).collect(),
                            ));
                    read.then_some(())
                });
                if stale.is_some() && emitted.insert(node.id()) {
                    diagnostics.push(snapshot_diagnostic(site, protected));
                }
            }
        }
    }

    fn unused_function(&self, f: NodeId) -> bool {
        let nodes = self.semantic.nodes();
        let binding = match (
            nodes.get_node(f).kind(),
            literal_members::outer(self.semantic, f).1,
        ) {
            (AstKind::Function(func), _) if func.is_declaration() => func.id.as_ref(),
            (_, AstKind::VariableDeclarator(d)) => d.id.get_binding_identifier(),
            _ => None,
        };
        binding
            .map(|id| id.symbol_id())
            .is_some_and(|s| !self.semantic.symbol_references(s).any(|r| r.is_read()))
    }

    pub(super) fn captured(&self, slot: &Slot) -> bool {
        let fields = self.fields.get_or_init(|| self.index());
        let home = owner(self.semantic, slot.0);
        let reads = fields.reads.get(slot).into_iter().flatten().map(|r| &r.0);
        let copies = fields.copies.get(&slot.0).into_iter().flatten();
        reads
            .chain(copies)
            .filter_map(|&id| owner(self.semantic, id))
            .any(|f| Some(f) != home && !self.unused_function(f))
    }

    // Share one lazy index for field transfers and projected invocations.
    pub(super) fn index(&self) -> Index<'a> {
        let nodes = self.semantic.nodes();
        let mut index = Index::default();
        let receivers = self.receivers();
        for node in nodes.iter() {
            let mut read = |source: &'a Expression<'a>,
                            key: String,
                            destructured: Option<SymbolId>| {
                let Some(root) = self.literal_id(source) else {
                    return;
                };
                let slot = (root, key);
                let usage = destructured.map_or(Use::Value, Use::Binding);
                if let Some(a) = literal_members::assignment(self.semantic, node.id())
                    && a.operator == OxcAssignmentOperator::Assign
                {
                    if owner(self.semantic, root)
                        .is_some_and(|home| self.is_unconditional_setup(a.node_id.get(), home))
                    {
                        index.overwrites.entry(slot).or_default().push(a.span.end);
                    }
                    return;
                }
                if matches!(nodes.get_node(root).kind(), AstKind::ArrayExpression(_)) {
                    self.index_array(&mut index, source, &slot.1, node.id(), (node.id(), usage));
                }
                for field in self
                    .receiver_slots(receivers, node.id(), source, &slot)
                    .into_iter()
                    .chain([slot])
                {
                    index
                        .reads
                        .entry(field)
                        .or_default()
                        .push((node.id(), usage));
                }
            };
            match node.kind() {
                AstKind::SpreadElement(s)
                    if matches!(
                        nodes.parent_kind(node.id()),
                        AstKind::ObjectExpression(_) | AstKind::ArrayExpression(_)
                    ) && let Some(root) = self.literal_id(&s.argument) =>
                {
                    index.copies.entry(root).or_default().push(node.id());
                    if matches!(nodes.parent_kind(node.id()), AstKind::ObjectExpression(_)) {
                        self.index_array_copy(&mut index, &s.argument, node.id());
                    }
                    self.index_copied_getters(&mut index, receivers, node.id(), root, &s.argument);
                }
                AstKind::StaticMemberExpression(m) => {
                    read(&m.object, m.property.name.to_string(), None)
                }
                AstKind::ComputedMemberExpression(m) => {
                    if let Some(key) = static_from_entries_key_name(literal_members::stored(
                        self.semantic,
                        &m.expression,
                    )) {
                        read(&m.object, key, None);
                    }
                }
                AstKind::CallExpression(c) => {
                    if let Some((source, key)) = literal_members::reflected(self.semantic, c) {
                        read(source, key, None);
                    } else {
                        self.index_aggregate(&mut index, c, None);
                        self.index_inputs(&mut index, receivers, c);
                    }
                }
                AstKind::ForOfStatement(s)
                    if !s.r#await
                        && let Some(state) =
                            literal_members::array_writes(self.semantic, &s.right) =>
                {
                    let target = structured_control_flow::planned_iteration_target(
                        &s.left,
                        self.semantic.scoping(),
                    );
                    for value in state.slots.values().flatten().flatten() {
                        let uses = index.elements.entry(value.node_id()).or_default();
                        uses.extend(
                            target
                                .declared
                                .iter()
                                .chain(&target.assigned)
                                .map(|&symbol| (s.right.node_id(), Use::Binding(symbol))),
                        );
                    }
                }
                AstKind::VariableDeclarator(d)
                    if !matches!(d.id, BindingPattern::BindingIdentifier(_))
                        && let Some(source) = &d.init =>
                {
                    for id in d.id.get_binding_identifiers() {
                        if let Some(path) = literal_members::slot_path(&d.id, id.symbol_id())
                            && let Some(key) = path.first()
                        {
                            read(source, key.clone(), Some(id.symbol_id()));
                        }
                    }
                }
                _ => {}
            }
        }

        index
    }

    // A spread takes its own snapshot. Later edits of the original cannot
    // update the copy. Object spread enumerates keys, array spread uses indices.
    pub(super) fn copied_slot(&self, id: NodeId, key: &str, enumerable: bool) -> Option<String> {
        use literal_members::{array_writes, stored};
        let nodes = self.semantic.nodes();
        let AstKind::SpreadElement(s) = nodes.get_node(id).kind() else {
            return None;
        };
        let array = matches!(
            stored(self.semantic, &s.argument),
            Expression::ArrayExpression(_)
        );
        let index = key.parse::<usize>().ok().filter(|i| i.to_string() == key);
        if array
            && let Some(i) = index
            && array_writes(self.semantic, &s.argument).is_some_and(|a| !a.slots.contains_key(&i))
        {
            return None;
        }
        match nodes.parent_kind(id) {
            AstKind::ObjectExpression(o) if enumerable && !(array && key == "length") => {
                for entry in o.properties.iter().rev() {
                    if entry.span().start <= s.span.start {
                        break;
                    }
                    let overwritten = match entry {
                        OxcObjectPropertyKind::ObjectProperty(p) => {
                            if p.computed {
                                p.key
                                    .as_expression()
                                    .and_then(|k| {
                                        static_from_entries_key_name(stored(self.semantic, k))
                                    })
                                    .as_deref()
                                    == Some(key)
                            } else {
                                p.key.static_name().as_deref() == Some(key)
                            }
                        }
                        OxcObjectPropertyKind::SpreadProperty(other) => {
                            possible_member(self.semantic, &other.argument, key, PropertyKind::Init)
                                .is_some()
                        }
                    };
                    if overwritten {
                        return None;
                    }
                }
                Some(key.to_owned())
            }
            AstKind::ArrayExpression(a) if array => {
                let mut position = index?;
                for element in &a.elements {
                    if element.span().start >= s.span.start {
                        break;
                    }
                    let width = match element {
                        ArrayExpressionElement::SpreadElement(previous) => {
                            if let Some(state) = array_writes(self.semantic, &previous.argument) {
                                state.len
                            } else {
                                invocation::array_values(
                                    self.semantic,
                                    &previous.argument,
                                    true,
                                    usize::MAX,
                                )?
                                .len()
                            }
                        }
                        _ => 1,
                    };
                    position = position.checked_add(width)?;
                }
                Some(position.to_string())
            }
            _ => None,
        }
    }

    pub(super) fn field_consumer(
        &self,
        (root, property): (NodeId, Property),
        home: NodeId,
        hook: bool,
        start: u32,
        reader: Option<Reader>,
        pending: &mut Transfers,
    ) -> bool {
        let fields = self.fields.get_or_init(|| self.index());
        let enumerable = matches!(property, Property::Data(_));
        let (end, reads) = match property {
            Property::Element(value) | Property::HiddenElement(value, _) => {
                let nodes = self.semantic.nodes();
                for (id, key) in fields.element_copies.get(&value).into_iter().flatten() {
                    // Object spread skips a non-enumerable index. Moving
                    // the value to a fresh index creates a new data property.
                    if !matches!(&property,Property::HiddenElement(_,hidden) if hidden==key)
                        && owner(self.semantic, *id) == Some(home)
                        && let Some(name) = self.copied_slot(*id, key, true)
                    {
                        pending.push((
                            Storage::Field(nodes.parent_id(*id), Property::Data(name)),
                            0,
                            reader,
                        ));
                    }
                }
                (u32::MAX, fields.elements.get(&value))
            }
            Property::Data(key) | Property::Hidden(key) => {
                let slot = (root, key);
                let replay = self.overwrites.replayed.get(&start);
                let restored = replay.is_some_and(|keys| keys.contains(&slot.1));
                if restored && self.captured(&slot) {
                    return true;
                }
                let end = fields
                    .overwrites
                    .get(&slot)
                    .into_iter()
                    .chain(self.overwrites.ends.get(&slot))
                    .flatten()
                    .copied()
                    .filter(|&e| e > start && !restored)
                    .min()
                    .unwrap_or(u32::MAX);
                let nodes = self.semantic.nodes();
                let direct = fields
                    .copies
                    .get(&root)
                    .into_iter()
                    .flatten()
                    .map(|&id| (id, &slot.1, enumerable));
                let getters = fields
                    .copied_getters
                    .get(&slot)
                    .into_iter()
                    .flatten()
                    .map(|(id, key)| (*id, key, true));
                for (id, key, enumerable) in direct.chain(getters) {
                    if owner(self.semantic, id) == Some(home)
                        && (start..end).contains(&nodes.get_node(id).kind().span().start)
                        && let Some(key) = self.copied_slot(id, key, enumerable)
                    {
                        let copy = nodes.parent_id(id);
                        // A fresh literal has no previous contents. The source span
                        // of a destructuring read or ({...a}).x starts before it.
                        pending.push((Storage::Field(copy, Property::Data(key)), 0, reader));
                    }
                }
                (end, fields.reads.get(&slot))
            }
        };
        for &(id, usage) in reads.into_iter().flatten() {
            let span = self.semantic.nodes().get_node(id).kind().span();
            if owner(self.semantic, id) == Some(home) && !(start..end).contains(&span.start) {
                continue;
            }
            match usage {
                Use::Binding(symbol) => {
                    for position in self.filled_at(id, home, start..=end) {
                        pending.push((Storage::Local(symbol), position, reader));
                    }
                }
                Use::Argument(access) => {
                    // Only transfers out of the helper matter on this path.
                    self.is_consumer_read(
                        access,
                        home,
                        hook,
                        reader,
                        (span.end, span.end.saturating_add(1)),
                        pending,
                    );
                }
                Use::Value => {
                    if self.is_consumer_read(id, home, hook, reader, (start, end), pending) {
                        return true;
                    }
                }
            }
        }
        false
    }

    pub(super) fn forward_field(
        &self,
        kind: AstKind<'a>,
        home: NodeId,
        read: Span,
        interval: &std::ops::Range<u32>,
        pending: &mut Transfers,
    ) -> bool {
        match kind {
            AstKind::ObjectProperty(p)
                if p.kind == PropertyKind::Init && p.value.span().contains_inclusive(read) =>
            {
                let nodes = self.semantic.nodes();
                let literal = nodes.parent_id(p.node_id.get());
                if let AstKind::VariableDeclarator(d) = nodes.parent_kind(literal)
                    && let Some(id) = d.id.get_binding_identifier()
                    && let Some(key) = p.key.static_name()
                    && self.semantic.symbol_references(id.symbol_id()).all(|r| {
                        matches!(
                            nodes.parent_kind(r.node_id()),
                            AstKind::StaticMemberExpression(_)
                                | AstKind::ComputedMemberExpression(_)
                        )
                    })
                {
                    pending.push((
                        Storage::Field(literal, Property::Data(key.into_owned())),
                        d.span.end,
                        None,
                    ));
                    return true;
                }
                return false;
            }
            AstKind::CallExpression(_) | AstKind::AssignmentExpression(_) => {}
            _ => return false,
        }
        if let Some((target, values)) = self.updates(kind)
            && let Some(root) = self.literal_id(target)
            && owner(self.semantic, root) == Some(home)
        {
            for update in values {
                if update.value.span().contains_inclusive(read) {
                    for site in self
                        .setup_sites(kind.node_id(), home, None)
                        .range(interval.start..=interval.end)
                    {
                        pending.push((Storage::Field(root, update.key.clone()), *site, None));
                    }
                }
            }
        }
        false
    }
}

fn snapshot_diagnostic(site: Span, protected: bool) -> Diagnostic {
    let message = if protected {
        "A reactive property definition can run again with a new value and throw when redefining a non-configurable, read-only property."
    } else {
        "A plain local property stores a reactive read. Consumers of the property cannot observe later writes."
    };
    Diagnostic::new(
        DiagnosticCode::new("FICT-R006").expect("diagnostic literal"),
        DiagnosticSeverity::Warning,
        message,
    )
    .with_primary_span(source_span(site))
    .with_guarantee_class(GuaranteeClass::Fallback)
    .with_help("compute the value in a derived `const` or in JSX, or use untrack(() => ...) for an intentional snapshot")
}
