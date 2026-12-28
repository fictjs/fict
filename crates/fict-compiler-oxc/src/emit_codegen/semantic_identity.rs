use super::{
    CreationRewrite, DerivedCreationRewrite, convert_diagnostics, emit_error, identifier_parameter,
    single_expression_body, zero_parameter_expression_arrow,
};
use crate::frontend::symbol_is_runtime;
use fict_diagnostics::{Diagnostic, GuaranteeClass, SourceSpan};
use fict_hir::BindingId;
use oxc::semantic::Scoping;
use oxc::{
    allocator::{Allocator, CloneIn, Vec as ArenaVec},
    ast::{
        AstBuilder, NONE,
        ast::{
            Argument, ArrayExpressionElement, BindingIdentifier, BindingPattern, Expression,
            FormalParameterKind, FormalParameters, FunctionBody, IdentifierReference, Program,
            Statement, VariableDeclarationKind, VariableDeclarator,
        },
    },
    ast_visit::Visit,
    semantic::SemanticBuilder,
    span::Span,
    syntax::{reference::ReferenceId, symbol::SymbolId},
};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Default)]
pub(super) struct SemanticIdentities {
    symbols: BTreeMap<SymbolId, BindingId>,
    references: BTreeMap<ReferenceId, BindingId>,
    writes: BTreeSet<ReferenceId>,
    pub(super) var_ranges: BTreeMap<SymbolId, Span>,
    pub(super) prepared_calls: BTreeMap<(u32, u32), bool>,
    reserved_names: BTreeSet<String>,
}

impl SemanticIdentities {
    pub(super) fn build(
        program: &Program<'_>,
        collect_prepared_calls: bool,
    ) -> Result<Self, Vec<Diagnostic>> {
        let built = SemanticBuilder::new()
            .with_build_nodes(collect_prepared_calls)
            .with_check_syntax_error(true)
            .with_enum_eval(true)
            .build(program);
        if built.diagnostics.has_errors() {
            return Err(convert_diagnostics(
                built.diagnostics,
                "FICT-SEMANTIC-EMIT-IDENTITY",
            ));
        }
        let scoping = built.semantic.scoping();
        let mut reserved_names = ReservedNameCollector {
            scoping,
            names: BTreeSet::new(),
            var_ranges: BTreeMap::new(),
        };
        reserved_names.visit_program(program);
        let mut identities = Self {
            prepared_calls: if collect_prepared_calls {
                crate::hir_builder::eager_jsx::prepared_calls(&built.semantic)
            } else {
                BTreeMap::new()
            },
            var_ranges: reserved_names.var_ranges,
            reserved_names: reserved_names.names,
            ..Self::default()
        };
        // Mirror the frontend's runtime-only BindingId compaction exactly. OXC SymbolId values
        // cannot be used directly because erased TypeScript bindings remain in the symbol table.
        for (index, symbol) in scoping
            .symbol_ids()
            .filter(|symbol| symbol_is_runtime(scoping.symbol_flags(*symbol)))
            .enumerate()
        {
            let binding = BindingId::new(u32::try_from(index).unwrap_or(u32::MAX));
            identities.symbols.insert(symbol, binding);
            identities.references.extend(
                scoping
                    .get_resolved_reference_ids(symbol)
                    .iter()
                    .map(|reference| (*reference, binding)),
            );
            identities.writes.extend(
                scoping
                    .get_resolved_reference_ids(symbol)
                    .iter()
                    .copied()
                    .filter(|reference| scoping.get_reference(*reference).is_write()),
            );
        }
        Ok(identities)
    }

    pub(super) fn binding_for_reference(
        &self,
        identifier: &IdentifierReference<'_>,
    ) -> Option<BindingId> {
        identifier
            .reference_id
            .get()
            .and_then(|reference| self.references.get(&reference).copied())
    }

    pub(super) fn binding_for_symbol(&self, symbol: SymbolId) -> Option<BindingId> {
        self.symbols.get(&symbol).copied()
    }

