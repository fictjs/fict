use fict_hir::{
    BindingId, BlockId, CompoundAssignmentOperator, FunctionId, FunctionKind,
    ImportedHookPropertyMatch, ImportedHookReturn, JavaScriptString, LiteralValue, LocalId, Origin,
    Projection, RegionId, SourceSpan, SsaName, SyntaxFragmentId, TemplateId, UpdateOperator,
    ValueId,
};
use std::collections::{BTreeMap, BTreeSet};

use crate::{RuntimeFamily, RuntimeHelper};
use fict_reactivity::StructurizeAnalysis;

macro_rules! emit_id {
    ($name:ident) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
        pub struct $name(u32);

        impl $name {
            #[must_use]
            pub const fn new(index: u32) -> Self {
                Self(index)
            }
            #[must_use]
            pub const fn index(self) -> u32 {
                self.0
            }
            #[must_use]
            pub const fn as_usize(self) -> usize {
                self.0 as usize
            }
        }
    };
}

emit_id!(EmitSlotId);
emit_id!(EmitTemporaryId);

/// Runtime import requested by generated output.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct RuntimeImportIntent {
    pub helper: RuntimeHelper,
    pub module_request: String,
    pub imported: String,
    pub local: String,
}

/// Preserved module syntax and names reserved before generated imports/temporaries are allocated.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmitModulePlan {
    /// Adapter-owned full module/script body. Synthetic unit fixtures may omit it.
    pub source_fragment: Option<SyntaxFragmentId>,
    /// Sorted unique source and generated module names.
    pub reserved_names: Vec<String>,
}

/// Function-local generated temporary declaration.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmitTemporary {
    pub id: EmitTemporaryId,
    pub name: String,
    pub origin: Origin,
}

/// Value consumed by EmitIR operations.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EmitValueRef {
    Hir(ValueId),
    Ssa(SsaName),
    Slot(EmitSlotId),
    Temporary(EmitTemporaryId),
    Literal(LiteralValue),
    Function(FunctionId),
    Binding(BindingId),
    Text(Vec<DomTextSegment>),
}

/// How an authored call interacts with an accessor created by the compiler.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ReactiveCallMode {
    #[default]
    Accessor,
    Scalar,
    Value,
    Dynamic,
}

/// Reactive runtime slot category.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum ReactiveSlotKind {
    Signal,
    Memo,
    Async,
    AsyncAccessor,
    Effect,
    Context,
    Store,
    Resource,
    Selector,
}

/// Whether a reactive slot is created by this function or captured from an outer function.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum ReactiveSlotStorage {
    /// A hook member bound by an authored destructuring declaration.
    HookBinding,
    /// The function contains the reactive creator operation.
    Owned,
    /// An immutable source alias preserves an existing manual async accessor.
    Alias { initializer: ValueId },
    /// The function closes over a reactive binding created by another HIR function.
    Captured { owner: FunctionId },
    /// The function closes over a structured accessor returned by a hook.
    CapturedHookReturn {
        owner: FunctionId,
        call: ValueId,
        hook: BindingId,
        property: ImportedHookPropertyMatch,
    },
    /// The slot refers to an accessor or store owned by another module.
    /// `member` identifies a static namespace path; `None` denotes a direct import.
    Imported { member: Option<u32> },
    /// The slot refers to an accessor returned by a hook call.
    HookReturn {
        call: ValueId,
        hook: BindingId,
        property: Option<ImportedHookPropertyMatch>,
    },
}

/// One direct reactive identifier target inside an object or array assignment pattern.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ReactivePatternTarget {
    pub slot: EmitSlotId,
    pub local: LocalId,
    pub origin: Origin,
}

/// One control-flow arm used to prove hook slot stability.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct EmitControlArm {
    pub block: BlockId,
    pub arm: u16,
}

/// Stable reactive allocation within a function.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReactiveSlot {
    pub id: EmitSlotId,
    pub kind: ReactiveSlotKind,
    pub storage: ReactiveSlotStorage,
    pub binding: Option<BindingId>,
    pub control_path: Vec<EmitControlArm>,
    pub origin: Origin,
}

/// DOM creation/binding namespace.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum DomNamespace {
    Html,
    Svg,
    MathMl,
    /// Children of MathML text integration points; runtime tag choice decides HTML vs MathML.
    MathMlTextIntegration,
    /// Children of non-HTML MathML `annotation-xml`; only nested `svg` switches namespace.
    MathMlAnnotationXml,
    /// Resolve from the live parent after a runtime `annotation-xml` encoding decision.
    Parent,
}

