//! The locals and values that can still influence the analysis when a block starts.
//!
//! The analysis follows each path on its own. Without this, every `if` of a component doubles the
//! number of states that the following blocks tell apart, although these differ only in values
//! that nothing reads again.
use super::*;
use fict_hir::LocalId;

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Live {
    pub(super) locals: Vec<bool>,
    pub(super) values: Vec<bool>,
}

impl Live {
    fn new(function: &HirFunction) -> Self {
        Self {
            locals: vec![false; function.locals.len()],
            values: vec![false; function.values.len()],
        }
    }

    /// Add everything that `other` contains.
    fn extend(&mut self, other: &Self) {
        for (slot, live) in self.locals.iter_mut().zip(&other.locals) {
            *slot |= live;
        }
        for (slot, live) in self.values.iter_mut().zip(&other.values) {
            *slot |= live;
        }
    }

    fn read(&mut self, value: ValueId) {
        if let Some(slot) = self.values.get_mut(value.as_usize()) {
            *slot = true;
        }
    }

    fn read_base(&mut self, place: &Place) {
        match place.base {
            PlaceBase::Local(local) => {
                if let Some(slot) = self.locals.get_mut(local.as_usize()) {
                    *slot = true;
                }
            }
            PlaceBase::Value(value) => self.read(value),
            PlaceBase::Global(_) | PlaceBase::Ssa(_) => {}
        }
    }

    /// Whether anything reads `local` after a write to it. Only a write that always happens ends
    /// the life of the value before.
    fn written(&mut self, local: LocalId, optional: &BTreeSet<LocalId>) -> bool {
        let Some(slot) = self.locals.get_mut(local.as_usize()) else {
            return false;
        };
        let live = *slot;
        *slot = live && optional.contains(&local);
        live
    }

    /// Step back over one instruction: the counterpart of `FlowState::transfer_instruction`.
    fn before(&mut self, instruction: &HirInstruction, optional: &BTreeSet<LocalId>) {
        let result = instruction
            .result
            .and_then(|result| self.values.get_mut(result.as_usize()))
            .is_some_and(std::mem::take);
        match &instruction.kind {
            HirInstructionKind::Declare {
                local, initializer, ..
            } => {
                if self.written(*local, optional)
                    && let Some(value) = initializer
                {
                    self.read(*value);
                }
            }
            HirInstructionKind::Read { place } if result => self.read_base(place),
            HirInstructionKind::Write { place, value } => match place.base {
                PlaceBase::Local(local) if place.projections.is_empty() => {
                    if self.written(local, optional) || result {
                        self.read(*value);
                    }
                }
                _ => {
                    self.read(*value);
                    self.read_base(place);
                }
            },
            HirInstructionKind::ReadWrite { place, .. }
                if result || !place.projections.is_empty() =>
            {
                self.read_base(place);
            }
            HirInstructionKind::Object { entries } if result => {
                for entry in entries {
                    if let ObjectEntry::Property { value, .. } = entry {
                        self.read(*value);
                    }
                }
            }
            HirInstructionKind::Sequence { values } if result => {
                if let Some(last) = values.last() {
                    self.read(*last);
                }
            }
            HirInstructionKind::Conditional {
                consequent,
                alternate,
                ..
            } if result => {
                self.read(*consequent);
                self.read(*alternate);
            }
            HirInstructionKind::Unary {
                operator: UnaryOperator::Not,
                argument,
            } if result => self.read(*argument),
            HirInstructionKind::Iteration {
                targets,
                projected_writes,
                ..
            } => {
                for target in targets {
                    self.written(*target, optional);
                }
                for write in projected_writes {
                    self.read_base(&write.0);
                }
            }
            HirInstructionKind::PatternAssignment {
                writes,
                projected_writes,
                ..
            } => {
                for write in writes {
                    self.written(write.local, optional);
                }
                for write in projected_writes {
                    self.read_base(&write.0);
                }
            }
            _ => {}
        }
    }
}

/// What each block of `function` and the blocks after it read.
pub(super) fn live_values(
    function: &HirFunction,
    finally_regions: &[FinallyRegion],
    exception_regions: &[ExceptionRegion],
    optional_arguments: &BTreeMap<(usize, usize), OptionalArgumentPlan>,
) -> Vec<Live> {
    let mut entries = vec![Live::new(function); function.blocks.len()];
    let mut next: Vec<BTreeSet<usize>> = Vec::with_capacity(function.blocks.len());
    for block in &function.blocks {
        let mut targets = BTreeSet::new();
        for target in possible_successors(&block.terminator.kind) {
            targets.insert(target.as_usize());
            // Leaving a `try` runs its `finally` first.
            if let Some(region) = abrupt_finally_region(function, finally_regions, block.id, target)
            {
                targets.insert(region.finally.as_usize());
            }
        }
        next.push(targets);
    }
    loop {
        let mut changed = false;
        for (index, block) in function.blocks.iter().enumerate().rev() {
            let mut live = Live::new(function);
            for &target in &next[index] {
                live.extend(&entries[target]);
            }
            if let TerminatorKind::Branch { test, .. } = block.terminator.kind {
                live.read(test);
            }
            // The arguments of an optional call may be skipped together with their writes.
            let optional: BTreeSet<_> = optional_arguments
                .range((index, 0)..(index + 1, 0))
                .flat_map(|(_, plan)| plan.written_locals.iter().copied())
                .collect();
            // Any instruction of the block may continue in the handler.
            let handler = exception_target(function, exception_regions, block.id);
            for instruction in block.instructions.iter().rev() {
                live.before(instruction, &optional);
                if let Some(handler) = handler {
                    live.extend(&entries[handler.as_usize()]);
                }
            }
            if entries[index] != live {
                entries[index] = live;
                changed = true;
            }
        }
        if !changed {
            return entries;
        }
    }
}
