//! Resolve runtime contracts through intact import identities, never local names.

use super::*;
use crate::FrontendBinding;
use fict_hir::{ImportBinding, ImportedName};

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

    /// A wrapper runs the reads of its synchronous callees. Follow actual calls,
    /// never a reference passed as a callback or held in a deferred closure.
    pub(super) fn mark_reader_calls(
        &self,
        semantic: &Semantic<'_>,
        aliases: &StaticHookAliases,
        functions: &[FunctionFact],
        calls: &mut [CallFact],
    ) {
        let reader = ImportedReactiveKind::Reader;
        if !self.0.values().any(|import| {
            import.reactive == Some(reader)
                || import
                    .reactive_members
                    .iter()
                    .any(|member| member.kind == reader)
        }) {
            return;
        }
        let scoping = semantic.scoping();
        let wrappers: BTreeMap<_, _> = functions
            .iter()
            .filter_map(|function| {
                let binding = function.binding?;
                (!function.flags.is_async
                    && !function.flags.is_generator
                    && !scoping.symbol_is_mutated(binding)
                    && function.returns.iter().any(|ret| ret.value.is_some()))
                .then_some((binding, function.id))
            })
            .collect();
        let mut callers = BTreeMap::<FunctionId, Vec<usize>>::new();
        let mut pending = Vec::new();
        for (index, fact) in calls.iter_mut().enumerate() {
            let AstKind::CallExpression(call) = semantic.nodes().get_node(fact.node).kind() else {
                continue;
            };
            let Some(raw) = static_alias_source_path(scoping, &call.callee) else {
                continue;
            };
            let path = aliases.resolve(&raw);
            let Some(root) = path.binding_root() else {
                continue;
            };
            if path.element_wildcard {
                continue;
            }
            if path.properties.is_empty()
                && let Some(&target) = wrappers.get(&root)
            {
                callers.entry(target).or_default().push(index);
            } else if self.is_reader(&path) {
                fact.runs_imported_reader = true;
                pending.push(fact.owner);
            }
        }
        while let Some(target) = pending.pop() {
            for index in callers.remove(&target).into_iter().flatten() {
                calls[index].runs_imported_reader = true;
                pending.push(calls[index].owner);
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