/// DOM binding behavior.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DomBindingKind {
    Text,
    TextContent,
    Attribute(String),
    BooleanAttribute(String),
    Property(String),
    CustomElement(String),
    Class,
    ClassList,
    Style,
    Spread,
}

/// One authored segment in a raw-text/RCDATA `textContent` binding.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DomTextSegment {
    Literal(JavaScriptString),
    Source {
        value: Option<ValueId>,
        origin: Origin,
    },
}

/// Owner responsible for disposing event/ref/list/effect resources.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum CleanupOwner {
    Slot(EmitSlotId),
    Region(RegionId),
    Function,
}

/// Props transformation operation.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PropsOperation {
    Spread {
        source: EmitValueRef,
        namespace: DomNamespace,
        skip_children: bool,
        excluded: Vec<String>,
    },
}

/// Binding-aware component callee.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ComponentTarget {
    Binding(BindingId),
    Member {
        root: BindingId,
        properties: Vec<String>,
    },
    Dynamic(EmitValueRef),
}

/// Named or spread component prop in source order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ComponentProp {
    Named {
        name: String,
        value: EmitValueRef,
        getter: bool,
        non_reactive: bool,
        reactive_function: bool,
    },
    Node {
        name: String,
        origin: Origin,
    },
    Spread {
        value: EmitValueRef,
        getter: bool,
    },
}

/// Scalar or recursively-authored JSX child passed to a component.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ComponentChild {
    Value {
        value: EmitValueRef,
        getter: bool,
        non_reactive: bool,
    },
    Node(Origin),
}

/// Source conditional shape represented by a fine-grained binding.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConditionalKind {
    Ternary,
    LogicalAnd,
}

/// One local value exported from a reactive control-flow region.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ControlFlowRegionOutput {
    /// Function-local storage assigned by the region.
    pub local: LocalId,
    /// Semantic binding used by adapters to rewrite every escaping reference.
    pub binding: BindingId,
    /// Authored binding spelling retained for the result object property.
    pub name: String,
    /// Exact source binding declaration.
    pub declaration: Origin,
    /// Escaping source reads rewritten to the region result, including captured reads. This is
    /// empty for a region-owned intermediate that is returned only to keep declaration movement
    /// atomic.
    pub references: Vec<Origin>,
    /// Subset of `references` evaluated directly by the owning component or hook body. Captured
    /// reads are re-evaluated by their descendant closure, while hook-owner reads materialize a
    /// one-time value snapshot and therefore require an explicit fallback diagnostic.
    pub owner_references: Vec<Origin>,
}

/// Runtime re-execution guarantee materialized by a verified EmitIR operation.
///
/// Diagnostics use this contract instead of predicting what a later lowering pass might emit.
/// Adding a new statement-level reactive lowering therefore cannot silently widen diagnostic
/// suppression until the operation advertises the corresponding capability.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum ReactiveExecutionCapability {
    ConditionalReturn,
    ControlFlowRegion,
    StatementEffect,
}

