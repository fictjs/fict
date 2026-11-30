//! Return-value provenance for synchronous local getters.

use super::*;

/// A getter's local SSA definitions are evaluated in the caller's capture/argument context.
pub(super) fn name_preserves_returned_identity(
    identity: &StateIdentityAnalysis<'_>,
    function: &HirFunction,
    analysis: &FunctionPassAnalysis,
    name: SsaName,
    state_names: &BTreeSet<SsaName>,
    state_this_functions: &BTreeSet<FunctionId>,
    visiting: &mut IdentityTraversal,
) -> bool {
    if state_names.contains(&name) {
        return true;
    }
    if !visiting.callees.contains(&function.id) {
        return false;
    }
    let mut pending = vec![name];
    let mut seen = BTreeSet::new();
    while let Some(candidate) = pending.pop() {
        if state_names.contains(&candidate) {
            return true;
        }
        if !seen.insert(candidate) {
            continue;
        }
        let Some(&location) = identity.definition_locations[function.id.as_usize()].get(&candidate)
        else {
            continue;
        };
        if let SsaDefinitionLocation::Phi(block) = location {
            // A loop can feed its own phi. Walk each incoming name at most once.
            if let Ok(index) = analysis
                .ssa
                .phis
                .binary_search_by_key(&(block, candidate.local), |phi| {
                    (phi.block, phi.target.local)
                })
            {
                pending.extend(
                    analysis.ssa.phis[index]
                        .sources
                        .iter()
                        .map(|(_, source)| *source),
                );
            }
        } else if definition_source_value(function, location).is_some_and(|source| {
            value_preserves_state_identity_in(
                identity,
                function,
                analysis,
                source,
                state_names,
                state_this_functions,
                visiting,
            )
        }) {
            return true;
        }
    }
    false
}

#[allow(clippy::too_many_arguments)]
pub(super) fn local_call_returns_state_identity(
    identity: &StateIdentityAnalysis<'_>,
    caller: &HirFunction,
    caller_analysis: &FunctionPassAnalysis,
    call: &fict_hir::CallInstruction,
    call_location: Option<InstructionLocation>,
    caller_state_names: &BTreeSet<SsaName>,
    state_this_functions: &BTreeSet<FunctionId>,
    visiting: &mut IdentityTraversal,
) -> bool {
    let Some(call_location) = call_location else {
        return false;
    };
    let Some(callee) =
        resolved_local_callee(identity, caller, caller_analysis, call, call_location)
    else {
        return false;
    };
    let Some(callee_analysis) = identity.analyses.get(callee.id.as_usize()) else {
        return false;
    };
    if callee.flags.is_async || callee.flags.is_generator {
        return false;
    }

    // A getter can expose an outer capture. State allocated anywhere inside this call is fresh.
    let mut callee_state_names: BTreeSet<_> = callee_analysis
        .ssa
        .definitions
        .iter()
        .filter_map(|definition| {
            if !matches!(
                definition.kind,
                SsaDefinitionKind::Entry | SsaDefinitionKind::Declare
            ) {
                return None;
            }
            let local = &callee.locals[definition.name.local.as_usize()];
            let binding = local.binding?;
            (identity
                .state_alias_owners
                .get(&binding)
                .is_some_and(|owner| *owner != callee.id && !visiting.callees.contains(owner))
                || (local.kind == LocalKind::Capture
                    && caller_state_names
                        .iter()
                        .any(|name| caller.locals[name.local.as_usize()].binding == Some(binding))))
            .then_some(definition.name)
        })
        .collect();
    for (parameter, argument) in callee
        .parameters
        .iter()
        .zip(call.arguments.iter().take_while(|arg| !arg.spread))
    {
        if !value_preserves_state_identity_in(
            identity,
            caller,
            caller_analysis,
            argument.value,
            caller_state_names,
            state_this_functions,
            visiting,
        ) {
            continue;
        }
        if let Some(entry) = identity.entry_names[callee.id.as_usize()].get(&parameter.local) {
            callee_state_names.insert(*entry);
        }
    }
    if !visiting.callees.insert(callee.id) {
        return false;
    }
    let preserves = callee.blocks.iter().any(|block| {
        let TerminatorKind::Return { value: Some(value) } = block.terminator.kind else {
            return false;
        };
        value_preserves_state_identity_in(
            identity,
            callee,
            callee_analysis,
            value,
            &callee_state_names,
            state_this_functions,
            visiting,
        )
    });
    visiting.callees.remove(&callee.id);
    preserves
}
