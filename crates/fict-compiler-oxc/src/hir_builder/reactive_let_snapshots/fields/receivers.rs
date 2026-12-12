//! Reads and writes through the receiver of a local accessor or method.

use super::*;

struct Accessor {
    end: u32,
    definite: bool,
    getter: Option<NodeId>,
    setter: Option<NodeId>,
    method: Option<NodeId>,
    enumerable: bool,
}

type Accessors = BTreeMap<Slot, Vec<Accessor>>;

pub(in crate::hir_builder::reactive_let_snapshots) struct Receivers {
    reads: implicit_reads::ReceiverReads,
    descriptors: Accessors,
}

impl<'a> LetSnapshots<'_, 'a> {
    pub(super) fn receivers(&self) -> &Receivers {
        self.receivers.get_or_init(|| {
            let reads = implicit_reads::receiver_reads(self.semantic);
            let descriptors = if reads.is_empty() {
                Accessors::new()
            } else {
                self.accessors()
            };
            Receivers { reads, descriptors }
        })
    }

    fn accessors(&self) -> Accessors {
        use literal_members::{local_function, lookup};
        let mut accessors = Accessors::new();
        for node in self.semantic.nodes().iter() {
            let AstKind::CallExpression(c) = node.kind() else {
                continue;
            };
            let Some(path) = self.reflection(c) else {
                continue;
            };
            let Some(def) = self.definition(c, &path) else {
                continue;
            };
            let Some(root) = self.literal_id(def.target) else {
                continue;
            };
            let definite = def.throwing
                && owner(self.semantic, root)
                    .is_some_and(|home| self.is_unconditional_setup(node.id(), home));
            for (key, d) in def.descriptors {
                let prop = |name: &str| {
                    lookup(
                        self.semantic,
                        d,
                        vec![name.into()],
                        PropertyKind::Init,
                        false,
                    )
                };
                let (get, set, value) = (prop("get"), prop("set"), prop("value"));
                if get.is_none() && set.is_none() && value.is_none() {
                    continue;
                }
                let function = |v| local_function(self.semantic, v).map(|f| f.node_id());
                let enumerable = self.attributes(def.target, &key, d).1;
                accessors.entry((root, key)).or_default().push(Accessor {
                    end: c.span.end,
                    definite,
                    getter: get.and_then(function),
                    setter: set.and_then(function),
                    method: value.and_then(function),
                    enumerable,
                });
            }
        }
        accessors
    }

    // Only a call or a setter invocation executes these assignments.
    // Parameter reads refer to the supplied arguments at that occurrence.
    pub(super) fn receiver_updates(
        &self,
        target: &'a Expression<'a>,
        key: &str,
        at: u32,
        setter: bool,
        arg: impl Fn(usize) -> Option<&'a Expression<'a>>,
    ) -> Option<Vec<Update<'a>>> {
        use literal_members::{local_function, lookup, replacements};
        let Receivers { reads, descriptors } = self.receivers();
        if reads.is_empty() {
            return None;
        }
        let root = self.literal_id(target)?;
        let (mut values, replaced) = if setter {
            Default::default()
        } else {
            replacements(self.semantic, target, key)
        };
        let mut functions = Vec::new();
        if !replaced {
            let definition = descriptors
                .get(&(root, key.to_owned()))
                .and_then(|defs| defs.iter().rev().find(|d| d.end <= at));
            if let Some(d) = definition {
                functions.extend(if setter { d.setter } else { d.method });
            }
            if !definition.is_some_and(|d| d.definite) {
                let kind = if setter {
                    PropertyKind::Set
                } else {
                    PropertyKind::Init
                };
                values.extend(lookup(self.semantic, target, vec![key.into()], kind, false));
            }
        }
        functions.extend(
            values
                .into_iter()
                .filter_map(|v| local_function(self.semantic, v).map(|f| f.node_id())),
        );
        if functions.is_empty() {
            return None;
        }
        let nodes = self.semantic.nodes();
        let mut updates = Vec::new();
        for f in functions {
            let Some((params, _)) = invocation::synchronous(nodes.get_node(f).kind()) else {
                continue;
            };
            for (name, access) in reads.get(&f).into_iter().flatten() {
                let Some(name) = name else { continue };
                let AstKind::AssignmentExpression(a) = nodes.parent_kind(*access) else {
                    continue;
                };
                if a.left.span() != nodes.get_node(*access).kind().span()
                    || owner(self.semantic, *access) != Some(f)
                    || self.unreachable_write(*access, None)
                    || self.excluded_by_arguments(*access, params, &arg)
                {
                    continue;
                }
                let mut add = |value| {
                    updates.push(Update {
                        key: Property::Data(name.clone()),
                        value,
                        protected: false,
                    })
                };
                add(&a.right);
                for i in self.input_positions(f, params, &a.right).into_keys() {
                    let input = arg(i);
                    if let Some(value) = input {
                        add(value);
                    }
                    if !input
                        .is_some_and(|v| invocation::definitely_defined(self.semantic, v, None))
                        && let Some(default) = params.items[i].initializer.as_deref()
                    {
                        add(default)
                    }
                }
            }
        }
        Some(updates)
    }

    fn reads_receiver(&self, f: NodeId, access: NodeId) -> bool {
        let nodes = self.semantic.nodes();
        if matches!(nodes.parent_kind(access),AstKind::AssignmentExpression(a)
            if a.operator==OxcAssignmentOperator::Assign && a.left.span()==nodes.get_node(access).kind().span())
        {
            return false;
        }
        for ancestor in nodes.ancestors(access).take_while(|a| a.id() != f) {
            match ancestor.kind() {
                AstKind::CallExpression(c) if self.is_untrack(c) => return false,
                AstKind::ArrowFunctionExpression(_) | AstKind::Function(_) => {
                    if let AstKind::VariableDeclarator(d) = nodes.parent_kind(ancestor.id())
                        && let Some(id) = d.id.get_binding_identifier()
                        && !self
                            .semantic
                            .symbol_references(id.symbol_id())
                            .any(|r| r.is_read())
                    {
                        return false;
                    }
                }
                _ => {}
            }
        }
        true
    }

    // Attribute an implicit read to the call/get site. The method body can
    // precede a write, be invoked on a different receiver, or never execute.
    pub(super) fn receiver_slots(
        &self,
        receivers: &Receivers,
        id: NodeId,
        source: &'a Expression<'a>,
        slot: &Slot,
    ) -> BTreeSet<Slot> {
        use literal_members::{local_function, lookup, replacements};
        let nodes = self.semantic.nodes();
        let Receivers { reads, descriptors } = receivers;
        let mut result = BTreeSet::new();
        if reads.is_empty()
            || !matches!(nodes.get_node(slot.0).kind(), AstKind::ObjectExpression(_))
        {
            return result;
        }
        let receiver = match nodes.get_node(id).kind() {
            AstKind::CallExpression(c) => c
                .arguments
                .get(2)
                .and_then(Argument::as_expression)
                .unwrap_or(source),
            _ => source,
        };
        let Some(root) = self.literal_id(receiver) else {
            return result;
        };
        let invoked = |access| matches!(nodes.parent_kind(access), AstKind::CallExpression(c) if c.callee.get_inner_expression().node_id()==access);
        let at = nodes.get_node(id).kind().span().start;
        let mut pending = vec![(source, slot.clone(), invoked(id))];
        let mut seen = BTreeSet::new();
        while let Some((target, member, called)) = pending.pop() {
            if !seen.insert((member.clone(), called)) {
                continue;
            }
            let mut functions = Vec::new();
            let mut defined = false;
            for definition in descriptors
                .get(&member)
                .into_iter()
                .flatten()
                .filter(|d| d.end <= at)
            {
                if definition.definite {
                    functions.clear();
                    defined = true;
                }
                functions.extend(definition.getter);
                if called {
                    functions.extend(definition.method);
                }
            }
            let key = &member.1;
            if !defined
                && let Some(value) = lookup(
                    self.semantic,
                    target,
                    vec![key.clone()],
                    PropertyKind::Get,
                    false,
                )
                && let Some(f) = local_function(self.semantic, value)
            {
                functions.push(f.node_id());
            }
            if called {
                let (mut values, replaced) = replacements(self.semantic, target, key);
                if !replaced && !defined {
                    values.extend(lookup(
                        self.semantic,
                        target,
                        vec![key.clone()],
                        PropertyKind::Init,
                        false,
                    ));
                }
                functions.extend(
                    values
                        .into_iter()
                        .filter_map(|v| local_function(self.semantic, v).map(|f| f.node_id())),
                );
            }
            for f in functions {
                for (key, access) in reads.get(&f).into_iter().flatten() {
                    let Some(key) = key else { continue };
                    if !self.reads_receiver(f, *access) {
                        continue;
                    }
                    let field = (root, key.clone());
                    result.insert(field.clone());
                    pending.push((receiver, field, invoked(*access)));
                }
            }
        }
        result
    }

    pub(super) fn index_copied_getters(
        &self,
        index: &mut Index,
        receivers: &Receivers,
        id: NodeId,
        root: NodeId,
        source: &'a Expression<'a>,
    ) {
        let nodes = self.semantic.nodes();
        if !receivers.reads.is_empty()
            && let AstKind::ObjectExpression(o) = nodes.get_node(root).kind()
        {
            let mut getters = o
                .properties
                .iter()
                .filter_map(|p| match p {
                    OxcObjectPropertyKind::ObjectProperty(p) if p.kind == PropertyKind::Get => {
                        p.key.static_name().map(|n| n.into_owned())
                    }
                    _ => None,
                })
                .collect::<BTreeSet<_>>();
            for ((object, key), entries) in &receivers.descriptors {
                if *object == root
                    && entries
                        .iter()
                        .any(|d| d.getter.is_some() && d.enumerable && d.end <= source.span().start)
                {
                    getters.insert(key.clone());
                }
            }
            for key in getters {
                for slot in self.receiver_slots(receivers, id, source, &(root, key.clone())) {
                    index
                        .copied_getters
                        .entry(slot)
                        .or_default()
                        .push((id, key.clone()));
                }
            }
        }
    }
}