/// Verified operation between HIR analysis and output AST construction.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EmitOperation {
    /// Dispatch a live argument through the certified resource read method.
    ReadResource {
        origin: Origin,
        initializer: Option<fict_hir::SourceSpan>,
        snapshot_fields: Vec<Vec<usize>>,
    },
    PreserveHir {
        block: BlockId,
        instruction: u32,
        origin: Origin,
    },
    CreateReactive {
        slot: EmitSlotId,
        source_result: ValueId,
        local: Option<LocalId>,
        name: Option<String>,
        initializer: Option<EmitValueRef>,
        helper: RuntimeHelper,
        origin: Origin,
    },
    /// Turn a derived declaration into an accessor; omit `helper` for `use no memo`.
    CreateDerived {
        slot: EmitSlotId,
        hook_source: Option<fict_hir::ImportedReactiveKind>,
        source_result: ValueId,
        helper: Option<RuntimeHelper>,
        /// Names of plain locals whose value at the declaration the accessor keeps.
        kept_locals: Vec<String>,
        /// Expression statements that run inside the derivation instead of during setup.
        edits: Vec<fict_hir::SourceSpan>,
        origin: Origin,
    },
    /// Associate a preserved runtime reactive call with a stable compiler slot without replacing
    /// the executable call.
    TrackRuntimeReactive {
        slot: EmitSlotId,
        source_result: ValueId,
        local: Option<LocalId>,
        cleanup: CleanupOwner,
        origin: Origin,
    },
    ReadReactive {
        slot: EmitSlotId,
        source_result: ValueId,
        projections: Vec<Projection>,
        /// Number of projections included in the callable accessor expression.
        accessor_depth: u16,
        /// Authored calls invoke the current value rather than the backing accessor.
        call_mode: ReactiveCallMode,
        target: EmitTemporaryId,
        helper: Option<RuntimeHelper>,
        origin: Origin,
    },
    RegisterEffect {
        slot: EmitSlotId,
        source_result: Option<ValueId>,
        callback: EmitValueRef,
        helper: RuntimeHelper,
        cleanup: CleanupOwner,
        origin: Origin,
    },
    /// Wrap one authored top-level expression statement that reads tracked state in a runtime
    /// effect. The source result anchors dependency analysis and adapter rewriting.
    RegisterReactiveStatementEffect {
        source_result: ValueId,
        helper: RuntimeHelper,
        origin: Origin,
    },
    WriteReactive {
        slot: EmitSlotId,
        source_result: Option<ValueId>,
        projections: Vec<Projection>,
        value: EmitValueRef,
        target: Option<EmitTemporaryId>,
        origin: Origin,
    },
    /// Rewrite selected direct targets of a retained assignment pattern into reactive setters.
    WriteReactivePattern {
        source_result: ValueId,
        value: EmitValueRef,
        targets: Vec<ReactivePatternTarget>,
        origin: Origin,
    },
    UpdateReactive {
        slot: EmitSlotId,
        source_result: Option<ValueId>,
        projections: Vec<Projection>,
        compound: Option<CompoundAssignmentOperator>,
        value: Option<EmitValueRef>,
        update: Option<UpdateOperator>,
        prefix: bool,
        target: Option<EmitTemporaryId>,
        origin: Origin,
    },
    /// Delete a projected property through a reactive accessor and preserve the boolean result.
    DeleteReactive {
        slot: EmitSlotId,
        source_result: ValueId,
        projections: Vec<Projection>,
        target: EmitTemporaryId,
        origin: Origin,
    },
    /// Materialize one complete JSX root as a Fict VNode fallback.
    CreateVNode {
        template: TemplateId,
        source_result: ValueId,
        reactive_helper: RuntimeHelper,
        fragment_helper: Option<RuntimeHelper>,
        origin: Origin,
    },
    DeclareTemplate {
        template: TemplateId,
        local: String,
        html: JavaScriptString,
        namespace: DomNamespace,
        force_fragment: bool,
        helper: RuntimeHelper,
        origin: Origin,
    },
    CloneTemplate {
        template: TemplateId,
        source_result: ValueId,
        target: EmitTemporaryId,
        insertion: fict_hir::JsxInsertion,
        namespace_helper: Option<RuntimeHelper>,
        reactive_helper: Option<RuntimeHelper>,
        fragment_helper: Option<RuntimeHelper>,
        origin: Origin,
    },
    ResolveElement {
        root: EmitTemporaryId,
        path: Vec<u32>,
        target: EmitTemporaryId,
        helper: RuntimeHelper,
        origin: Origin,
    },
    InvokeComponent {
        target: EmitTemporaryId,
        component: ComponentTarget,
        props: Vec<ComponentProp>,
        children: Vec<ComponentChild>,
        prop_helper: Option<RuntimeHelper>,
        children_helper: Option<RuntimeHelper>,
        merge_helper: Option<RuntimeHelper>,
        non_reactive_helper: Option<RuntimeHelper>,
        reactive_function_helper: Option<RuntimeHelper>,
        vnode_reactive_helper: Option<RuntimeHelper>,
        fragment_helper: Option<RuntimeHelper>,
        origin: Origin,
    },
    BindDom {
        element: EmitTemporaryId,
        kind: DomBindingKind,
        value: EmitValueRef,
        reactive: bool,
        helper: RuntimeHelper,
        origin: Origin,
    },
    ApplyProps {
        target: EmitTemporaryId,
        operation: PropsOperation,
        helper: RuntimeHelper,
        origin: Origin,
    },
    BindEvent {
        element: EmitTemporaryId,
        event: String,
        handler: EmitValueRef,
        options: EventOptions,
        /// Whether the authored JSX event name used the explicit Preview `$` suffix.
        resumable_explicit: bool,
        delegated: bool,
        helper: RuntimeHelper,
        cleanup_helper: Option<RuntimeHelper>,
        cleanup: CleanupOwner,
        origin: Origin,
    },
    BindRef {
        element: EmitTemporaryId,
        reference: EmitValueRef,
        helper: RuntimeHelper,
        cleanup: CleanupOwner,
        origin: Origin,
    },
    /// Evaluate a source expression for its observable effects without exposing its value.
    Evaluate { value: EmitValueRef, origin: Origin },
    Insert {
        parent: EmitTemporaryId,
        value: Option<EmitValueRef>,
        before: Option<EmitTemporaryId>,
        namespace: DomNamespace,
        helper: RuntimeHelper,
        create_helper: RuntimeHelper,
        fragment_helper: Option<RuntimeHelper>,
        origin: Origin,
    },
    Conditional {
        target: EmitTemporaryId,
        source: EmitValueRef,
        kind: ConditionalKind,
        parent: EmitTemporaryId,
        start: EmitTemporaryId,
        end: EmitTemporaryId,
        namespace: DomNamespace,
        helper: RuntimeHelper,
        create_helper: RuntimeHelper,
        cleanup_helper: RuntimeHelper,
        fragment_helper: Option<RuntimeHelper>,
        cleanup: CleanupOwner,
        origin: Origin,
    },
    /// Replace authored reactive return control flow with a root conditional binding.
    ConditionalReturn {
        target: EmitTemporaryId,
        helper: RuntimeHelper,
        create_helper: RuntimeHelper,
        cleanup_helper: RuntimeHelper,
        /// Rerun the active branch when reads nested inside a compound dispatcher change.
        track_branch_reads: bool,
        /// Exact statement control-flow origins executed by this dispatcher. Diagnostics may
        /// suppress a fallback warning only for one of these verified source identities.
        covered_control_flow: Vec<SourceSpan>,
        origin: Origin,
    },
    /// Re-execute a statement-level conditional/switch and expose locals assigned by its arms.
    ControlFlowRegion {
        target: EmitTemporaryId,
        helper: RuntimeHelper,
        outputs: Vec<ControlFlowRegionOutput>,
        origin: Origin,
    },
    /// Materialize a binding-aware keyed `.map()` child between template-owned markers.
    KeyedChild {
        target: EmitTemporaryId,
        source_result: ValueId,
        items: Origin,
        optional: bool,
        key: Option<Origin>,
        key_source: Option<Origin>,
        key_alias_initializer: Option<Origin>,
        row_memo: Option<RuntimeHelper>,
        render: FunctionId,
        render_key: String,
        item_references: Vec<Origin>,
        index_references: Vec<Origin>,
        needs_index: bool,
        /// The receiver has no static Array proof, so the runtime checks its `map`.
        map_dispatch: bool,
        parent: EmitTemporaryId,
        start: EmitTemporaryId,
        end: EmitTemporaryId,
        namespace: DomNamespace,
        helper: RuntimeHelper,
        cleanup_helper: RuntimeHelper,
        cleanup: CleanupOwner,
        origin: Origin,
    },
    KeyedList {
        target: EmitTemporaryId,
        source_result: ValueId,
        items: EmitValueRef,
        key: Option<FunctionId>,
        render: FunctionId,
        helper: RuntimeHelper,
        cleanup: CleanupOwner,
        origin: Origin,
    },
    Return {
        value: Option<EmitValueRef>,
        component_root: Option<ComponentRoot>,
        origin: Origin,
    },
}

