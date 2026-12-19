//! Validate each template operation in source order, appending only complete
//! steps. A failed operand rejects just that operation. The enclosing pass
//! continues collecting diagnostics for the rest of the function.
use super::*;
use fict_emit::EmitTemporaryId;
use fict_hir::Origin;

type Checked<T> = Result<T, Box<Diagnostic>>;

fn error(origin: &Origin, code: &'static str, message: impl Into<String>) -> Box<Diagnostic> {
    Box::new(with_operation_span(
        emit_error(code, message, GuaranteeClass::Internal),
        *origin,
    ))
}

fn attached<'p>(
    plan: Option<&'p mut CloneRewrite>,
    origin: &Origin,
    operation: &str,
) -> Checked<&'p mut CloneRewrite> {
    plan.ok_or_else(|| {
        error(
            origin,
            "FICT-OXC-EMIT-TEMPLATE",
            format!("{operation} is not attached to a template clone"),
        )
    })
}

fn require_origin<T>(value: Option<T>, origin: &Origin, message: &'static str) -> Checked<T> {
    value.ok_or_else(|| error(origin, "FICT-OXC-EMIT-ORIGIN", message))
}

fn primary(origin: &Origin, step: &str, kind: &str) -> Checked<SourceSpan> {
    origin.primary_span.ok_or_else(|| {
        error(
            origin,
            "FICT-OXC-EMIT-ORIGIN",
            format!("{step} requires a source {kind} origin"),
        )
    })
}

