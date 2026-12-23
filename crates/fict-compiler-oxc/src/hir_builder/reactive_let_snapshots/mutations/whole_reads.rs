//! Reads of a container that take all of it.
//!
//! `options.title = props.title` stores a reactive value in a known slot, and `fields` follows
//! every read of that slot. `<Chart options={options} />`, `JSON.stringify(options)` and the
//! `return options` of a hook read the slot without naming it.
use super::*;

/// Where a use of a whole object sends it.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Destination {
    /// The object stays in code whose reads of single properties are followed.
    Followed,
    Returned,
    /// JSX, or code that may read any property.
    Used,
}

impl<'a> LetSnapshots<'_, 'a> {
    /// Whether a consumer takes the whole object in which a statement stores a reactive value, as
    /// `<Chart options={options} />` and the `return options` of a hook do.
    pub(super) fn whole_is_read(
        &self,
        container: &Container,
        keys: Option<&[String]>,
        hook: bool,
        sites: &BTreeSet<u32>,
    ) -> bool {
        let mut pending = Vec::new();
        self.reads_whole(container, keys, hook, sites, &mut pending)
            || self.follow_transfers(container.home, hook, pending)
    }

    /// The same for a container that got a value from another local at `start`.
    pub(in super::super) fn whole_consumer(
        &self,
        (symbol, keys): (SymbolId, Option<Vec<String>>),
        home: NodeId,
        hook: bool,
        start: u32,
        transfers: &mut Transfers,
    ) -> bool {
        let sites = BTreeSet::from([start]);
        self.container_for(symbol, home).is_some_and(|container| {
            self.reads_whole(&container, keys.as_deref(), hook, &sites, transfers)
        })
    }

    /// Finds these consumers, and leaves the locals that receive the object in `transfers`.
    fn reads_whole(
        &self,
        container: &Container,
        keys: Option<&[String]>,
        hook: bool,
        sites: &BTreeSet<u32>,
        transfers: &mut Transfers,
    ) -> bool {
        let nodes = self.semantic.nodes();
        let home = container.home;
        let mut objects: Vec<_> = sites
            .iter()
            .map(|&start| {
                let end = self.next_edit(container, keys, start);
                (container.names.clone(), start, end)
            })
            .collect();
        let mut copied = BTreeSet::new();
        while let Some((names, start, end)) = objects.pop() {
            for reference in names
                .iter()
                .flat_map(|&name| self.semantic.symbol_references(name))
                .filter(|reference| reference.is_read())
            {
                let node = reference.node_id();
                let position = nodes.get_node(node).kind().span().start;
                if owner(self.semantic, node) == Some(home) && !(start..end).contains(&position) {
                    continue;
                }
                // `const copy = { ...options }`
                if let (_, AstKind::SpreadElement(spread)) = outer(self.semantic, node)
                    && let literal = nodes.parent_id(spread.node_id())
                    && let Some(holders) = self.holders().get(&literal)
                {
                    if self.copies_slot(spread.node_id(), keys) && copied.insert(literal) {
                        let position = nodes.get_node(literal).kind().span().end;
                        objects.push((holders.iter().copied().collect(), position, u32::MAX));
                    }
                    continue;
                }
                if self.destination(node, keys, &mut BTreeSet::new()) != Destination::Followed
                    && self.is_consumer_read(node, home, hook, None, (start, end), transfers)
                {
                    return true;
                }
            }
        }
        false
    }

    /// Whether a spread stores one of `keys` in the literal that contains it.
    fn copies_slot(&self, spread: NodeId, keys: Option<&[String]>) -> bool {
        keys.is_none_or(|keys| {
            let mut keys = keys.iter();
            keys.any(|key| self.copied_slot(spread, key, true).is_some())
        })
    }

    /// Where the object at `node` goes as a whole.
    fn destination(
        &self,
        node: NodeId,
        keys: Option<&[String]>,
        seen: &mut BTreeSet<SymbolId>,
    ) -> Destination {
        let nodes = self.semantic.nodes();
        let mut node = node;
        loop {
            let (value, parent) = outer(self.semantic, node);
            node = match parent {
                AstKind::JSXExpressionContainer(_)
                | AstKind::JSXSpreadAttribute(_)
                | AstKind::NewExpression(_) => return Destination::Used,
                AstKind::ReturnStatement(_) => return Destination::Returned,
                AstKind::ExpressionStatement(statement)
                    if self.returned_by_arrow(statement.node_id()) =>
                {
                    return Destination::Returned;
                }
                AstKind::ObjectProperty(_)
                | AstKind::ObjectExpression(_)
                | AstKind::ArrayExpression(_)
                | AstKind::LogicalExpression(_) => parent.node_id(),
                AstKind::ConditionalExpression(e) if e.test.node_id() != value => parent.node_id(),
                AstKind::SpreadElement(_)
                    if !matches!(
                        nodes.parent_kind(parent.node_id()),
                        AstKind::CallExpression(_) | AstKind::NewExpression(_)
                    ) && self.copies_slot(parent.node_id(), keys) =>
                {
                    parent.node_id()
                }
                AstKind::CallExpression(call) if call.callee.node_id() != value => {
                    match self.argument_use(call, value, keys, seen) {
                        Destination::Returned => parent.node_id(),
                        destination => return destination,
                    }
                }
                _ => return Destination::Followed,
            };
        }
    }

    /// What a call does with the object that it receives as `argument`.
    fn argument_use(
        &self,
        call: &CallExpression<'a>,
        argument: NodeId,
        keys: Option<&[String]>,
        seen: &mut BTreeSet<SymbolId>,
    ) -> Destination {
        if let Some((global, method)) = global_method(self.semantic, self.aliases, call) {
            return match (global.as_str(), method.as_str()) {
                ("JSON", "stringify") | ("Object", "values" | "entries") => Destination::Used,
                ("Object", "assign" | "freeze" | "seal") => Destination::Returned,
                _ => Destination::Followed,
            };
        }
        let Some(function) = literal_members::callable(self.semantic, &call.callee) else {
            // `run.apply(null, values)` spreads the values over the parameters of `run`.
            let member = call.callee.get_member_expr();
            let applied = member.is_some_and(|member| {
                matches!(member.static_property_name(), Some("call" | "apply"))
                    && literal_members::callable(self.semantic, member.object()).is_some()
            });
            // A hook decides itself when it reads its options.
            let keeps = self.only_keeps_functions(call);
            return if self.is_unknown_call(call) && !keeps && !applied {
                Destination::Used
            } else {
                Destination::Followed
            };
        };
        let index = call.arguments.iter().position(|a| a.node_id() == argument);
        let parameter = invocation::synchronous(function)
            .zip(index)
            .and_then(|((parameters, _), index)| parameters.items.get(index));
        let symbol = parameter
            .and_then(|parameter| parameter.pattern.get_binding_identifier())
            .map(BindingIdentifier::symbol_id);
        let Some(symbol) = symbol.filter(|&symbol| seen.insert(symbol)) else {
            return Destination::Followed;
        };
        self.semantic
            .symbol_references(symbol)
            .map(|reference| self.destination(reference.node_id(), keys, seen))
            .max()
            .unwrap_or(Destination::Followed)
    }

    /// Whether a consumer reads the length of an array to which a statement adds an element. A
    /// statement that reads reactive values runs again, and `rows.push(props.id)` adds one every
    /// time.
    pub(super) fn growth_is_read(
        &self,
        edit: &Edit<'a>,
        container: &Container,
        hook: bool,
        sites: &BTreeSet<u32>,
    ) -> bool {
        let nodes = self.semantic.nodes();
        let AstKind::CallExpression(call) = nodes.get_node(edit.site).kind() else {
            return false;
        };
        let method = call
            .callee
            .get_member_expr()
            .and_then(MemberExpression::static_property_name);
        let runs_again = |site: &&u32| {
            let mut once = self.overwrites.once.iter();
            !once.any(|span| (span.start()..=span.end()).contains(*site))
        };
        let (Some("push" | "unshift" | "splice"), Some(root), Some(&start)) =
            (method, container.literal, sites.iter().find(runs_again))
        else {
            return false;
        };
        let length = "length".to_owned();
        let field = Storage::Field(root, fields::Property::Data(length.clone()));
        let home = container.home;
        self.follow_transfers(home, hook, vec![(field, start, None)])
            || container.names.iter().any(|&name| {
                let mut references = self.semantic.symbol_references(name);
                references.any(|reference| {
                    let node = reference.node_id();
                    let (value, parent) = outer(self.semantic, node);
                    // The function that receives the array was already followed.
                    let given = match parent {
                        AstKind::CallExpression(call) => call.callee.node_id() != value,
                        AstKind::NewExpression(call) => call.callee.node_id() != value,
                        AstKind::SpreadElement(_) => matches!(
                            nodes.parent_kind(parent.node_id()),
                            AstKind::CallExpression(_) | AstKind::NewExpression(_)
                        ),
                        _ => false,
                    };
                    // What setup copies has the length of the first run.
                    !given
                        && reference.is_read()
                        && self.observes(
                            node,
                            container.contents,
                            Some(std::slice::from_ref(&length)),
                        )
                        && !self.only_edits(node)
                        && self.is_consumer_read(
                            node,
                            home,
                            hook,
                            None,
                            (start, u32::MAX),
                            &mut Vec::new(),
                        )
                })
            })
    }
}