/// Execution contract for a non-JSX component return expression.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ComponentRoot {
    /// Re-evaluate the returned expression in an owned reactive child binding.
    Reactive,
    /// Preserve source execution order and report the unsupported consumer boundary.
    Snapshot(ComponentRootHazard),
}

/// Work that cannot be moved into a synchronous reactive root getter.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ComponentRootHazard {
    Setup,
    Suspension,
    Mutation,
}

/// DOM listener options normalized from JSX event-name suffixes.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct EventOptions {
    pub capture: bool,
    pub passive: bool,
    pub once: bool,
}

impl EventOptions {
    #[must_use]
    pub const fn is_empty(self) -> bool {
        !self.capture && !self.passive && !self.once
    }
}

impl EmitOperation {
    /// Statement-level reactive execution guarantee supplied by this operation, if any.
    #[must_use]
    pub const fn reactive_execution_capability(&self) -> Option<ReactiveExecutionCapability> {
        match self {
            Self::ConditionalReturn { .. } => Some(ReactiveExecutionCapability::ConditionalReturn),
            Self::ControlFlowRegion { .. } => Some(ReactiveExecutionCapability::ControlFlowRegion),
            Self::RegisterReactiveStatementEffect { .. } => {
                Some(ReactiveExecutionCapability::StatementEffect)
            }
            _ => None,
        }
    }

