//! Include lexical reads performed by an invoked local function in its consumer's cycle edges.
use fict_hir::{
    BindingId, CallHost, CallInstruction, FictMacroKind, FunctionId, HirFile, HirFunction,
    HirInstructionKind as I, PlaceBase, ReactiveCallKind, ValueKind,
};
use fict_reactivity::{
    DependencyBase, DependencyPath, ReactiveScopeAnalysis, SsaDefinitionLocation,
};
use std::collections::{BTreeMap, BTreeSet};

pub(super) struct CycleReads {
    functions: BTreeMap<BindingId, FunctionId>,
    reads: Vec<BTreeSet<BindingId>>,
    invoked: Vec<Vec<FunctionId>>,
}
impl CycleReads {
    pub fn new(file: &HirFile) -> Self {
        let mut result = Self {
            functions: file
                .functions
                .iter()
                .filter(|f| !f.flags.is_async && !f.flags.is_generator)
                .filter_map(|f| Some((f.binding?, f.id)))
                .collect(),
            reads: Vec::new(),
            invoked: Vec::new(),
        };
        for f in &file.functions {
            let mut reads = BTreeSet::new();
            let mut invoked = Vec::new();
            for i in f.blocks.iter().flat_map(|b| &b.instructions) {
                match &i.kind {
                    I::Read { place } => {
                        let local = match place.base {
                            PlaceBase::Local(local) => local,
                            PlaceBase::Ssa(name) => name.local,
                            _ => continue,
                        };
                        if let Some(binding) = f.locals[local.as_usize()].binding {
                            reads.insert(binding);
                        }
                    }
                    I::Call(call) => {
                        if let Some(id) = result.callee(f, call) {
                            invoked.push(id)
                        }
                    }
                    _ => {}
                }
            }
            result.reads.push(reads);
            result.invoked.push(invoked);
        }
        result
    }
    fn callee(&self, f: &HirFunction, call: &CallInstruction) -> Option<FunctionId> {
        if call.macro_kind == Some(FictMacroKind::Memo)
            || call.reactive_kind == Some(ReactiveCallKind::Memo)
        {
            let arg = call.arguments.first()?;
            return match &f.values[arg.value.as_usize()].kind {
                ValueKind::Function(id) => Some(*id),
                _ => {
                    let I::Read { place } = &f.instruction_for_result(arg.value)?.kind else {
                        return None;
                    };
                    if !place.projections.is_empty() {
                        return None;
                    }
                    let local = match place.base {
                        PlaceBase::Local(local) => local,
                        PlaceBase::Ssa(name) => name.local,
                        _ => return None,
                    };
                    self.functions
                        .get(&f.locals[local.as_usize()].binding?)
                        .copied()
                }
            };
        }
        if call
            .callee_reference
            .as_ref()
            .is_some_and(|p| !p.projections.is_empty())
        {
            return None;
        }
        match call.host {
            CallHost::Function(id) => Some(id),
            CallHost::Binding(b) => self.functions.get(&b).copied(),
            _ => None,
        }
    }
    pub fn attach(&self, f: &HirFunction, scopes: &mut ReactiveScopeAnalysis) {
        let calls: Vec<_> = f
            .blocks
            .iter()
            .flat_map(|b| &b.instructions)
            .filter_map(|i| {
                let I::Call(call) = &i.kind else { return None };
                Some((i.origin.primary_span?, self.callee(f, call)?))
            })
            .collect();
        if calls.is_empty() {
            return;
        }
        let bindings: BTreeMap<_, _> = scopes
            .bindings
            .iter()
            .filter_map(|fact| Some((f.locals[fact.name.local.as_usize()].binding?, fact.name)))
            .collect();
        for fact in &mut scopes.bindings {
            if fact.kind.breaks_derived_cycle() {
                continue;
            }
            let SsaDefinitionLocation::Instruction { block, instruction } = fact.location else {
                continue;
            };
            let i = &f.blocks[block.as_usize()].instructions[instruction as usize];
            let value = match &i.kind {
                I::Declare {
                    initializer: Some(value),
                    ..
                }
                | I::Write { value, .. } => *value,
                _ => continue,
            };
            let Some(span) = f.values[value.as_usize()].origin.primary_span else {
                continue;
            };
            let mut work: Vec<_> = calls
                .iter()
                .filter(|(call, _)| span.start() <= call.start() && call.end() <= span.end())
                .map(|(_, id)| *id)
                .collect();
            let mut visited = BTreeSet::new();
            while let Some(id) = work.pop() {
                if !visited.insert(id) {
                    continue;
                }
                work.extend(self.invoked[id.as_usize()].iter().copied());
                for read in &self.reads[id.as_usize()] {
                    if let Some(name) = bindings.get(read) {
                        fact.dependencies.push(DependencyPath {
                            base: DependencyBase::Ssa(*name),
                            segments: Vec::new(),
                        });
                    }
                }
            }
            fact.dependencies.sort_unstable();
            fact.dependencies.dedup();
        }
    }
}
