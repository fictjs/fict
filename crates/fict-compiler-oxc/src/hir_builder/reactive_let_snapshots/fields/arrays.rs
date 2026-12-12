//! An array value can move between slots. Join writes and reads by the
//! original value node in the same sparse replay used for call arguments.

use super::*;
use literal_members::{array_index, array_writes, stored};

impl<'a> LetSnapshots<'_, 'a> {
    fn array_method_intact(&self, c: &CallExpression<'a>) -> bool {
        invocation::intact_array_prototypes(self.aliases)
            && static_alias_source_path(self.semantic.scoping(), &c.callee).is_none_or(|p| {
                self.aliases.path_is_intact(&p) && !self.aliases.aliases.contains_key(&p)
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
        destructured: Option<SymbolId>,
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
            index
                .elements
                .entry(value)
                .or_default()
                .push((id, destructured));
        }
    }
}