    /// Authored source identity governed by a statement-level reactive execution capability.
    #[must_use]
    pub const fn reactive_execution_origin(&self) -> Option<Origin> {
        match self {
            Self::ConditionalReturn { origin, .. }
            | Self::ControlFlowRegion { origin, .. }
            | Self::RegisterReactiveStatementEffect { origin, .. } => Some(*origin),
            _ => None,
        }
    }

    #[must_use]
    pub const fn helper(&self) -> Option<RuntimeHelper> {
        match self {
            Self::ReadResource { .. } => Some(RuntimeHelper::ReactiveGetter),
            Self::CreateReactive { helper, .. }
            | Self::RegisterEffect { helper, .. }
            | Self::RegisterReactiveStatementEffect { helper, .. }
            | Self::DeclareTemplate { helper, .. }
            | Self::BindDom { helper, .. }
            | Self::ApplyProps { helper, .. }
            | Self::BindEvent { helper, .. }
            | Self::BindRef { helper, .. }
            | Self::Insert { helper, .. }
            | Self::Conditional { helper, .. }
            | Self::ConditionalReturn { helper, .. }
            | Self::ControlFlowRegion { helper, .. }
            | Self::KeyedChild { helper, .. }
            | Self::KeyedList { helper, .. }
            | Self::ResolveElement { helper, .. } => Some(*helper),
            Self::CreateDerived { helper, .. }
            | Self::ReadReactive { helper, .. }
            | Self::CloneTemplate {
                namespace_helper: helper,
                ..
            } => *helper,
            Self::CreateVNode {
                reactive_helper, ..
            } => Some(*reactive_helper),
            Self::InvokeComponent {
                prop_helper,
                children_helper,
                merge_helper,
                non_reactive_helper,
                reactive_function_helper,
                vnode_reactive_helper,
                fragment_helper,
                ..
            } => match prop_helper {
                Some(helper) => Some(*helper),
                None => match children_helper {
                    Some(helper) => Some(*helper),
                    None => match merge_helper {
                        Some(helper) => Some(*helper),
                        None => match non_reactive_helper {
                            Some(helper) => Some(*helper),
                            None => match reactive_function_helper {
                                Some(helper) => Some(*helper),
                                None => match vnode_reactive_helper {
                                    Some(helper) => Some(*helper),
                                    None => *fragment_helper,
                                },
                            },
                        },
                    },
                },
            },
            Self::Return { component_root, .. } => match component_root {
                Some(ComponentRoot::Reactive) => Some(RuntimeHelper::ReactiveGetter),
                _ => None,
            },
            Self::PreserveHir { .. }
            | Self::TrackRuntimeReactive { .. }
            | Self::WriteReactive { .. }
            | Self::WriteReactivePattern { .. }
            | Self::UpdateReactive { .. }
            | Self::DeleteReactive { .. }
            | Self::Evaluate { .. } => None,
        }
    }

    #[must_use]
    pub const fn auxiliary_helper(&self) -> Option<RuntimeHelper> {
        match self {
            Self::ReadResource { .. } => Some(RuntimeHelper::Memo),
            Self::Insert { create_helper, .. } => Some(*create_helper),
            Self::BindEvent { cleanup_helper, .. } => *cleanup_helper,
            Self::Conditional { create_helper, .. } => Some(*create_helper),
            Self::ConditionalReturn { create_helper, .. } => Some(*create_helper),
            Self::KeyedChild { cleanup_helper, .. } => Some(*cleanup_helper),
            Self::CreateVNode {
                fragment_helper, ..
            } => *fragment_helper,
            Self::CloneTemplate {
                reactive_helper, ..
            } => *reactive_helper,
            Self::InvokeComponent {
                prop_helper: Some(_),
                fragment_helper,
                ..
            } => *fragment_helper,
            _ => None,
        }
    }