pub(super) fn append(
    operation: &EmitOperation,
    plan: Option<&mut CloneRewrite>,
    temporary_names: &BTreeMap<EmitTemporaryId, &str>,
    helper_names: &BTreeMap<RuntimeHelper, &str>,
    component_origins: &BTreeMap<EmitTemporaryId, SourceSpan>,
) -> Checked<()> {
    let local = |id: &EmitTemporaryId, origin: &Origin, message: &'static str| {
        temporary_names
            .get(id)
            .map(|name| (*name).to_owned())
            .ok_or_else(|| {
                error(
                    origin,
                    "FICT-OXC-EMIT-TEMP",
                    format!("{message} has no generated local"),
                )
            })
    };
    let import = |id: &RuntimeHelper, origin: &Origin, message: &'static str| {
        helper_names
            .get(id)
            .map(|name| (*name).to_owned())
            .ok_or_else(|| {
                error(
                    origin,
                    "FICT-OXC-EMIT-IMPORT",
                    format!("{message} helper has no runtime import intent"),
                )
            })
    };
    match operation {
        EmitOperation::ResolveElement {
            root,
            path,
            target,
            helper,
            origin,
        } => {
            let plan = attached(plan, origin, "element resolution")?;
            let source = local(root, origin, "element resolution source")?;
            let target = local(target, origin, "element resolution target")?;
            let helper = import(helper, origin, "element resolution")?;
            plan.steps.push(FineJsxStep::Resolve {
                source,
                target,
                path: path.clone(),
                helper,
            });
        }
        EmitOperation::BindDom {
            element,
            kind,
            value,
            reactive,
            helper,
            origin,
        } => {
            let plan = attached(plan, origin, "DOM binding")?;
            let element = local(element, origin, "DOM binding target")?;
            let value = match value {
                EmitValueRef::Hir(_) => {
                    let span = primary(origin, "DOM binding", "expression")?;
                    FineJsxValue::Source(span)
                }
                EmitValueRef::Literal(value) => FineJsxValue::Literal(value.clone()),
                EmitValueRef::Text(segments) => {
                    let segments = segments
                        .iter()
                        .map(|segment| match segment {
                            DomTextSegment::Literal(value) => {
                                Some(FineTextSegment::Literal(value.clone()))
                            }
                            DomTextSegment::Source { value, origin } => {
                                Some(FineTextSegment::Source {
                                    origin: origin.primary_span?,
                                    node: value.is_none(),
                                })
                            }
                        })
                        .collect::<Option<Vec<_>>>();
                    let segments = require_origin(
                        segments,
                        origin,
                        "textContent segment requires a source origin",
                    )?;
                    FineJsxValue::Text(segments)
                }
                EmitValueRef::Ssa(_)
                | EmitValueRef::Slot(_)
                | EmitValueRef::Temporary(_)
                | EmitValueRef::Function(_)
                | EmitValueRef::Binding(_) => {
                    return Err(error(
                        origin,
                        "FICT-OXC-EMIT-VALUE",
                        "DOM binding temporary value is not materialized",
                    ));
                }
            };
            let helper = import(helper, origin, "DOM binding")?;
            plan.steps.push(FineJsxStep::Bind {
                element,
                kind: kind.clone(),
                reactive: *reactive,
                helper,
                value,
            });
        }
        EmitOperation::ApplyProps {
            target,
            operation:
                PropsOperation::Spread {
                    source,
                    namespace,
                    skip_children,
                    excluded,
                },
            helper,
            origin,
        } => {
            let plan = attached(plan, origin, "props spread")?;
            let target = local(target, origin, "props spread target")?;
            if !matches!(source, EmitValueRef::Hir(_)) {
                return Err(error(
                    origin,
                    "FICT-OXC-EMIT-VALUE",
                    "props spread is not backed by a source HIR expression",
                ));
            }
            let value_origin = primary(origin, "props spread", "expression")?;
            let helper = import(helper, origin, "props spread")?;
            plan.steps.push(FineJsxStep::Spread {
                target,
                helper,
                value_origin,
                namespace: *namespace,
                skip_children: *skip_children,
                excluded: excluded.clone(),
            });
        }
        EmitOperation::BindEvent {
            element,
            event,
            handler,
            options,
            delegated,
            helper,
            cleanup_helper,
            origin,
            ..
        } => {
            let plan = attached(plan, origin, "event binding")?;
            let element = local(element, origin, "event binding target")?;
            if !matches!(handler, EmitValueRef::Hir(_)) {
                return Err(error(
                    origin,
                    "FICT-OXC-EMIT-VALUE",
                    "event handler is not backed by a source HIR expression",
                ));
            }
            let handler_origin = primary(origin, "event binding", "handler")?;
            let helper = import(helper, origin, "event binding")?;
            let cleanup_helper = cleanup_helper
                .as_ref()
                .map(|cleanup_helper| import(cleanup_helper, origin, "event cleanup"))
                .transpose()?;
            plan.steps.push(FineJsxStep::Event {
                element,
                event: event.clone(),
                options: *options,
                delegated: *delegated,
                helper,
                cleanup_helper,
                handler_origin,
            });
        }
        EmitOperation::BindRef {
            element,
            reference,
            helper,
            origin,
            ..
        } => {
            let plan = attached(plan, origin, "ref binding")?;
            let element = local(element, origin, "ref binding target")?;
            if !matches!(reference, EmitValueRef::Hir(_)) {
                return Err(error(
                    origin,
                    "FICT-OXC-EMIT-VALUE",
                    "ref value is not backed by a source HIR expression",
                ));
            }
            let reference_origin = primary(origin, "ref binding", "value")?;
            let helper = import(helper, origin, "ref binding")?;
            plan.steps.push(FineJsxStep::Ref {
                element,
                helper,
                reference_origin,
            });
        }
        EmitOperation::Evaluate { value, origin } => {
            let plan = attached(plan, origin, "discarded JSX value")?;
            if !matches!(value, EmitValueRef::Hir(_)) {
                return Err(error(
                    origin,
                    "FICT-OXC-EMIT-VALUE",
                    "discarded JSX value is not backed by a source expression",
                ));
            }
            let value_origin = require_origin(
                origin.primary_span,
                origin,
                "discarded JSX value requires a source origin",
            )?;
            plan.steps.push(FineJsxStep::Evaluate { value_origin });
        }
        EmitOperation::Insert {
            parent,
            value,
            before,
            namespace,
            helper,
            create_helper,
            fragment_helper,
            origin,
        } => {
            let plan = attached(plan, origin, "child insertion")?;
            let parent = local(parent, origin, "child insertion parent")?;
            let before = before
                .as_ref()
                .map(|before| local(before, origin, "child insertion marker"))
                .transpose()?;
            let (value_origin, source_node) = match value {
                None => (origin.primary_span, true),
                Some(EmitValueRef::Hir(_)) => (origin.primary_span, false),
                Some(EmitValueRef::Temporary(target)) => {
                    (component_origins.get(target).copied(), false)
                }
                Some(
                    EmitValueRef::Ssa(_)
                    | EmitValueRef::Slot(_)
                    | EmitValueRef::Literal(_)
                    | EmitValueRef::Function(_)
                    | EmitValueRef::Binding(_)
                    | EmitValueRef::Text(_),
                ) => (None, false),
            };
            let value_origin = value_origin.ok_or_else(|| {
                error(
                    origin,
                    "FICT-OXC-EMIT-VALUE",
                    "child insertion must reference a source expression or planned component",
                )
            })?;
            let helper = import(helper, origin, "child insertion")?;
            let create_helper = import(create_helper, origin, "child creation")?;
            let fragment_local = fragment_helper
                .as_ref()
                .map(|fragment_helper| import(fragment_helper, origin, "child fragment"))
                .transpose()?;
            plan.steps.push(FineJsxStep::Insert {
                parent,
                before,
                helper,
                create_helper,
                fragment_local,
                namespace: *namespace,
                value_origin,
                source_node,
            });
        }
        EmitOperation::Conditional {
            target,
            source,
            kind,
            parent,
            start,
            end,
            namespace,
            helper,
            create_helper,
            cleanup_helper,
            fragment_helper,
            origin,
            ..
        } => {
            let plan = attached(plan, origin, "conditional binding")?;
            if !matches!(source, EmitValueRef::Hir(_)) {
                return Err(error(
                    origin,
                    "FICT-OXC-EMIT-VALUE",
                    "conditional binding is not backed by a source HIR expression",
                ));
            }
            let value_origin = primary(origin, "conditional binding", "expression")?;

            let target = local(target, origin, "conditional target")?;
            let parent = local(parent, origin, "conditional parent")?;
            let start = local(start, origin, "conditional start marker")?;
            let end = local(end, origin, "conditional end marker")?;

            let helper = import(helper, origin, "conditional")?;
            let create_helper = import(create_helper, origin, "conditional create")?;
            let cleanup_helper = import(cleanup_helper, origin, "conditional cleanup")?;
            let fragment_local = fragment_helper
                .as_ref()
                .map(|fragment_helper| import(fragment_helper, origin, "conditional fragment"))
                .transpose()?;
            plan.steps.push(FineJsxStep::Conditional {
                target,
                parent,
                start,
                end,
                kind: *kind,
                helper,
                create_helper,
                cleanup_helper,
                fragment_local,
                namespace: *namespace,
                value_origin,
            });
        }
        EmitOperation::KeyedChild {
            target,
            items,
            optional,
            key,
            key_source,
            key_alias_initializer,
            row_memo,
            render_key,
            item_references,
            index_references,
            needs_index,
            map_dispatch,
            parent,
            start,
            end,
            namespace,
            helper,
            cleanup_helper,
            origin,
            ..
        } => {
            let plan = attached(plan, origin, "keyed child")?;
            let value_origin = require_origin(
                origin.primary_span,
                origin,
                "keyed child requires a source map expression origin",
            )?;
            let items_origin = require_origin(
                items.primary_span,
                origin,
                "keyed child items require a source origin",
            )?;
            let key_origin = key
                .as_ref()
                .map(|key| {
                    require_origin(
                        key.primary_span,
                        origin,
                        "keyed child key requires a source origin",
                    )
                })
                .transpose()?;
            let key_source_origin = key_source
                .as_ref()
                .map(|key_source| {
                    require_origin(
                        key_source.primary_span,
                        origin,
                        "keyed child key source requires a source origin",
                    )
                })
                .transpose()?;
            if key_origin.is_some() != key_source_origin.is_some() {
                return Err(error(
                    origin,
                    "FICT-OXC-EMIT-ORIGIN",
                    "keyed child key and key source must both be present or absent",
                ));
            }
            let key_alias_initializer = key_alias_initializer
                .as_ref()
                .map(|initializer| {
                    require_origin(
                        initializer.primary_span,
                        origin,
                        "keyed child key alias requires a source origin",
                    )
                })
                .transpose()?;
            if key_alias_initializer.is_some() && key_origin.is_none() {
                return Err(error(
                    origin,
                    "FICT-OXC-EMIT-ORIGIN",
                    "keyed child key alias requires an explicit key",
                ));
            }
            let item_references: Option<Vec<_>> = item_references
                .iter()
                .map(|origin| origin.primary_span)
                .collect();
            let index_references: Option<Vec<_>> = index_references
                .iter()
                .map(|origin| origin.primary_span)
                .collect();
            let (Some(item_references), Some(index_references)) =
                (item_references, index_references)
            else {
                return Err(error(
                    origin,
                    "FICT-OXC-EMIT-ORIGIN",
                    "keyed child parameter references require source origins",
                ));
            };

            let target = local(target, origin, "keyed child target")?;
            let parent = local(parent, origin, "keyed child parent")?;
            let start = local(start, origin, "keyed child start")?;
            let end = local(end, origin, "keyed child end")?;
            let helper = import(helper, origin, "keyed child")?;
            let cleanup_helper = import(cleanup_helper, origin, "keyed child cleanup")?;
            let row_memo = resolve_optional_helper(helper_names, *row_memo).ok_or_else(|| {
                error(origin, "FICT-OXC-EMIT-IMPORT", "row memo helper is missing")
            })?;
            plan.steps.push(FineJsxStep::KeyedList {
                row_memo,
                target,
                parent,
                start,
                end,
                helper,
                cleanup_helper,
                namespace: *namespace,
                value_origin,
                items_origin,
                optional: *optional,
                key_origin,
                key_source_origin,
                key_alias_initializer,
                render_key: render_key.clone(),
                item_references,
                index_references,
                needs_index: *needs_index,
                map_dispatch: *map_dispatch,
            });
        }
        _ => {}
    }
    Ok(())
}