    pub(super) fn reference_is_write(&self, identifier: &IdentifierReference<'_>) -> bool {
        identifier
            .reference_id
            .get()
            .is_some_and(|id| self.writes.contains(&id))
    }

    pub(super) fn reference_counts(&self) -> BTreeMap<BindingId, usize> {
        let mut counts = BTreeMap::new();
        for binding in self.references.values() {
            *counts.entry(*binding).or_default() += 1;
        }
        counts
    }

    pub(super) fn written_bindings(&self) -> BTreeSet<BindingId> {
        self.writes
            .iter()
            .filter_map(|id| self.references.get(id).copied())
            .collect()
    }

    pub(super) fn has_reserved_name(&self, name: &str) -> bool {
        self.reserved_names.contains(name)
    }

    /// Record original spans before namespace fallbacks clone AST nodes and erase
    /// OXC reference ids. Binding identity is resolved once on the source program.
    pub(super) fn binding_reference_spans(
        &self,
        program: &Program<'_>,
        bindings: &[BindingId],
        components: &BTreeSet<(u32, u32)>,
    ) -> BTreeSet<(u32, u32)> {
        struct Reads<'s> {
            identities: &'s SemanticIdentities,
            bindings: &'s [BindingId],
            components: &'s BTreeSet<(u32, u32)>,
            component_arguments: bool,
            spans: BTreeSet<(u32, u32)>,
        }
        impl<'a> Visit<'a> for Reads<'_> {
            fn visit_function(
                &mut self,
                function: &oxc::ast::ast::Function<'a>,
                flags: oxc::syntax::scope::ScopeFlags,
            ) {
                let previous = self.component_arguments;
                self.component_arguments = self
                    .components
                    .contains(&(function.span.start, function.span.end));
                oxc::ast_visit::walk::walk_function(self, function, flags);
                self.component_arguments = previous;
            }
            fn visit_identifier_reference(&mut self, identifier: &IdentifierReference<'a>) {
                if self
                    .identities
                    .binding_for_reference(identifier)
                    .map_or_else(
                        || self.component_arguments && identifier.name == "arguments",
                        |binding| self.bindings.binary_search(&binding).is_ok(),
                    )
                {
                    self.spans
                        .insert((identifier.span.start, identifier.span.end));
                }
            }
        }
        let mut reads = Reads {
            identities: self,
            bindings,
            components,
            component_arguments: false,
            spans: BTreeSet::new(),
        };
        reads.visit_program(program);
        reads.spans
    }

    pub(super) fn iteration_writes(
        &self,
        program: &Program<'_>,
        emit: &fict_emit::EmitProgram,
    ) -> BTreeSet<(u32, u32)> {
        struct Targets<'s> {
            identities: &'s SemanticIdentities,
            writable: &'s BTreeSet<BindingId>,
            spans: BTreeSet<(u32, u32)>,
        }
        impl<'a> Visit<'a> for Targets<'_> {
            fn visit_identifier_reference(&mut self, id: &IdentifierReference<'a>) {
                if self.identities.reference_is_write(id)
                    && self
                        .identities
                        .binding_for_reference(id)
                        .is_some_and(|binding| self.writable.contains(&binding))
                {
                    self.spans.insert((id.span.start, id.span.end));
                }
            }
        }
        let writable = emit
            .functions
            .iter()
            .flat_map(|function| &function.slots)
            .filter(|slot| slot.kind == fict_emit::ReactiveSlotKind::Signal)
            .filter_map(|slot| slot.binding)
            .collect();
        let mut targets = Targets {
            identities: self,
            writable: &writable,
            spans: emit
                .functions
                .iter()
                .flat_map(|function| &function.iteration_receiver_targets)
                .map(|span| (span.start(), span.end()))
                .collect(),
        };
        targets.visit_program(program);
        targets.spans
    }

    fn pattern_bindings<'a>(&self, pattern: &BindingPattern<'a>) -> Vec<PatternBindingIdentity> {
        let mut collector = PatternBindingCollector {
            identities: self,
            bindings: Vec::new(),
        };
        collector.visit_binding_pattern(pattern);
        collector.bindings
    }

    pub(super) fn pattern_temporary_name(&self, purpose: &str, span: Span) -> String {
        let preferred = format!("__fict_{purpose}_{}", span.start);
        if !self.reserved_names.contains(&preferred) {
            return preferred;
        }
        let mut suffix = 1_u32;
        loop {
            let candidate = format!("{preferred}_{suffix}");
            if !self.reserved_names.contains(&candidate) {
                return candidate;
            }
            suffix = suffix.saturating_add(1);
        }
    }
}