    #[must_use]
    pub const fn tertiary_helper(&self) -> Option<RuntimeHelper> {
        match self {
            Self::ReadResource {
                snapshot_fields, ..
            } if !snapshot_fields.is_empty() => Some(RuntimeHelper::PropGetter),
            Self::KeyedChild { row_memo, .. } => *row_memo,
            Self::Conditional { cleanup_helper, .. } => Some(*cleanup_helper),
            Self::ConditionalReturn { cleanup_helper, .. } => Some(*cleanup_helper),
            Self::Insert {
                fragment_helper, ..
            } => *fragment_helper,
            Self::CloneTemplate {
                fragment_helper, ..
            } => *fragment_helper,
            _ => None,
        }
    }

    #[must_use]
    pub const fn quaternary_helper(&self) -> Option<RuntimeHelper> {
        match self {
            Self::Conditional {
                fragment_helper, ..
            } => *fragment_helper,
            _ => None,
        }
    }

    #[must_use]
    pub const fn helper_slots(&self) -> [Option<RuntimeHelper>; 9] {
        match self {
            Self::InvokeComponent {
                prop_helper,
                children_helper,
                merge_helper,
                non_reactive_helper,
                reactive_function_helper,
                vnode_reactive_helper,
                fragment_helper,
                ..
            } => [
                *prop_helper,
                *children_helper,
                *merge_helper,
                *non_reactive_helper,
                *reactive_function_helper,
                *vnode_reactive_helper,
                *fragment_helper,
                if vnode_reactive_helper.is_some() {
                    Some(RuntimeHelper::PropGetter)
                } else {
                    None
                },
                if vnode_reactive_helper.is_some() {
                    Some(RuntimeHelper::Prop)
                } else {
                    None
                },
            ],
            _ => [
                self.helper(),
                self.auxiliary_helper(),
                self.tertiary_helper(),
                self.quaternary_helper(),
                // Generic VNode paths preserve component prop values with prop getters.
                match self {
                    Self::CreateVNode { .. } | Self::CloneTemplate { .. } => {
                        Some(RuntimeHelper::PropGetter)
                    }
                    _ => None,
                },
                match self {
                    Self::CreateVNode { .. } | Self::CloneTemplate { .. } => {
                        Some(RuntimeHelper::Prop)
                    }
                    _ => None,
                },
                None,
                None,
                None,
            ],
        }
    }

    #[must_use]
    pub const fn defined_temporary(&self) -> Option<EmitTemporaryId> {
        match self {
            Self::ReadReactive { target, .. }
            | Self::CloneTemplate { target, .. }
            | Self::ResolveElement { target, .. }
            | Self::InvokeComponent { target, .. }
            | Self::Conditional { target, .. }
            | Self::ConditionalReturn { target, .. }
            | Self::ControlFlowRegion { target, .. }
            | Self::KeyedChild { target, .. }
            | Self::KeyedList { target, .. }
            | Self::DeleteReactive { target, .. } => Some(*target),
            Self::UpdateReactive {
                target: Some(target),
                ..
            } => Some(*target),
            Self::WriteReactive {
                target: Some(target),
                ..
            } => Some(*target),
            _ => None,
        }
    }

    pub fn visit_values(&self, mut visit: impl FnMut(&EmitValueRef)) {
        match self {
            Self::CreateReactive { initializer, .. } => initializer.iter().for_each(&mut visit),
            Self::RegisterEffect { callback, .. } => visit(callback),
            Self::WriteReactive { value, .. } => visit(value),
            Self::WriteReactivePattern { value, .. } => visit(value),
            Self::UpdateReactive { value, .. } => value.iter().for_each(visit),
            Self::BindDom { value: tag, .. }
            | Self::BindRef { reference: tag, .. }
            | Self::Evaluate { value: tag, .. }
            | Self::Conditional { source: tag, .. }
            | Self::KeyedList { items: tag, .. } => visit(tag),
            Self::Insert { value, .. } => value.iter().for_each(visit),
            Self::ApplyProps {
                operation: PropsOperation::Spread { source, .. },
                ..
            } => visit(source),
            Self::BindEvent { handler, .. } => visit(handler),
            Self::InvokeComponent {
                component,
                props,
                children,
                ..
            } => {
                if let ComponentTarget::Dynamic(value) = component {
                    visit(value);
                }
                for prop in props {
                    match prop {
                        ComponentProp::Named { value, .. }
                        | ComponentProp::Spread { value, .. } => visit(value),
                        ComponentProp::Node { .. } => {}
                    }
                }
                for child in children {
                    if let ComponentChild::Value { value, .. } = child {
                        visit(value);
                    }
                }
            }
            Self::Return { value, .. } => value.iter().for_each(visit),
            Self::ReadResource { .. }
            | Self::PreserveHir { .. }
            | Self::RegisterReactiveStatementEffect { .. }
            | Self::CreateDerived { .. }
            | Self::TrackRuntimeReactive { .. }
            | Self::ReadReactive { .. }
            | Self::DeleteReactive { .. }
            | Self::CreateVNode { .. }
            | Self::DeclareTemplate { .. }
            | Self::CloneTemplate { .. }
            | Self::ConditionalReturn { .. }
            | Self::ControlFlowRegion { .. }
            | Self::KeyedChild { .. }
            | Self::ResolveElement { .. } => {}
        }
    }

