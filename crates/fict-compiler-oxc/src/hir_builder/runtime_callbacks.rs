//! Resolve runtime contracts through intact import identities, never local names.

use super::*;
use crate::FrontendBinding;
use fict_hir::{ImportBinding, ImportedName};

/// A value produced by user code can hide reads in its methods and accessors.
fn opaque_receiver(semantic: &Semantic<'_>, symbol: SymbolId) -> bool {
    let AstKind::VariableDeclarator(d) = semantic.symbol_declaration(symbol).kind() else {
        return false;
    };
    match d.init.as_ref().map(Expression::get_inner_expression) {
        Some(Expression::CallExpression(_)) => true,
        Some(Expression::NewExpression(e)) => {
            static_alias_source_path(semantic.scoping(), &e.callee)
                .and_then(|p| p.binding_root())
                .is_some()
        }
        _ => false,
    }
}

// A class expression creates a constructor. Its instance field expressions
// do not execute until that constructor is used.
fn deferred_field(
    semantic: &Semantic<'_>,
    aliases: &StaticHookAliases,
    id: oxc::syntax::node::NodeId,
) -> bool {
    let deferred = &aliases.unexecuted_class_initializer_spans;
    if deferred.is_empty() {
        return false;
    }
    let nodes = semantic.nodes();
    std::iter::once(nodes.get_node(id).kind())
        .chain(nodes.ancestor_kinds(id))
        .take_while(|kind| {
            !matches!(
                kind,
                AstKind::Function(_) | AstKind::ArrowFunctionExpression(_)
            )
        })
        .any(|kind| {
            let span = kind.span();
            deferred.contains(&(span.start, span.end))
        })
}

pub(super) struct RuntimeImports(BTreeMap<SymbolId, ImportBinding>);

impl RuntimeImports {
    pub(super) fn new(bindings: &[FrontendBinding]) -> Self {
        Self(
            bindings
                .iter()
                .filter(|binding| binding.is_runtime)
                .filter_map(|binding| {
                    Some((
                        SymbolId::from_usize(binding.id.as_usize()),
                        binding.import.clone()?,
                    ))
                })
                .collect(),
        )
    }