struct ReservedNameCollector<'s> {
    scoping: &'s Scoping,
    names: BTreeSet<String>,
    var_ranges: BTreeMap<SymbolId, Span>,
}
impl ReservedNameCollector<'_> {
    fn record(&mut self, symbol: Option<SymbolId>, span: Span) {
        if let Some(symbol) = symbol
            && self
                .scoping
                .symbol_flags(symbol)
                .contains(oxc::syntax::symbol::SymbolFlags::FunctionScopedVariable)
        {
            self.var_ranges
                .entry(symbol)
                .and_modify(|range| *range = range.merge(span))
                .or_insert(span);
        }
    }
}
impl<'a> Visit<'a> for ReservedNameCollector<'_> {
    fn visit_binding_identifier(&mut self, identifier: &BindingIdentifier<'a>) {
        self.record(identifier.symbol_id.get(), identifier.span);
        self.names.insert(identifier.name.to_string());
    }

    fn visit_identifier_reference(&mut self, identifier: &IdentifierReference<'a>) {
        self.record(
            identifier
                .reference_id
                .get()
                .and_then(|id| self.scoping.get_reference(id).symbol_id()),
            identifier.span,
        );
        self.names.insert(identifier.name.to_string());
    }
}

#[derive(Debug, Clone)]
struct PatternBindingIdentity {
    binding: BindingId,
    name: String,
    span: Span,
}

struct PatternBindingCollector<'identities> {
    identities: &'identities SemanticIdentities,
    bindings: Vec<PatternBindingIdentity>,
}

impl<'a> Visit<'a> for PatternBindingCollector<'_> {
    fn visit_binding_identifier(&mut self, identifier: &BindingIdentifier<'a>) {
        let Some(binding) = identifier
            .symbol_id
            .get()
            .and_then(|symbol| self.identities.symbols.get(&symbol).copied())
        else {
            return;
        };
        self.bindings.push(PatternBindingIdentity {
            binding,
            name: identifier.name.to_string(),
            span: identifier.span,
        });
    }
}