    pub fn visit_temporary_uses(&self, mut visit: impl FnMut(EmitTemporaryId)) {
        match self {
            Self::BindDom { element, .. }
            | Self::BindEvent { element, .. }
            | Self::BindRef { element, .. } => visit(*element),
            Self::ApplyProps { target, .. } => visit(*target),
            Self::ResolveElement { root, .. } => visit(*root),
            Self::Insert { parent, before, .. } => {
                visit(*parent);
                before.iter().copied().for_each(visit);
            }
            Self::Conditional {
                parent, start, end, ..
            } => {
                visit(*parent);
                visit(*start);
                visit(*end);
            }
            Self::KeyedChild {
                parent, start, end, ..
            } => {
                visit(*parent);
                visit(*start);
                visit(*end);
            }
            _ => {}
        }
    }
}

impl EmitProgram {
    /// Whether lowering materialized an exact reactive execution capability for one source span.
    #[must_use]
    pub fn has_reactive_execution_capability(
        &self,
        source: FunctionId,
        span: SourceSpan,
        capability: ReactiveExecutionCapability,
    ) -> bool {
        self.functions
            .iter()
            .filter(|function| function.source == source)
            .flat_map(|function| &function.operations)
            .any(|operation| {
                if operation.reactive_execution_capability() != Some(capability) {
                    return false;
                }
                match operation {
                    EmitOperation::ConditionalReturn {
                        covered_control_flow,
                        ..
                    } => covered_control_flow.binary_search(&span).is_ok(),
                    _ => {
                        operation
                            .reactive_execution_origin()
                            .and_then(|origin| origin.primary_span)
                            == Some(span)
                    }
                }
            })
    }
}

/// Emit plan for one HIR function.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmitContext {
    /// Collision-free function-local context binding.
    pub local: String,
    /// Runtime helper used to resolve the active render context.
    pub helper: RuntimeHelper,
    /// Source function whose body receives the declaration.
    pub origin: Origin,
}

/// One component prop destructured into a reactive local accessor.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmitPropBinding {
    pub binding: BindingId,
    pub path: Vec<String>,
    pub local: String,
    pub mode: EmitPropMode,
    pub checks: Vec<EmitPropCheck>,
    pub references: Vec<Origin>,
    pub default_value: Option<Origin>,
    pub default_dependencies: Vec<BindingId>,
    pub default_local: Option<String>,
    pub origin: Origin,
}

/// Runtime representation selected for a destructured component prop.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EmitPropMode {
    Accessor,
    Value,
    Mutable,
}

/// Eager nested-object check emitted before a prop binding.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmitPropCheck {
    pub path: Vec<String>,
    pub local: String,
    pub origin: Origin,
}

/// Whole-object default applied before individual prop accessors are created.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmitPropsDefault {
    pub input: String,
    pub value: Origin,
}

/// Top-level reactive props-rest declaration.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmitPropsRest {
    pub binding: BindingId,
    pub local: String,
    pub excluded: Vec<String>,
    pub helper: RuntimeHelper,
    pub origin: Origin,
}

/// Function-entry plan for a binding-aware object props parameter.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmitPropsPlan {
    pub parameter: Origin,
    pub source: String,
    pub default: Option<EmitPropsDefault>,
    pub bindings: Vec<EmitPropBinding>,
    pub rest: Option<EmitPropsRest>,
    pub helper: Option<RuntimeHelper>,
}

/// One reactive lexical binding restored by a Preview handler artifact.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmitPreviewLexicalCapture {
    pub binding: BindingId,
    pub local: String,
}

/// One component-prop accessor restored from the serialized Preview scope.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmitPreviewPropCapture {
    pub binding: BindingId,
    pub local: String,
    pub path: Vec<String>,
    pub mode: EmitPropMode,
    pub default_value: Option<Origin>,
}

