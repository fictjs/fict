//! Identity of immutable source bindings across declarations and closure captures.

use super::place_local;
use fict_hir::{BindingId, DeclarationKind, HirFile, HirFunction, HirInstructionKind, LocalId};
use std::collections::{BTreeMap, BTreeSet, btree_map::Entry};

fn collect_reassigned(
    function: &HirFunction,
    include_iteration_targets: bool,
) -> BTreeSet<LocalId> {
    let mut locals = BTreeSet::new();
    for instruction in function.blocks.iter().flat_map(|block| &block.instructions) {
        match &instruction.kind {
            HirInstructionKind::Write { place, .. }
            | HirInstructionKind::ReadWrite { place, .. }
                if place.projections.is_empty() =>
            {
                locals.extend(place_local(place.base))
            }
            HirInstructionKind::PatternAssignment { writes, .. } => {
                locals.extend(writes.iter().map(|write| write.local))
            }
            HirInstructionKind::Iteration { targets, .. } if include_iteration_targets => {
                locals.extend(targets)
            }
            _ => {}
        }
    }
    locals
}

/// Locals overwritten by an assignment or a destructuring write.
pub fn reassigned_locals(function: &HirFunction) -> BTreeSet<LocalId> {
    collect_reassigned(function, false)
}

/// Bindings whose identities can change, including loop targets and writes through captures.
pub fn reassigned_bindings(file: &HirFile) -> BTreeSet<BindingId> {
    file.functions
        .iter()
        .flat_map(|function| {
            collect_reassigned(function, true)
                .into_iter()
                .filter_map(|local| function.locals.get(local.as_usize())?.binding)
        })
        .collect()
}

/// Collect direct copies of an unchanged binding in one pass over each function's values. The copy
/// must be a `const`, or a `let` that nothing assigns again.
pub fn immutable_binding_aliases(
    file: &HirFile,
    reassigned: &BTreeSet<BindingId>,
) -> BTreeMap<BindingId, Vec<BindingId>> {
    let mut aliases = BTreeMap::<_, Vec<_>>::new();
    for function in &file.functions {
        let instructions = || function.blocks.iter().flat_map(|block| &block.instructions);
        let mut reads = BTreeMap::new();
        for instruction in instructions() {
            if let (Some(value), HirInstructionKind::Read { place }) =
                (instruction.result, &instruction.kind)
                && place.projections.is_empty()
                && let Some(source) = place_local(place.base)
                    .and_then(|id| function.locals.get(id.as_usize())?.binding)
                && !reassigned.contains(&source)
            {
                reads.insert(value, source);
            }
        }
        for instruction in instructions() {
            if let HirInstructionKind::Declare {
                local,
                declaration_kind: DeclarationKind::Const | DeclarationKind::Let,
                initializer: Some(value),
            } = instruction.kind
                && let Some(&source) = reads.get(&value)
                && let Some(alias) = function
                    .locals
                    .get(local.as_usize())
                    .and_then(|local| local.binding)
                && !reassigned.contains(&alias)
            {
                aliases.entry(source).or_default().push(alias);
            }
        }
    }
    aliases
}

/// Copy known facts through immutable aliases, including transitive or captured aliases.
pub fn propagate_binding_aliases<T: Clone>(
    aliases: &BTreeMap<BindingId, Vec<BindingId>>,
    facts: &mut BTreeMap<BindingId, T>,
) {
    let mut queue: Vec<_> = facts.keys().copied().collect();
    while let Some(source) = queue.pop() {
        if let Some(targets) = aliases.get(&source) {
            let fact = facts[&source].clone();
            for &alias in targets {
                if let Entry::Vacant(entry) = facts.entry(alias) {
                    entry.insert(fact.clone());
                    queue.push(alias);
                }
            }
        }
    }
}

/// Direct synchronous call targets for unchanged function bindings and their const aliases.
pub fn immutable_local_functions(
    file: &HirFile,
    reassigned: &BTreeSet<BindingId>,
) -> BTreeMap<BindingId, fict_hir::FunctionId> {
    let mut targets = file
        .functions
        .iter()
        .filter_map(|function| {
            let binding = function.binding?;
            (!reassigned.contains(&binding)).then_some((binding, function.id))
        })
        .collect();
    propagate_binding_aliases(&immutable_binding_aliases(file, reassigned), &mut targets);
    targets
}