pub(super) fn rewrite_derived_declarator<'a>(
    allocator: &'a Allocator,
    mut declarator: VariableDeclarator<'a>,
    plans: &BTreeMap<BindingId, DerivedCreationRewrite>,
    identities: &SemanticIdentities,
    matched: &mut BTreeSet<BindingId>,
    diagnostics: &mut Vec<Diagnostic>,
    initializer_getter: impl FnOnce(Expression<'a>, Span) -> Expression<'a>,
) -> Vec<VariableDeclarator<'a>> {
    let bindings = identities.pattern_bindings(&declarator.id);
    if !bindings.iter().any(|identity| {
        plans.contains_key(&identity.binding) && !matched.contains(&identity.binding)
    }) {
        return vec![declarator];
    }
    let Some(initializer) = declarator.init.take() else {
        diagnostics.push(
            emit_error(
                "FICT-OXC-EMIT-IDENTITY",
                "derived creation binding identifies a declaration without an initializer",
                GuaranteeClass::Internal,
            )
            .with_primary_span(SourceSpan::empty(declarator.span.start)),
        );
        return vec![declarator];
    };
    if matches!(declarator.id, BindingPattern::BindingIdentifier(_))
        && let [identity] = bindings.as_slice()
        && let Some(planned) = plans.get(&identity.binding).cloned()
    {
        declarator.init = Some(derived_accessor_from_getter(
            allocator,
            initializer_getter(initializer, declarator.span),
            planned.rewrite,
            &planned.kept_locals,
            declarator.span,
        ));
        matched.insert(identity.binding);
        return vec![declarator];
    }
    let mut rewritten = Vec::new();
    let mut initializer = initializer;
    if let Some(kind) = bindings
        .iter()
        .find_map(|id| plans.get(&id.binding)?.hook_source)
    {
        let name = identities.pattern_temporary_name("hook", declarator.span);
        let builder = AstBuilder::new(allocator);
        let temporary = allocator.alloc_str(&name);
        rewritten.push(VariableDeclarator::new(
            declarator.span,
            declarator.kind,
            BindingPattern::new_binding_identifier(declarator.span, temporary, &builder),
            NONE,
            Some(initializer),
            false,
            &builder,
        ));
        initializer = Expression::new_identifier(declarator.span, temporary, &builder);
        if matches!(
            kind,
            fict_hir::ImportedReactiveKind::Signal
                | fict_hir::ImportedReactiveKind::Memo
                | fict_hir::ImportedReactiveKind::Async
        ) {
            initializer = invoke_zero_parameter_getter(allocator, initializer, declarator.span);
        }
    }
    if bindings.len() > 1 {
        rewritten.extend(rewrite_shared_pattern_declarator(
            allocator,
            declarator,
            bindings,
            initializer,
            plans,
            identities,
            matched,
        ));
        return rewritten;
    }
    // Replaying the authored pattern inside the accessor preserves nested keys, rest elements,
    // and the binding-local name without reverse-engineering its destructuring path.
    let pattern = declarator.id;
    for identity in bindings {
        let getter = pattern_getter_expression(
            allocator,
            pattern.clone_in(allocator),
            initializer.clone_in(allocator),
            &identity.name,
            declarator.span,
        );
        let value = if let Some(planned) = plans
            .get(&identity.binding)
            .filter(|_| !matched.contains(&identity.binding))
            .cloned()
        {
            matched.insert(identity.binding);
            derived_accessor_from_getter(
                allocator,
                getter,
                planned.rewrite,
                &planned.kept_locals,
                declarator.span,
            )
        } else {
            invoke_zero_parameter_getter(allocator, getter, declarator.span)
        };
        rewritten.push(VariableDeclarator::new(
            declarator.span,
            declarator.kind,
            BindingPattern::new_binding_identifier(
                identity.span,
                allocator.alloc_str(&identity.name),
                &AstBuilder::new(allocator),
            ),
            NONE,
            Some(value),
            declarator.definite,
            &AstBuilder::new(allocator),
        ));
    }
    rewritten
}

fn rewrite_shared_pattern_declarator<'a>(
    allocator: &'a Allocator,
    declarator: VariableDeclarator<'a>,
    bindings: Vec<PatternBindingIdentity>,
    initializer: Expression<'a>,
    plans: &BTreeMap<BindingId, DerivedCreationRewrite>,
    identities: &SemanticIdentities,
    matched: &mut BTreeSet<BindingId>,
) -> Vec<VariableDeclarator<'a>> {
    let shared_binding = bindings
        .iter()
        .find(|identity| {
            plans.contains_key(&identity.binding) && !matched.contains(&identity.binding)
        })
        .expect("shared pattern rewrite has an unmatched derived binding");
    let shared_binding_id = shared_binding.binding;
    let shared_plan = plans
        .get(&shared_binding_id)
        .expect("shared pattern binding has a derived creation plan")
        .clone();
    let temporary = identities.pattern_temporary_name("destructure", declarator.span);
    let getter = pattern_tuple_getter_expression(
        allocator,
        declarator.id,
        initializer,
        &bindings,
        declarator.span,
    );
    let shared_value = derived_accessor_from_getter(
        allocator,
        getter,
        shared_plan.rewrite,
        &shared_plan.kept_locals,
        declarator.span,
    );
    let builder = AstBuilder::new(allocator);
    let mut rewritten = Vec::with_capacity(bindings.len() + 1);
    rewritten.push(VariableDeclarator::new(
        declarator.span,
        declarator.kind,
        BindingPattern::new_binding_identifier(
            declarator.span,
            allocator.alloc_str(&temporary),
            &builder,
        ),
        NONE,
        Some(shared_value),
        declarator.definite,
        &builder,
    ));

    for (index, identity) in bindings.into_iter().enumerate() {
        let getter = tuple_member_getter_expression(allocator, &temporary, index, declarator.span);
        let value = if identity.binding == shared_binding_id {
            matched.insert(identity.binding);
            getter
        } else if let Some(planned) = plans
            .get(&identity.binding)
            .filter(|_| !matched.contains(&identity.binding))
            .cloned()
        {
            matched.insert(identity.binding);
            derived_accessor_from_getter(allocator, getter, planned.rewrite, &[], declarator.span)
        } else {
            invoke_zero_parameter_getter(allocator, getter, declarator.span)
        };
        rewritten.push(VariableDeclarator::new(
            declarator.span,
            declarator.kind,
            BindingPattern::new_binding_identifier(
                identity.span,
                allocator.alloc_str(&identity.name),
                &builder,
            ),
            NONE,
            Some(value),
            declarator.definite,
            &builder,
        ));
    }
    rewritten
}