    pub(super) fn resource_handles(&self) -> impl Iterator<Item = StaticAliasPath> + '_ {
        self.0.iter().flat_map(|(symbol, import)| {
            let root = StaticAliasPath::root(*symbol);
            let direct =
                (import.reactive == Some(ImportedReactiveKind::Resource)).then(|| root.clone());
            direct
                .into_iter()
                .chain(import.reactive_members.iter().filter_map(move |member| {
                    if member.kind != ImportedReactiveKind::Resource {
                        return None;
                    }
                    let mut path = root.clone();
                    path.properties.extend(member.path.iter().cloned());
                    Some(path)
                }))
        })
    }

    pub(super) fn is_reactive_value(&self, path: &StaticAliasPath) -> bool {
        let Some(import) = path.binding_root().and_then(|root| self.0.get(&root)) else {
            return false;
        };
        import
            .reactive
            .or_else(|| {
                import
                    .resolve_reactive_member_path(&path.properties)
                    .map(|member| member.kind)
            })
            .is_some_and(|kind| {
                !matches!(
                    kind,
                    ImportedReactiveKind::Resource | ImportedReactiveKind::Reader
                )
            })
    }

    pub(super) fn is_reader(&self, path: &StaticAliasPath) -> bool {
        if path.element_wildcard {
            return false;
        }
        let Some(import) = path.binding_root().and_then(|root| self.0.get(&root)) else {
            return false;
        };
        if path.properties.is_empty() {
            return import.reactive == Some(ImportedReactiveKind::Reader);
        }
        import
            .resolve_reactive_member_path(&path.properties)
            .is_some_and(|member| {
                member.kind == ImportedReactiveKind::Reader
                    && member.accessor_depth == path.properties.len()
            })
    }

    /// Setup needs a confirmed reader. Missing-dependency advice also needs to
    /// rule out a hidden read. Both follow the same synchronous call edges.
    pub(super) fn mark_reader_calls(
        &self,
        builder: &Builder<'_, '_>,
        aliases: &StaticHookAliases,
        calls: &mut [CallFact],
    ) -> BTreeSet<FunctionId> {
        let reader = ImportedReactiveKind::Reader;
        let advisories = calls.iter().any(|call| {
            matches!(
                builder.reactive_callback_kind(call),
                Some(FictMacroKind::Effect | FictMacroKind::Memo)
            )
        });
        if !advisories
            && !self.0.values().any(|import| {
                import.reactive == Some(reader)
                    || import
                        .reactive_members
                        .iter()
                        .any(|member| member.kind == reader)
            })
        {
            return BTreeSet::new();
        }
        let semantic = builder.semantic;
        let scoping = semantic.scoping();
        let wrappers: BTreeMap<_, _> = builder
            .function_facts
            .iter()
            .filter_map(|function| {
                let binding = function.binding?;
                (!function.flags.is_async
                    && !function.flags.is_generator
                    && !scoping.symbol_is_mutated(binding))
                .then_some((binding, function.id))
            })
            .collect();
        let mut callers = BTreeMap::<FunctionId, Vec<(usize, bool)>>::new();
        let mut confirmed = Vec::new();
        let mut possible = BTreeSet::new();
        if advisories {
            self.collect_possible_getters(builder, aliases, &mut possible);
        }
        for (index, fact) in calls.iter_mut().enumerate() {
            let AstKind::CallExpression(call) = semantic.nodes().get_node(fact.node).kind() else {
                continue;
            };
            if deferred_field(semantic, aliases, fact.node) {
                continue;
            }
            let Some(raw) = static_alias_source_path(scoping, &call.callee) else {
                if advisories && !is_promise_continuation(call) {
                    possible.insert(fact.owner);
                }
                continue;
            };
            let path = aliases.resolve(&raw);
            let Some(root) = path.binding_root() else {
                if advisories
                    && path.properties.is_empty()
                    && implicit_reads::pure_global_call(scoping, &call.callee).is_none()
                {
                    possible.insert(fact.owner);
                }
                continue;
            };
            if path.element_wildcard {
                possible.insert(fact.owner);
            } else if path.properties.is_empty()
                && let Some(&target) = wrappers.get(&root)
            {
                callers.entry(target).or_default().push((index, true));
            } else if self.is_reader(&path) {
                fact.runs_imported_reader = true;
                confirmed.push(fact.owner);
            } else if advisories {
                // Early v3 publishers also omitted object members. A module
                // namespace is known, but its exported records need their own facts.
                if let Some(import) = self.0.get(&root) {
                    if !is_fict_runtime_source(&import.source)
                        && (!builder
                            .import_metadata
                            .reader_sources
                            .contains(&import.source)
                            || !aliases.path_is_intact(&path)
                            || path.properties.split_last().is_some_and(|(_, receiver)| {
                                !(receiver.is_empty()
                                    && matches!(import.imported, ImportedName::Namespace))
                                    && !import.has_reactive_members_below(receiver)
                            }))
                    {
                        possible.insert(fact.owner);
                    }
                } else if let Some(span) = literal_members::callable_span(semantic, &call.callee)
                    && let Some(&target) = builder.function_by_span.get(&(span.start, span.end))
                {
                    // A literal method is an advisory edge only. Its return value
                    // may already be a live derivation in this module.
                    callers.entry(target).or_default().push((index, false));
                } else if (path.properties.is_empty()
                    && !matches!(semantic.symbol_declaration(root).kind(), AstKind::Function(f) if f.generator))
                    || opaque_receiver(semantic, root)
                {
                    possible.insert(fact.owner);
                }
            }
        }
        while let Some(target) = confirmed.pop() {
            possible.insert(target);
            let function = &builder.function_facts[target.as_usize()];
            if !function.returns.iter().any(|ret| ret.value.is_some()) {
                continue;
            }
            for (index, propagate) in callers.remove(&target).into_iter().flatten() {
                let call = &mut calls[index];
                if propagate {
                    call.runs_imported_reader = true;
                    confirmed.push(call.owner);
                } else {
                    possible.insert(call.owner);
                }
            }
        }
        if advisories {
            let mut pending: Vec<_> = possible.iter().copied().collect();
            while let Some(target) = pending.pop() {
                for (index, _) in callers.remove(&target).into_iter().flatten() {
                    if possible.insert(calls[index].owner) {
                        pending.push(calls[index].owner);
                    }
                }
            }
        }
        possible
    }

    fn collect_possible_getters(
        &self,
        builder: &Builder<'_, '_>,
        aliases: &StaticHookAliases,
        possible: &mut BTreeSet<FunctionId>,
    ) {
        let semantic = builder.semantic;
        let nodes = semantic.nodes();
        let has_getters = nodes
            .iter()
            .any(|n| matches!(n.kind(), AstKind::ObjectProperty(p) if p.kind == PropertyKind::Get));
        for node in nodes.iter() {
            let (object, key) = match node.kind() {
                AstKind::StaticMemberExpression(m) => {
                    (&m.object, Some(m.property.name.to_string()))
                }
                AstKind::ComputedMemberExpression(m) => (
                    &m.object,
                    static_from_entries_key_name(literal_members::stored(semantic, &m.expression)),
                ),
                _ => continue,
            };
            let span = node.kind().span();
            // A callee is checked against its full path by mark_reader_calls.
            match nodes.parent_kind(node.id()) {
                AstKind::CallExpression(c) if c.callee.span() == span => continue,
                AstKind::StaticMemberExpression(m) if m.object.span() == span => continue,
                AstKind::ComputedMemberExpression(m) if m.object.span() == span => continue,
                _ => {}
            }
            if deferred_field(semantic, aliases, node.id()) {
                continue;
            }
            let Some(key) = key else {
                possible.insert(builder.function_owner_for_span(source_span(span)));
                continue;
            };
            let opaque = static_alias_source_path(semantic.scoping(), object)
                .map(|p| aliases.resolve(&p))
                .is_some_and(|p| {
                    let Some(root) = p.binding_root() else {
                        return false;
                    };
                    let Some(import) = self.0.get(&root) else {
                        return opaque_receiver(semantic, root);
                    };
                    !is_fict_runtime_source(&import.source)
                        && !(p.properties.is_empty()
                            && matches!(import.imported, ImportedName::Namespace))
                        && !(self.is_reader(&p) && matches!(key.as_str(), "name" | "length"))
                });
            if opaque
                || has_getters
                    && literal_members::lookup(
                        semantic,
                        object,
                        vec![key],
                        PropertyKind::Get,
                        false,
                    )
                    .is_some()
            {
                possible.insert(builder.function_owner_for_span(source_span(span)));
            }
        }
    }

    pub(super) fn resolve(
        &self,
        scoping: &Scoping,
        aliases: &StaticHookAliases,
        callee: &Expression<'_>,
    ) -> Option<(&str, String)> {
        let raw = static_alias_source_path(scoping, callee)?;
        self.resolve_path(scoping, aliases, raw)
    }

    pub(super) fn resolve_path(
        &self,
        scoping: &Scoping,
        aliases: &StaticHookAliases,
        raw: StaticAliasPath,
    ) -> Option<(&str, String)> {
        let path = aliases.resolve(&raw);
        let import = self.0.get(&path.binding_root()?)?;
        // ESM namespace exports cannot be overwritten by calling a method on the
        // namespace. Unknown-call analysis may conservatively invalidate the
        // receiver, but it cannot change a Fict export or an immutable alias of it.
        // An ordinary object property holding that function remains mutable.
        let frozen_namespace_reference = matches!(import.imported, ImportedName::Namespace)
            && raw.binding_root().is_some_and(|root| {
                !scoping.symbol_is_mutated(root)
                    && (raw.properties.is_empty()
                        || aliases.resolve(&StaticAliasPath::root(root))
                            == StaticAliasPath::root(path.binding_root().unwrap()))
            });
        if path.element_wildcard
            || (!frozen_namespace_reference
                && (!aliases.path_is_intact(&raw) || !aliases.path_is_intact(&path)))
        {
            return None;
        }

        let name = match (&import.imported, path.properties.as_slice()) {
            (ImportedName::Named(name), []) => name,
            (ImportedName::Namespace, [name]) => name,
            _ => return None,
        };
        Some((&import.source, name.clone()))
    }

    /// Whether `callee` is `useContext`, which reads the value of a Provider. It keeps nothing for
    /// the component, unlike a hook.
    pub(super) fn is_context_read(
        &self,
        scoping: &Scoping,
        aliases: &StaticHookAliases,
        callee: &Expression<'_>,
    ) -> bool {
        self.resolve(scoping, aliases, callee)
            .is_some_and(|(source, name)| {
                name == "useContext"
                    && matches!(
                        source,
                        "fict" | "fict/advanced" | "@fictjs/runtime" | "@fictjs/runtime/advanced"
                    )
            })
    }

    pub(super) fn host(
        &self,
        scoping: &Scoping,
        aliases: &StaticHookAliases,
        callee: &Expression<'_>,
    ) -> Option<RuntimeCallbackHost> {
        let (source, name) = self.resolve(scoping, aliases, callee)?;
        if !matches!(
            source,
            "fict"
                | "fict/advanced"
                | "fict/internal"
                | "@fictjs/runtime"
                | "@fictjs/runtime/advanced"
                | "@fictjs/runtime/internal"
        ) {
            return None;
        }
        match name.as_str() {
            "createAsyncMemo" => Some(RuntimeCallbackHost::AsyncComputation),
            "createSelector" => Some(RuntimeCallbackHost::Selector),
            "render" | "hydrate" => Some(RuntimeCallbackHost::Render),
            "untrack" => Some(RuntimeCallbackHost::Snapshot),
            "createEffect" | "createMemo" | "createRenderEffect" | "prop" | "useDeferredValue" => {
                Some(RuntimeCallbackHost::Computation)
            }
            "mergeProps" => Some(RuntimeCallbackHost::Props),
            "createPortal" => Some(RuntimeCallbackHost::Portal),
            "batch" | "startTransition" | "runInScope" | "onMount" | "onCleanup" | "onDestroy" => {
                Some(RuntimeCallbackHost::Managed)
            }
            _ => None,
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum RuntimeCallbackHost {
    Snapshot,
    Managed,
    Computation,
    AsyncComputation,
    Render,
    Selector,
    SelectorKey,
    ResourceRead,
    Props,
    Signal,
    /// Renders its callback inside a render effect owned by the caller's root.
    /// The target is read once, so reactive values are not accepted as arguments.
    Portal,
}

impl ReactiveEscapeCollector<'_, '_, '_> {
    pub(super) fn runtime_callbacks_are_synchronous(
        &self,
        arguments: &[EscapeArgument<'_, '_>],
    ) -> bool {
        arguments.iter().all(|argument| {
            self.callback_captures(*argument).is_empty()
                || (!argument.spread
                    && self
                        .callback_timing(argument.expression)
                        .is_some_and(|timing| !timing.may_suspend && !timing.may_return_iterator))
        })
    }

    pub(super) fn selector_source_is_owned(&self, source: EscapeArgument<'_, '_>) -> bool {
        if source.spread {
            return false;
        }
        self.direct_state_symbol(source).is_some()
            || self
                .callback_timing(source.expression)
                .is_some_and(|timing| !timing.may_suspend && !timing.may_return_iterator)
    }

    pub(super) fn selector_callbacks_are_owned(
        &self,
        arguments: &[EscapeArgument<'_, '_>],
    ) -> bool {
        if !arguments
            .first()
            .is_some_and(|source| self.selector_source_is_owned(*source))
        {
            return false;
        }
        // The source owns a tracked computation. Equality runs only when the source
        // changes or a key is read; an independent reactive capture has no such guarantee.
        arguments.iter().skip(1).all(|argument| {
            !argument.spread
                && self.reactive_references(*argument).is_empty()
                && self.callback_captures(*argument).is_empty()
        })
    }
}