/// One component-props rest object reconstructed from the serialized Preview scope.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmitPreviewPropRestCapture {
    pub binding: BindingId,
    pub local: String,
    pub excluded: Vec<String>,
}

/// One stable module binding made available to an isolated handler artifact.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmitPreviewModuleCapture {
    pub binding: BindingId,
    pub local: String,
    pub source_export_name: String,
}

/// One stable component-local function definition cloned into an isolated handler artifact.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmitPreviewLocalHandler {
    pub binding: BindingId,
    pub local: String,
    pub function: FunctionId,
    pub definition_origin: Origin,
}

/// Structured handler plan produced by the optional Preview crate.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmitPreviewHandler {
    pub owner: FunctionId,
    pub handler_function: Option<FunctionId>,
    pub handler_origin: Origin,
    pub event: String,
    pub explicit: bool,
    pub prevent_default: bool,
    pub source_export_name: String,
    pub artifact_id: String,
    pub module_specifier: String,
    pub lexical_captures: Vec<EmitPreviewLexicalCapture>,
    pub prop_captures: Vec<EmitPreviewPropCapture>,
    pub prop_rest_captures: Vec<EmitPreviewPropRestCapture>,
    pub props_object_local: Option<String>,
    pub module_captures: Vec<EmitPreviewModuleCapture>,
    pub local_handler: Option<EmitPreviewLocalHandler>,
    pub local_functions: Vec<EmitPreviewLocalHandler>,
}

/// Structured component-resume plan produced by the optional Preview crate.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmitPreviewComponent {
    pub function: FunctionId,
    pub name: String,
    pub resume_export_name: String,
    pub metadata_local: String,
    pub origin: Origin,
}

/// Optional Preview payload attached to otherwise stable EmitIR.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmitPreviewPlan {
    pub source_module_id: String,
    pub public_module_id: Option<String>,
    pub helpers: Vec<RuntimeHelper>,
    pub handlers: Vec<EmitPreviewHandler>,
    pub components: Vec<EmitPreviewComponent>,
}

/// Emit plan for one HIR function.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmitFunction {
    pub source: FunctionId,
    pub kind: FunctionKind,
    /// Whether authored function policy licenses pure-expression optimization.
    pub pure: bool,
    pub origin: Origin,
    pub context: Option<EmitContext>,
    pub props: Option<EmitPropsPlan>,
    pub slots: Vec<ReactiveSlot>,
    /// Member targets in iteration patterns whose receiver is stored in an accessor.
    pub iteration_receiver_targets: Vec<SourceSpan>,
    pub temporaries: Vec<EmitTemporary>,
    pub regions: Vec<RegionId>,
    pub control_flow: StructurizeAnalysis,
    pub operations: Vec<EmitOperation>,
}

/// Complete OXC-independent output plan.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmitProgram {
    pub runtime_family: RuntimeFamily,
    /// Whether creation rewrites attach authored DevTools source labels.
    pub dev: bool,
    /// Whether codegen caches repeated accessor reads in safe synchronous callbacks.
    pub getter_cache: bool,
    /// Whether codegen applies the opt-in authored algebraic folding profile.
    pub full_optimization: bool,
    /// Whether optimizer-owned derived-memo inlining is enabled.
    pub optimize: bool,
    /// Whether eligible user-authored derived names may be inlined.
    pub inline_derived_memos: bool,
    pub preview: bool,
    pub preview_plan: Option<EmitPreviewPlan>,
    pub strict_rejected: bool,
    /// Same-module hook return shapes consumed while building this plan.
    pub local_hook_returns: BTreeMap<BindingId, ImportedHookReturn>,
    /// Hook calls that setup runs once. Codegen moves them out of code that runs again.
    pub hook_calls: BTreeSet<SourceSpan>,
    /// Sorted semantic identities whose JSX value reads need a deferred consumer.
    /// This includes transparent component props objects, which require no read rewrite.
    pub jsx_getter_bindings: Vec<BindingId>,
    /// Calls evaluated by JSX consumers may read inputs through opaque bodies.
    /// Callable values themselves retain their authored function identity.
    pub jsx_getter_calls: Vec<SourceSpan>,
    /// Projected reads which can invoke an accessor when consumed by JSX.
    pub jsx_getter_members: Vec<SourceSpan>,
    pub module: EmitModulePlan,
    pub imports: Vec<RuntimeImportIntent>,
    pub functions: Vec<EmitFunction>,
}