/// A memo runs on first use, after setup finished. Passing a local through a parameter of the
/// same name keeps the value it had at the declaration: `(k => useMemo(ctx, () => n() + k))(k)`.
fn derived_accessor_from_getter<'a>(
    allocator: &'a Allocator,
    getter: Expression<'a>,
    rewrite: CreationRewrite,
    kept_locals: &[String],
    span: Span,
) -> Expression<'a> {
    let builder = AstBuilder::new(allocator);
    let identifier =
        |name: &str| Expression::new_identifier(span, allocator.alloc_str(name), &builder);
    let accessor = if let Some(helper) = &rewrite.local {
        let context = rewrite.context.as_deref().map(identifier);
        let arguments = ArenaVec::from_iter_in(
            context.into_iter().chain([getter]).map(Argument::from),
            &allocator,
        );
        Expression::new_call_expression(span, identifier(helper), NONE, arguments, false, &builder)
    } else {
        getter
    };
    if kept_locals.is_empty() {
        return accessor;
    }
    let parameters = FormalParameters::boxed(
        span,
        FormalParameterKind::ArrowFormalParameters,
        ArenaVec::from_iter_in(
            kept_locals
                .iter()
                .map(|name| identifier_parameter(allocator, allocator.alloc_str(name), span)),
            &allocator,
        ),
        NONE,
        &builder,
    );
    let body = single_expression_body(allocator, accessor, span);
    let keep = Expression::new_arrow_function_expression(
        span, true, false, NONE, parameters, NONE, body, &builder,
    );
    let arguments = ArenaVec::from_iter_in(
        kept_locals
            .iter()
            .map(|name| Argument::from(identifier(name))),
        &allocator,
    );
    Expression::new_call_expression(span, keep, NONE, arguments, false, &builder)
}

/// `() => { const list = [...items()]; list.sort(); return list }`
pub(super) fn edited_getter_expression<'a>(
    allocator: &'a Allocator,
    name: &str,
    initializer: Expression<'a>,
    edits: Vec<Statement<'a>>,
    span: Span,
) -> Expression<'a> {
    let pattern = BindingPattern::new_binding_identifier(
        span,
        allocator.alloc_str(name),
        &AstBuilder::new(allocator),
    );
    block_getter_expression(allocator, pattern, initializer, edits, name, span)
}

fn pattern_getter_expression<'a>(
    allocator: &'a Allocator,
    pattern: BindingPattern<'a>,
    initializer: Expression<'a>,
    result: &str,
    span: Span,
) -> Expression<'a> {
    block_getter_expression(allocator, pattern, initializer, Vec::new(), result, span)
}

