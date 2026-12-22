//! An array value can move between slots. Join writes and reads by the
//! original value node in the same sparse replay used for call arguments.

use super::*;
use literal_members::{array_index, array_writes, stored};

impl<'a> LetSnapshots<'_, 'a> {
    pub(in crate::hir_builder::reactive_let_snapshots) fn array_method_intact(
        &self,
        c: &CallExpression<'a>,
    ) -> bool {
        invocation::intact_array_prototypes(self.aliases)
            && c.callee.get_member_expr().is_some_and(|m| {
                let Some(key) = m.static_property_name() else {
                    return false;
                };
                // A later escape of the receiver cannot replace the method
                // that has already executed. Check reaching writes only.
                literal_members::replacements(self.semantic, m.object(), key)
                    .0
                    .is_empty()
            })
    }

    pub(super) fn array_edits(
        &self,
        c: &'a CallExpression<'a>,
    ) -> Option<(&'a Expression<'a>, Vec<Update<'a>>)> {
        let member = c.callee.get_member_expr()?;
        let (skip, take) = match member.static_property_name()? {
            "push" | "unshift" => (0, usize::MAX),
            "fill" => (0, 1),
            "splice" => (2, usize::MAX),
            _ => return None,
        };
        let target = member.object();
        if !matches!(
            stored(self.semantic, target),
            Expression::ArrayExpression(_)
        ) || !self.array_method_intact(c)
        {
            return None;
        }
        let values = c
            .arguments
            .iter()
            .skip(skip)
            .take(take)
            .filter_map(Argument::as_expression)
            .map(|value| Update {
                key: Property::Element(value.node_id()),
                value,
                protected: false,
            })
            .collect();
        Some((target, values))
    }

    // A static callback with no use of a parameter cannot observe that
    // argument. Unknown callables and nontrivial patterns stay conservative.
    pub(super) fn uses_argument(&self, callback: &Expression<'a>, position: usize) -> bool {
        let params = match literal_members::callable(self.semantic, callback) {
            Some(AstKind::ArrowFunctionExpression(f)) => &f.params,
            Some(AstKind::Function(f)) => {
                let scoping = self.semantic.scoping();
                if scoping
                    .root_unresolved_references()
                    .get("arguments")
                    .is_some_and(|ids| {
                        ids.iter().any(|id| {
                            f.span.contains_inclusive(
                                self.semantic.reference_span(scoping.get_reference(*id)),
                            )
                        })
                    })
                {
                    return true;
                }
                &f.params
            }
            _ => return true,
        };
        let Some(p) = params.items.get(position) else {
            let Some(rest) = &params.rest else {
                return false;
            };
            let Some(binding) = rest.rest.argument.get_binding_identifier() else {
                return true;
            };
            let index = position - params.items.len();
            return self
                .semantic
                .symbol_references(binding.symbol_id())
                .any(|r| match self.semantic.nodes().parent_kind(r.node_id()) {
                    AstKind::ComputedMemberExpression(m) if m.object.node_id() == r.node_id() => {
                        static_from_entries_key_name(stored(self.semantic, &m.expression))
                            .is_none_or(|key| array_index(&key) == Some(index))
                    }
                    AstKind::StaticMemberExpression(m) if m.property.name == "length" => false,
                    _ => true,
                });
        };
        p.initializer.is_some()
            || p.pattern.get_binding_identifier().is_none_or(|id| {
                self.semantic
                    .symbol_references(id.symbol_id())
                    .any(|r| r.is_read())
            })
    }

    pub(in crate::hir_builder::reactive_let_snapshots) fn input_symbols(
        &self,
        callback: &Expression<'a>,
        position: usize,
    ) -> Vec<SymbolId> {
        let Some((params, _)) =
            literal_members::callable(self.semantic, callback).and_then(invocation::synchronous)
        else {
            return vec![];
        };
        if let Some(p) = params.items.get(position) {
            p.pattern
                .get_binding_identifiers()
                .into_iter()
                .map(|id| id.symbol_id())
                .collect()
        } else if let Some(rest) = &params.rest
            && self.uses_argument(callback, position)
        {
            rest.rest
                .argument
                .get_binding_identifiers()
                .into_iter()
                .map(|id| id.symbol_id())
                .collect()
        } else {
            vec![]
        }
    }

    pub(super) fn index_aggregate(
        &self,
        index: &mut Index,
        c: &'a CallExpression<'a>,
        argument: Option<(&'a Expression<'a>, NodeId)>,
    ) {
        let global = |name, method| {
            resolves_to_intact_global_method(
                self.semantic.scoping(),
                self.aliases,
                &c.callee,
                name,
                method,
            )
        };
        let arg = |i: usize| c.arguments.get(i)?.as_expression();
        let (source, method) = if let Some(member) = c.callee.get_member_expr()
            && let Some(key) = member.static_property_name()
            && (invocation::ARRAY_CALLBACK_METHODS.contains(&key)
                || matches!(
                    key,
                    "slice"
                        | "concat"
                        | "flat"
                        | "toReversed"
                        | "join"
                        | "toString"
                        | "toLocaleString"
                        | "includes"
                        | "indexOf"
                        | "lastIndexOf"
                        | "entries"
                        | "values"
                ))
            && self.array_method_intact(c)
        {
            (member.object(), key)
        } else if let Some(source) = arg(0)
            && global("Array", "from")
        {
            (source, "from")
        } else if let Some(source) = arg(0)
            && (global("JSON", "stringify")
                || matches!(c.callee.get_identifier_reference(),Some(id) if id.name=="String" && identifier_symbol(self.semantic.scoping(),id).is_none()))
        {
            (source, "serialize")
        } else {
            return;
        };
        let id = c.node_id.get();
        let (source, read) = argument.unwrap_or((source, id));
        let Some(state) = array_writes(self.semantic, source) else {
            return;
        };
        // A discarded result can still write a binding or another
        // container during iteration. Transfer only the element parameter.
        if let Some(i) = implicit_reads::callback_index(self.semantic, self.aliases, c)
            && let Some(callback) = arg(i)
        {
            let reduce = matches!(method, "reduce" | "reduceRight");
            let seed = if reduce && c.arguments.len() == 1 {
                if method == "reduce" {
                    state.slots.keys().next()
                } else {
                    state.slots.keys().next_back()
                }
            } else {
                None
            };
            let elements = self.input_symbols(callback, usize::from(reduce));
            let accumulator = if seed.is_some() || method == "toSorted" {
                self.input_symbols(callback, if reduce { 0 } else { 1 })
            } else {
                vec![]
            };
            for (i, values) in &state.slots {
                let ids = if Some(i) == seed {
                    &accumulator
                } else {
                    &elements
                };
                for value in values.iter().flatten() {
                    let uses = index.elements.entry(value.node_id()).or_default();
                    uses.extend(ids.iter().map(|&symbol| (read, Use::Binding(symbol))));
                    if method == "toSorted" {
                        uses.extend(
                            accumulator
                                .iter()
                                .map(|&symbol| (read, Use::Binding(symbol))),
                        );
                    }
                }
            }
        }
        let (result_index, length_only) = match self.semantic.nodes().parent_kind(id) {
            AstKind::ComputedMemberExpression(m) if m.object.node_id() == id => {
                let key = static_from_entries_key_name(stored(self.semantic, &m.expression));
                (
                    key.as_deref().and_then(array_index),
                    key.as_deref() == Some("length"),
                )
            }
            AstKind::StaticMemberExpression(m) if m.object.node_id() == id => {
                (None, m.property.name == "length")
            }
            _ => (None, false),
        };
        let mut selected = result_index;
        if matches!(
            method,
            "map"
                | "flatMap"
                | "from"
                | "filter"
                | "some"
                | "every"
                | "findIndex"
                | "findLastIndex"
        ) && let Some(callback) = arg(usize::from(method == "from"))
        {
            let all = method != "from" && self.uses_argument(callback, 2);
            if all {
                selected = None;
            } else if !self.uses_argument(callback, 0) && (method != "filter" || length_only) {
                return;
            }
        }
        // Maps and slices preserve positional information. A filter or a
        // reduction may combine several different indices into the result.
        let mut from = 0;
        let mut end = state.len;
        if method == "slice" {
            let bound = |i| match c.arguments.get(i) {
                None => Some(if i == 0 { 0 } else { state.len }),
                Some(_) => {
                    let n = StaticHookAliasCollector::static_array_integer(stored(
                        self.semantic,
                        arg(i)?,
                    ))?;
                    Some(if n < 0 {
                        state.len.saturating_sub(n.unsigned_abs() as usize)
                    } else {
                        state.len.min(n as usize)
                    })
                }
            };
            if let Some(start) = bound(0) {
                from = start;
            } else {
                selected = None;
            }
            end = bound(1).unwrap_or(end);
        }
        match method {
            "toReversed" => {
                if let Some(i) = selected {
                    if i >= state.len {
                        return;
                    }
                    selected = Some(state.len - 1 - i);
                }
            }
            "map" | "slice" | "from" | "concat" => {}
            _ => selected = None,
        }
        if length_only
            && matches!(
                method,
                "map" | "from" | "slice" | "concat" | "toReversed" | "toSorted"
            )
        {
            return;
        }
        if let Some(i) = selected {
            from = from.saturating_add(i);
            end = end.min(from.saturating_add(1));
        }
        if from >= end {
            return;
        }
        let values = state
            .slots
            .range(from..end)
            .flat_map(|(_, items)| items.iter().flatten())
            .map(|v| v.node_id())
            .collect::<BTreeSet<_>>();
        for value in values {
            index
                .elements
                .entry(value)
                .or_default()
                .push((read, Use::Value));
        }
    }

    pub(super) fn index_array_copy(&self, index: &mut Index, source: &Expression<'a>, id: NodeId) {
        if let Some(state) = array_writes(self.semantic, source) {
            for (i, values) in state.slots {
                for value in values.into_iter().flatten() {
                    index
                        .element_copies
                        .entry(value.node_id())
                        .or_default()
                        .push((id, i.to_string()));
                }
            }
        }
    }

    pub(super) fn index_array(
        &self,
        index: &mut Index,
        source: &Expression<'a>,
        key: &str,
        id: NodeId,
        read: (NodeId, Use),
    ) {
        let position = array_index(key);
        let method = match self.semantic.nodes().parent_kind(id) {
            AstKind::CallExpression(c)
                if c.callee.get_inner_expression().node_id() == id
                    && matches!(key, "at" | "shift" | "pop" | "splice")
                    && self.array_method_intact(c) =>
            {
                Some(c)
            }
            _ => None,
        };
        if position.is_none() && method.is_none() {
            return;
        }
        let source = if source.get_member_expr().is_some() {
            literal_members::lookup(self.semantic, source, Vec::new(), PropertyKind::Init, false)
                .unwrap_or(source)
        } else {
            source
        };
        let Some(state) = array_writes(self.semantic, source) else {
            return;
        };
        let mut selected = BTreeSet::new();
        let mut include = |i: usize| {
            for value in state.slots.get(&i).into_iter().flatten().flatten() {
                selected.insert(value.node_id());
            }
        };
        if let Some(i) = position {
            include(i);
        } else if let Some(c) = method {
            let number = |i: usize, default: i64| match c.arguments.get(i) {
                None => Some(default),
                Some(arg) => StaticHookAliasCollector::static_array_integer(stored(
                    self.semantic,
                    arg.as_expression()?,
                )),
            };
            for len in state.widths.iter().copied().chain([state.len]) {
                let start = match key {
                    "shift" => Some(0),
                    "pop" => Some(-1),
                    _ => number(0, 0),
                };
                let Some(start) = start else {
                    for &i in state.slots.keys() {
                        include(i);
                    }
                    break;
                };
                let from = if start < 0 { len as i64 + start } else { start };
                if key == "splice" && !c.arguments.is_empty() {
                    let from = from.max(0) as usize;
                    let count = number(1, len as i64).unwrap_or(len as i64).max(0) as usize;
                    for (&i, _) in state.slots.range(from..from.saturating_add(count)) {
                        include(i);
                    }
                } else if key != "splice" && from >= 0 && (from as usize) < len {
                    include(from as usize);
                }
            }
        }
        for value in selected {
            index.elements.entry(value).or_default().push(read);
        }
    }
}
