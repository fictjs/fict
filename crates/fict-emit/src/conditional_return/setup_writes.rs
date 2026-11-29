use std::collections::{BTreeMap, BTreeSet};

use fict_hir::{
    BindingId, BlockId, CallHost, DeclarationKind, DeleteTarget, FunctionId, HirFile, HirFunction,
    HirInstructionKind as Instruction, LocalId, Place, PlaceBase, ValueId, ValueKind,
    is_mutating_array_method, state_method_name,
};

/// Source binding identities survive closure capture and are distinct across shadowing scopes.
#[derive(Debug)]
pub(crate) struct ReplayBindings {
    aliases: BTreeMap<BindingId, Vec<BindingId>>,
    functions: BTreeMap<BindingId, FunctionId>,
    reads: Vec<BTreeMap<ValueId, BindingId>>,
}

impl ReplayBindings {
    pub(super) fn new(hir: &HirFile) -> Self {
        let mut aliases = BTreeMap::<_, Vec<_>>::new();
        let functions = fict_reactivity::immutable_local_functions(
            hir,
            &fict_reactivity::reassigned_bindings(hir),
        );
        let mut reads = Vec::with_capacity(hir.functions.len());
        for function in &hir.functions {
            let instructions = || function.blocks.iter().flat_map(|block| &block.instructions);
            let read_bindings = instructions()
                .filter_map(|instruction| {
                    let Instruction::Read { place } = &instruction.kind else {
                        return None;
                    };
                    Some((instruction.result?, place_binding(function, place)?))
                })
                .collect::<BTreeMap<_, _>>();
            for instruction in instructions() {
                let (local, value) = match &instruction.kind {
                    Instruction::Declare {
                        local,
                        initializer: Some(value),
                        ..
                    } => (*local, *value),
                    Instruction::Write { place, value } if place.is_local() => {
                        let PlaceBase::Local(local) = place.base else {
                            continue;
                        };
                        (local, *value)
                    }
                    _ => continue,
                };
                let Some(target) = function.locals[local.as_usize()].binding else {
                    continue;
                };
                if let Some(source) = read_bindings.get(&value) {
                    aliases.entry(*source).or_default().push(target);
                }
            }
            reads.push(read_bindings);
        }
        Self {
            aliases,
            functions,
            reads,
        }
    }

    fn add_aliases(
        &self,
        roots: &mut BTreeSet<BindingId>,
        bindings: impl IntoIterator<Item = BindingId>,
    ) {
        let mut pending: Vec<_> = bindings.into_iter().collect();
        while let Some(binding) = pending.pop() {
            if roots.insert(binding)
                && let Some(aliases) = self.aliases.get(&binding)
            {
                pending.extend(aliases);
            }
        }
    }

    pub(super) fn writes_outer(
        &self,
        hir: &HirFile,
        owner: &HirFunction,
        blocks: impl IntoIterator<Item = BlockId>,
        start: u32,
    ) -> bool {
        let mut direct = BTreeSet::new();
        let mut receivers = BTreeSet::new();
        let outer = owner.locals.iter().filter_map(|local| {
            if local.origin.primary_span?.start() >= start {
                return None;
            }
            let binding = local.binding?;
            match local.declaration_kind {
                DeclarationKind::Var | DeclarationKind::Let => {
                    direct.insert(binding);
                }
                DeclarationKind::Const => {}
                _ => return None,
            }
            Some(binding)
        });
        self.add_aliases(&mut receivers, outer);
        let mut pending = Vec::new();
        let mut seen = BTreeMap::<FunctionId, BTreeSet<BindingId>>::new();
        let inspect = |function: &HirFunction,
                       kind: &Instruction,
                       receivers: &BTreeSet<BindingId>,
                       pending: &mut Vec<_>| {
            let writes_local = |local: LocalId| {
                function.locals[local.as_usize()]
                    .binding
                    .is_some_and(|id| direct.contains(&id))
            };
            let writes_place = |place: &Place| {
                let roots = if place.projections.is_empty() {
                    &direct
                } else {
                    receivers
                };
                place_binding(function, place).is_some_and(|id| roots.contains(&id))
            };
            match kind {
                Instruction::Write { place, .. }
                | Instruction::ReadWrite { place, .. }
                | Instruction::Delete {
                    target: DeleteTarget::Place(place),
                } => writes_place(place),
                Instruction::Iteration {
                    targets,
                    projected_writes,
                    ..
                } => {
                    targets.iter().copied().any(writes_local)
                        || projected_writes
                            .iter()
                            .any(|(place, _)| writes_place(place))
                }
                Instruction::PatternAssignment {
                    writes,
                    projected_writes,
                    ..
                } => {
                    writes.iter().any(|write| writes_local(write.local))
                        || projected_writes
                            .iter()
                            .any(|(place, _)| writes_place(place))
                }
                Instruction::Call(call) => {
                    if let Some(place) = &call.callee_reference {
                        return writes_place(place)
                            && state_method_name(function, place)
                                .is_some_and(|name| is_mutating_array_method(&name));
                    }
                    let callee = match call.host {
                        CallHost::Binding(binding) => self.functions.get(&binding).copied(),
                        CallHost::Function(id) => Some(id),
                        _ => match function.values[call.callee.as_usize()].kind {
                            ValueKind::Function(id) => Some(id),
                            _ => None,
                        },
                    };
                    if let Some(id) = callee {
                        let callee = &hir.functions[id.as_usize()];
                        if !callee.flags.is_generator {
                            let mut inputs = receivers.clone();
                            self.add_aliases(
                                &mut inputs,
                                callee.parameters.iter().zip(&call.arguments).filter_map(
                                    |(param, arg)| {
                                        let source =
                                            self.reads[function.id.as_usize()].get(&arg.value)?;
                                        receivers
                                            .contains(source)
                                            .then_some(
                                                callee.locals[param.local.as_usize()].binding,
                                            )
                                            .flatten()
                                    },
                                ),
                            );
                            pending.push((id, inputs));
                        }
                    }
                    false
                }
                _ => false,
            }
        };
        if blocks
            .into_iter()
            .flat_map(|block| &owner.blocks[block.as_usize()].instructions)
            .filter(|instruction| {
                instruction
                    .origin
                    .primary_span
                    .is_some_and(|span| span.start() >= start)
            })
            .any(|instruction| inspect(owner, &instruction.kind, &receivers, &mut pending))
        {
            return true;
        }
        // Follow calls made by the dispatcher. Merely creating an event handler does not run it.
        while let Some((id, inputs)) = pending.pop() {
            if seen.get(&id).is_some_and(|known| inputs.is_subset(known)) {
                continue;
            }
            let roots = seen.entry(id).or_default();
            roots.extend(inputs);
            let callee = &hir.functions[id.as_usize()];
            if callee
                .blocks
                .iter()
                .flat_map(|block| &block.instructions)
                .any(|instruction| inspect(callee, &instruction.kind, roots, &mut pending))
            {
                return true;
            }
        }
        false
    }
}

fn place_binding(function: &HirFunction, place: &Place) -> Option<BindingId> {
    let local = match place.base {
        PlaceBase::Local(id) => id,
        PlaceBase::Ssa(name) => name.local,
        _ => return None,
    };
    function.locals[local.as_usize()].binding
}
