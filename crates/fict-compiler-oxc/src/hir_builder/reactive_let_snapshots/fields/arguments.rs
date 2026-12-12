//! Follow a local call's selected fields back to its actual container.
//! Keep the caller as the read site so later writes cannot change which
//! snapshot was observed by a helper declared elsewhere.

use super::*;

impl<'a> LetSnapshots<'_, 'a> {
    pub(super) fn index_inputs(
        &self,
        index: &mut Index<'a>,
        receivers: &receivers::Receivers,
        call: &'a CallExpression<'a>,
    ) {
        let nodes = self.semantic.nodes();
        let site = call.node_id.get();
        invocation::expanded_inputs(self.semantic, self.aliases, call, |callee, args| {
            for (i, inputs) in args.iter().enumerate() {
                if !self.uses_argument(callee, i) {
                    continue;
                }
                let parameters = self.input_symbols(callee, i);
                for &source in inputs {
                    let uses = index.elements.entry(source.node_id()).or_default();
                    uses.push((site, Use::Value));
                    uses.extend(parameters.iter().map(|&s| (site, Use::Binding(s))));
                    if let Some((target, key)) =
                        literal_members::invoked_slot(self.semantic, source)
                    {
                        for &s in &parameters {
                            self.index_array(
                                index,
                                target,
                                &key,
                                source.node_id(),
                                (site, Use::Binding(s)),
                            );
                        }
                    }
                    let Some(root) = self.literal_id(source) else {
                        continue;
                    };
                    for (key, id, returned) in self.argument_fields(callee, i, site) {
                        let slot = (root, key);
                        let array =
                            matches!(nodes.get_node(root).kind(), AstKind::ArrayExpression(_));
                        let fields = self.receiver_slots(receivers, id, source, &slot);
                        for usage in [Use::Argument(id)]
                            .into_iter()
                            .chain(returned.then_some(Use::Value))
                        {
                            if array {
                                self.index_array(index, source, &slot.1, id, (site, usage));
                            }
                            for field in fields.iter().chain([&slot]) {
                                index
                                    .reads
                                    .entry(field.clone())
                                    .or_default()
                                    .push((site, usage));
                            }
                        }
                        if array
                            && returned
                            && let AstKind::CallExpression(c) = nodes.parent_kind(id)
                            && c.callee.get_inner_expression().node_id() == id
                        {
                            self.index_aggregate(index, c, Some((source, site)));
                        }
                    }
                }
            }
            if let Some(function) = literal_members::callable(self.semantic, callee) {
                index
                    .calls
                    .entry(function.node_id())
                    .or_default()
                    .push(ProjectedCall { call, args });
            }
        });
    }

    // A read discarded inside a helper does not taint its result. Follow
    // local copies and closure uses without treating creation as invocation.
    fn reaches_result(&self, start: NodeId, home: NodeId) -> bool {
        let nodes = self.semantic.nodes();
        let mut pending = vec![start];
        let mut seen = BTreeSet::new();
        let references = |symbol| {
            self.semantic
                .symbol_references(symbol)
                .filter(|r| r.is_read())
                .map(|r| r.node_id())
        };
        while let Some(id) = pending.pop() {
            if !seen.insert(id) || id == home {
                continue;
            }
            let parent = nodes.parent_id(id);
            match nodes.get_node(parent).kind() {
                AstKind::CallExpression(c) if self.is_untrack(c) => continue,
                AstKind::UnaryExpression(u) if u.operator == OxcUnaryOperator::Void => continue,
                AstKind::VariableDeclarator(d) => {
                    for id in d.id.get_binding_identifiers() {
                        pending.extend(references(id.symbol_id()));
                    }
                }
                AstKind::AssignmentExpression(a)
                    if a.right
                        .span()
                        .contains_inclusive(nodes.get_node(id).kind().span()) =>
                {
                    if let Some(target) = direct_assignment_target_identifier(&a.left)
                        && let Some(symbol) = identifier_symbol(self.semantic.scoping(), target)
                    {
                        pending.extend(references(symbol));
                    }
                    pending.push(parent);
                }
                AstKind::ReturnStatement(_) | AstKind::ExpressionStatement(_) => {
                    let Some(f) = owner(self.semantic, id) else {
                        continue;
                    };
                    let function = nodes.get_node(f).kind();
                    if matches!(
                        nodes.get_node(parent).kind(),
                        AstKind::ExpressionStatement(_)
                    ) && !matches!(function,AstKind::ArrowFunctionExpression(a) if a.expression)
                    {
                        continue;
                    }
                    if f == home {
                        return true;
                    }
                    if let AstKind::Function(f) = function
                        && f.is_declaration()
                        && let Some(id) = &f.id
                    {
                        pending.extend(references(id.symbol_id()));
                    } else {
                        pending.push(f);
                    }
                }
                AstKind::Program(_) | AstKind::FunctionBody(_) => {}
                AstKind::IfStatement(_) | AstKind::SwitchStatement(_) => return true,
                _ => pending.push(parent),
            }
        }
        false
    }

    fn argument_fields(
        &self,
        callee: &'a Expression<'a>,
        position: usize,
        site: NodeId,
    ) -> BTreeSet<(String, NodeId, bool)> {
        let nodes = self.semantic.nodes();
        let parameter = |f: &'a Expression<'a>, i: usize| {
            let function = literal_members::callable(self.semantic, f)?;
            invocation::synchronous(function)?
                .0
                .items
                .get(i)
                .map(|p| &p.pattern)
        };
        let mut pending = Vec::from_iter(parameter(callee, position));
        let mut seen = BTreeSet::new();
        let mut reads = BTreeSet::new();
        while let Some(pattern) = pending.pop() {
            for binding in pattern.get_binding_identifiers() {
                let symbol = binding.symbol_id();
                if !seen.insert(symbol) {
                    continue;
                }
                let path = literal_members::binding_path(pattern, symbol).unwrap_or_default();
                for r in self
                    .semantic
                    .symbol_references(symbol)
                    .filter(|r| r.is_read())
                {
                    let id = r.node_id();
                    let returned = owner(self.semantic, pattern.node_id())
                        .is_none_or(|home| self.reaches_result(id, home));
                    if let Some(key) = path.first() {
                        reads.insert((key.clone(), id, returned));
                        continue;
                    }
                    let mut access = nodes.parent_id(id);
                    match nodes.get_node(access).kind() {
                        AstKind::VariableDeclarator(d)
                            if d.init.as_ref().is_some_and(|e| e.node_id() == id) =>
                        {
                            pending.push(&d.id);
                            continue;
                        }
                        AstKind::CallExpression(c) => {
                            if let Some((source, key)) =
                                literal_members::reflected(self.semantic, c)
                                && source.node_id() == id
                            {
                                reads.insert((key, access, returned));
                            } else if let Some(i) = c.arguments.iter().position(|arg| {
                                arg.as_expression().is_some_and(|e| e.node_id() == id)
                            }) && let Some(arg) = parameter(&c.callee, i)
                            {
                                pending.push(arg);
                            }
                            continue;
                        }
                        AstKind::ReturnStatement(_) | AstKind::ExpressionStatement(_) => {
                            access = nodes.parent_id(site);
                            if let AstKind::VariableDeclarator(d) = nodes.get_node(access).kind() {
                                pending.push(&d.id);
                                continue;
                            }
                        }
                        _ => {}
                    }
                    let key = match nodes.get_node(access).kind() {
                        AstKind::StaticMemberExpression(m) => Some(m.property.name.to_string()),
                        AstKind::ComputedMemberExpression(m)
                            if m.object.node_id() == id || m.object.node_id() == site =>
                        {
                            static_from_entries_key_name(literal_members::stored(
                                self.semantic,
                                &m.expression,
                            ))
                        }
                        _ => None,
                    };
                    if let Some(key) = key
                        && !matches!(nodes.parent_kind(access),AstKind::AssignmentExpression(a) if a.left.span()==nodes.get_node(access).kind().span() && a.operator==OxcAssignmentOperator::Assign)
                    {
                        reads.insert((key, access, returned));
                    }
                }
            }
        }
        reads
    }
}
