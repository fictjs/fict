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
    function_returns_state_identity(
        identity,
        caller,
        caller_analysis,
        callee,
        &call.arguments,
        caller_state_names,
        state_this_functions,
        visiting,
    )
}

/// A property assignment invokes a setter. Only getters in its receiver path supply
/// the object being mutated. A plain read consumes all of its projections.
pub(super) fn getter_in_place<'a>(
    identity: &'a StateIdentityAnalysis<'a>,
    function: &HirFunction,
    place: &Place,
    receiver_only: bool,
) -> Option<(&'a HirFunction, usize)> {
    let binding = function.locals[place_root_local(place)?.as_usize()].binding?;
    let getters = identity.hir.local_getters.get(&binding)?;
    let count = place
        .projections
        .len()
        .saturating_sub(usize::from(receiver_only));
    let mut path = Vec::new();
    for projection in &place.projections[..count] {
        path.push(match projection {
            fict_hir::Projection::StaticProperty { name, .. } => name.clone(),
            fict_hir::Projection::Index { index, .. } => index.to_string(),
            _ => return None,
        });
        if let Some(id) = getters.get(&path) {
            return Some((
                identity.hir.functions.get(id.as_usize())?,
                place.projections.len() - path.len(),
            ));
        }
    }
    None
}

#[allow(clippy::too_many_arguments)]
pub(super) fn function_returns_state_identity(
    identity: &StateIdentityAnalysis<'_>,
    caller: &HirFunction,
    caller_analysis: &FunctionPassAnalysis,
    callee: &HirFunction,
    arguments: &[fict_hir::CallArgument],
    caller_state_names: &BTreeSet<SsaName>,
    state_this_functions: &BTreeSet<FunctionId>,
    visiting: &mut IdentityTraversal,
) -> bool {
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
        .zip(arguments.iter().take_while(|arg| !arg.spread))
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

pub(super) fn returns_fresh_container(
    identity: &StateIdentityAnalysis<'_>,
    callee: &HirFunction,
    value_memo: &mut BTreeMap<(usize, ValueId), bool>,
    name_memo: &mut BTreeMap<(usize, SsaName), bool>,
    visiting_values: &mut BTreeSet<(usize, ValueId)>,
    visiting_names: &mut BTreeSet<(usize, SsaName)>,
) -> bool {
    let mut returns = callee
        .blocks
        .iter()
        .filter_map(|block| match block.terminator.kind {
            TerminatorKind::Return { value: Some(value) } => Some(value),
            _ => None,
        })
        .peekable();
    !callee.flags.is_async
        && !callee.flags.is_generator
        && returns.peek().is_some()
        && returns.all(|value| {
            value_is_fresh_state_container(
                identity,
                callee.id.as_usize(),
                value,
                value_memo,
                name_memo,
                visiting_values,
                visiting_names,
            )
        })
}