fn block_getter_expression<'a>(
    allocator: &'a Allocator,
    pattern: BindingPattern<'a>,
    initializer: Expression<'a>,
    edits: Vec<Statement<'a>>,
    result: &str,
    span: Span,
) -> Expression<'a> {
    let builder = AstBuilder::new(allocator);
    let declarator = VariableDeclarator::new(
        span,
        VariableDeclarationKind::Const,
        pattern,
        NONE,
        Some(initializer),
        false,
        &builder,
    );
    let mut declarations = ArenaVec::new_in(&allocator);
    declarations.push(declarator);
    let mut statements = ArenaVec::new_in(&allocator);
    statements.push(Statement::new_variable_declaration(
        span,
        VariableDeclarationKind::Const,
        declarations,
        false,
        &builder,
    ));
    statements.extend(edits);
    statements.push(Statement::new_return_statement(
        span,
        Some(Expression::new_identifier(
            span,
            allocator.alloc_str(result),
            &builder,
        )),
        &builder,
    ));
    let parameters = FormalParameters::boxed(
        span,
        FormalParameterKind::ArrowFormalParameters,
        ArenaVec::new_in(&allocator),
        NONE,
        &builder,
    );
    let body = FunctionBody::boxed(span, ArenaVec::new_in(&allocator), statements, &builder);
    Expression::new_arrow_function_expression(
        span, false, false, NONE, parameters, NONE, body, &builder,
    )
}

fn pattern_tuple_getter_expression<'a>(
    allocator: &'a Allocator,
    pattern: BindingPattern<'a>,
    initializer: Expression<'a>,
    bindings: &[PatternBindingIdentity],
    span: Span,
) -> Expression<'a> {
    let builder = AstBuilder::new(allocator);
    let declarator = VariableDeclarator::new(
        span,
        VariableDeclarationKind::Const,
        pattern,
        NONE,
        Some(initializer),
        false,
        &builder,
    );
    let mut declarations = ArenaVec::new_in(&allocator);
    declarations.push(declarator);
    let mut statements = ArenaVec::new_in(&allocator);
    statements.push(Statement::new_variable_declaration(
        span,
        VariableDeclarationKind::Const,
        declarations,
        false,
        &builder,
    ));
    let elements = ArenaVec::from_iter_in(
        bindings.iter().map(|identity| {
            ArrayExpressionElement::from(Expression::new_identifier(
                identity.span,
                allocator.alloc_str(&identity.name),
                &builder,
            ))
        }),
        &allocator,
    );
    statements.push(Statement::new_return_statement(
        span,
        Some(Expression::new_array_expression(span, elements, &builder)),
        &builder,
    ));
    let parameters = FormalParameters::boxed(
        span,
        FormalParameterKind::ArrowFormalParameters,
        ArenaVec::new_in(&allocator),
        NONE,
        &builder,
    );
    let body = FunctionBody::boxed(span, ArenaVec::new_in(&allocator), statements, &builder);
    Expression::new_arrow_function_expression(
        span, false, false, NONE, parameters, NONE, body, &builder,
    )
}

fn tuple_member_getter_expression<'a>(
    allocator: &'a Allocator,
    temporary: &str,
    index: usize,
    span: Span,
) -> Expression<'a> {
    let builder = AstBuilder::new(allocator);
    let tuple = Expression::new_call_expression(
        span,
        Expression::new_identifier(span, allocator.alloc_str(temporary), &builder),
        NONE,
        ArenaVec::new_in(&allocator),
        false,
        &builder,
    );
    let property = Expression::new_numeric_literal(
        span,
        f64::from(u32::try_from(index).expect("destructuring binding index fits u32")),
        None,
        oxc::syntax::number::NumberBase::Decimal,
        &builder,
    );
    let member = Expression::new_computed_member_expression(span, tuple, property, false, &builder);
    zero_parameter_expression_arrow(allocator, member, span)
}

fn invoke_zero_parameter_getter<'a>(
    allocator: &'a Allocator,
    getter: Expression<'a>,
    span: Span,
) -> Expression<'a> {
    Expression::new_call_expression(
        span,
        getter,
        NONE,
        ArenaVec::new_in(&allocator),
        false,
        &AstBuilder::new(allocator),
    )
}
