//! Prove scalar derivations and logical consumers before generated namespace copies.
//! Only total scalar expressions over closed numeric component signals may cross a getter.
//! This deliberately does not infer purity from result types or TypeScript annotations.

use super::{DerivedCreationRewrite, SemanticIdentities};
use fict_emit::{EmitOperation, EmitProgram, RuntimeHelper};
use fict_hir::{BindingId, FunctionKind};
use oxc::{
    ast::ast::{
        ArrowFunctionExpression, AssignmentExpression, AssignmentTarget, BindingPattern,
        CallExpression, Expression, Function, FunctionBody, IdentifierReference, JSXChild,
        JSXElement, JSXElementName, Program, ReturnStatement, SimpleAssignmentTarget, Statement,
        UpdateExpression, VariableDeclarationKind, VariableDeclarator,
    },
    ast_visit::{Visit, walk},
    span::{GetSpan, Span},
    syntax::{
        operator::{BinaryOperator, UnaryOperator},
        scope::ScopeFlags,
    },
};
use std::collections::{BTreeMap, BTreeSet, VecDeque};

type Location = (u32, u32);
type Dependencies = BTreeSet<BindingId>;
pub(super) type JsxInlineReads = BTreeMap<Location, JsxInlineRead>;

#[derive(Default)]
pub(super) struct DerivedReadProofs {
    pub jsx_reads: JsxInlineReads,
    pub text: TextProofs,
    pub unused: BTreeSet<BindingId>,
}

// A text-valued prop can keep its existing getter. Establishing its
// representation never authorizes inlining the read across components.
#[derive(Default)]
pub(super) struct TextProofs {
    pub children: BTreeSet<Location>,
    pub bindings: BTreeSet<BindingId>,
}

pub(super) struct JsxInlineRead {
    pub binding: BindingId,
    pub name: String,
}

struct Definition {
    name: String,
    owner: Option<Location>,
    start: u32,
    end: u32,
    inputs: Option<Dependencies>,
    text: bool,
}

struct Consumer {
    owner: Option<Location>,
    location: Location,
    returned: bool,
}

pub(super) fn analyze(
    program: &Program<'_>,
    identities: &SemanticIdentities,
    emit: &EmitProgram,
    creations: &BTreeMap<BindingId, DerivedCreationRewrite>,
    text_bindings: bool,
) -> DerivedReadProofs {
    if !emit.optimize
        || emit.preview
        || (creations.is_empty() && !text_bindings)
        || identities.has_reserved_name("eval")
    {
        return DerivedReadProofs::default();
    }
    let mut states = BTreeMap::new();
    for function in &emit.functions {
        if function.kind != FunctionKind::Component {
            continue;
        }
        for operation in &function.operations {
            if let EmitOperation::CreateReactive {
                slot,
                helper: RuntimeHelper::UseSignal,
                origin,
                ..
            } = operation
                && let Some(binding) = function
                    .slots
                    .get(slot.as_usize())
                    .and_then(|slot| slot.binding)
                && let Some(span) = origin.primary_span
            {
                states.insert(binding, (span.start(), span.end()));
            }
        }
    }
    if states.is_empty() {
        return DerivedReadProofs::default();
    }
    let mut collector = ProofCollector {
        identities,
        creations,
        component_roots: emit
            .functions
            .iter()
            .flat_map(|function| &function.operations)
            .filter_map(|operation| match operation {
                EmitOperation::Return {
                    component_root: Some(fict_emit::ComponentRoot::Reactive),
                    origin,
                    ..
                } => origin.primary_span.map(|span| (span.start(), span.end())),
                _ => None,
            })
            .collect(),
        states,
        text: text_bindings.then(TextStates::default),
        initial: BTreeSet::new(),
        initialized_at: BTreeMap::new(),
        writes: BTreeMap::new(),
        recognized_writes: BTreeSet::new(),
        invalid: BTreeSet::new(),
        definitions: BTreeMap::new(),
        references: BTreeMap::new(),
        jsx_reads: BTreeSet::new(),
        owner: None,
        depth: 0,
        returned: false,
        intrinsic: true,
    };
    collector.visit_program(program);

    let mut proofs = DerivedReadProofs::default();
    let mut expressions = Vec::new();
    if let Some(text) = collector.text {
        expressions = text.expressions;
        proofs.text.bindings = text.initial;
        proofs.text.bindings.retain(|binding| {
            !text.other_writes.contains(binding) && !collector.invalid.contains(binding)
        });
        for (location, binding) in text.children {
            if proofs.text.bindings.contains(&binding) {
                proofs.text.children.insert(location);
            }
        }
    }
    if collector.definitions.is_empty() && expressions.is_empty() {
        return proofs;
    }
    let mut scalars = collector.initial;
    let mut invalid: VecDeque<_> = collector.invalid.into_iter().collect();
    let mut dependents: BTreeMap<BindingId, BTreeSet<BindingId>> = BTreeMap::new();
    for (binding, writes) in &collector.writes {
        for inputs in writes {
            let Some(inputs) = inputs else {
                invalid.push_back(*binding);
                continue;
            };
            for input in inputs {
                if !scalars.contains(input) {
                    invalid.push_back(*binding);
                }
                dependents.entry(*input).or_default().insert(*binding);
            }
        }
    }
    // Every signal starts with a scalar literal. Invalidate unsupported writes and their
    // dependents once; safe write cycles preserve the invariant without repeated rescans.
    while let Some(binding) = invalid.pop_front() {
        if scalars.remove(&binding)
            && let Some(users) = dependents.remove(&binding)
        {
            invalid.extend(users);
        }
    }
    let total = |inputs: &Dependencies, scope: Option<Location>, start: u32| {
        !inputs.is_empty()
            && inputs.is_subset(&scalars)
            && inputs.iter().all(|binding| {
                collector
                    .initialized_at
                    .get(binding)
                    .is_some_and(|(owner, end)| *owner == scope && *end <= start)
            })
    };
    for (span, owner, inputs) in expressions {
        if total(&inputs, owner, span.0) {
            proofs.text.children.insert(span);
        }
    }
    for (binding, definition) in collector.definitions {
        let references = collector
            .references
            .get(&binding)
            .map_or(&[][..], Vec::as_slice);
        if references.len() > 1 {
            continue;
        }
        if !definition
            .inputs
            .is_some_and(|inputs| total(&inputs, definition.owner, definition.start))
        {
            continue;
        }
        if references.is_empty() {
            // Elide only materialized implicit memos, under the same source/value proof.
            // A second check on the rewritten AST must still find no generated consumers.
            if creations
                .get(&binding)
                .is_some_and(|creation| creation.rewrite.local.is_some())
            {
                proofs.unused.insert(binding);
            }
            continue;
        }
        let reference = &references[0];
        if reference.returned
            && reference.owner == definition.owner
            && definition.end <= reference.location.0
        {
            if definition.text {
                proofs.text.bindings.insert(binding);
            }
            if !collector.jsx_reads.contains(&reference.location) {
                continue;
            }
            if definition.text {
                proofs.text.children.insert(reference.location);
            }
            proofs.jsx_reads.insert(
                reference.location,
                JsxInlineRead {
                    binding,
                    name: definition.name,
                },
            );
        }
    }
    proofs
}

/// Direct reads need text on every write. Expressions also need the closed
/// input proof used for memo inlining, since a getter or coercion could own
/// effects. Booleans and null are valid inputs but remove a JSX child.
#[derive(Default)]
struct TextStates {
    initial: BTreeSet<BindingId>,
    other_writes: BTreeSet<BindingId>,
    children: Vec<(Location, BindingId)>,
    expressions: Vec<(Location, Option<Location>, Dependencies)>,
}

fn produces_text(value: &Expression<'_>) -> bool {
    match value.get_inner_expression() {
        Expression::NumericLiteral(_)
        | Expression::BigIntLiteral(_)
        | Expression::StringLiteral(_)
        | Expression::TemplateLiteral(_) => true,
        Expression::BinaryExpression(binary) => binary.operator.is_arithmetic(),
        Expression::UnaryExpression(unary) => unary.operator.is_arithmetic(),
        _ => false,
    }
}

struct ProofCollector<'p> {
    text: Option<TextStates>,
    identities: &'p SemanticIdentities,
    creations: &'p BTreeMap<BindingId, DerivedCreationRewrite>,
    component_roots: BTreeSet<Location>,
    states: BTreeMap<BindingId, Location>,
    initial: BTreeSet<BindingId>,
    initialized_at: BTreeMap<BindingId, (Option<Location>, u32)>,
    writes: BTreeMap<BindingId, Vec<Option<Dependencies>>>,
    recognized_writes: BTreeSet<Location>,
    invalid: BTreeSet<BindingId>,
    definitions: BTreeMap<BindingId, Definition>,
    references: BTreeMap<BindingId, Vec<Consumer>>,
    jsx_reads: BTreeSet<Location>,
    owner: Option<Location>,
    depth: usize,
    returned: bool,
    intrinsic: bool,
}

impl ProofCollector<'_> {
    fn dependencies(&self, expression: &Expression<'_>) -> Option<Dependencies> {
        // State stays number/boolean/nullish. Reject string recurrences whose concatenation
        // can grow without a static bound and throw an observable invalid-string-length error.
        scalar_dependencies(expression, self.identities, &self.states, false)
    }

    fn write(
        &mut self,
        identifier: &IdentifierReference<'_>,
        assignment: Option<&AssignmentExpression<'_>>,
    ) {
        if let Some(binding) = self.identities.binding_for_reference(identifier)
            && self.states.contains_key(&binding)
        {
            self.recognized_writes.insert(location(identifier.span));
            if let Some(text) = &mut self.text
                && let Some(assignment) = assignment
                && !assignment.operator.is_arithmetic()
                && !produces_text(&assignment.right)
            {
                text.other_writes.insert(binding);
            }
            let inputs = match assignment {
                Some(assignment) => self.dependencies(&assignment.right),
                None => Some(BTreeSet::new()),
            };
            self.writes.entry(binding).or_default().push(inputs);
        }
    }
}

impl<'a> Visit<'a> for ProofCollector<'_> {
    fn visit_function(&mut self, function: &Function<'a>, flags: ScopeFlags) {
        let previous = (self.owner, self.returned, self.intrinsic);
        self.owner = Some(location(function.span));
        self.returned = false;
        self.intrinsic = true;
        walk::walk_function(self, function, flags);
        (self.owner, self.returned, self.intrinsic) = previous;
    }

    fn visit_arrow_function_expression(&mut self, function: &ArrowFunctionExpression<'a>) {
        let previous = (self.owner, self.returned, self.intrinsic);
        self.owner = Some(location(function.span));
        self.returned = false;
        self.intrinsic = true;
        walk::walk_arrow_function_expression(self, function);
        (self.owner, self.returned, self.intrinsic) = previous;
    }

    fn visit_function_body(&mut self, body: &FunctionBody<'a>) {
        let previous = self.depth;
        self.depth = 0;
        walk::walk_function_body(self, body);
        self.depth = previous;
    }

    fn visit_statement(&mut self, statement: &Statement<'a>) {
        self.depth += 1;
        walk::walk_statement(self, statement);
        self.depth -= 1;
    }

    fn visit_return_statement(&mut self, statement: &ReturnStatement<'a>) {
        let previous = self.returned;
        self.returned = self.depth == 1;
        if self.component_roots.contains(&location(statement.span))
            && let Some(Expression::Identifier(identifier)) = statement
                .argument
                .as_ref()
                .map(Expression::get_inner_expression)
        {
            self.jsx_reads.insert(location(identifier.span));
        }
        walk::walk_return_statement(self, statement);
        self.returned = previous;
    }

    fn visit_variable_declarator(&mut self, declarator: &VariableDeclarator<'a>) {
        if let BindingPattern::BindingIdentifier(identifier) = &declarator.id
            && let Some(binding) = identifier
                .symbol_id
                .get()
                .and_then(|id| self.identities.binding_for_symbol(id))
            && let Some(initializer) = &declarator.init
        {
            if self.depth == 1
                && let Expression::CallExpression(call) = initializer.get_inner_expression()
                && self.states.get(&binding) == Some(&location(call.span))
                && let Some(argument) = call
                    .arguments
                    .first()
                    .and_then(|argument| argument.as_expression())
            {
                if let Some(text) = &mut self.text
                    && declarator.kind != VariableDeclarationKind::Var
                    && call.arguments.len() == 1
                    && produces_text(argument)
                {
                    text.initial.insert(binding);
                }
                if self
                    .dependencies(argument)
                    .is_some_and(|inputs| inputs.is_empty())
                {
                    self.initial.insert(binding);
                    self.initialized_at
                        .insert(binding, (self.owner, declarator.span.end));
                }
            }
            if self.depth == 1
                && declarator.kind == VariableDeclarationKind::Const
                && let Some(creation) = self.creations.get(&binding)
                && if identifier.name.starts_with("__") {
                    creation.inline_compiler_names
                } else {
                    creation.inline_user_names
                }
            {
                self.definitions.insert(
                    binding,
                    Definition {
                        name: identifier.name.to_string(),
                        owner: self.owner,
                        start: declarator.span.start,
                        end: declarator.span.end,
                        text: self.text.is_some() && produces_text(initializer),
                        inputs: scalar_dependencies(
                            initializer,
                            self.identities,
                            &self.states,
                            true,
                        ),
                    },
                );
            }
        }
        walk::walk_variable_declarator(self, declarator);
    }

    fn visit_assignment_expression(&mut self, assignment: &AssignmentExpression<'a>) {
        if let AssignmentTarget::AssignmentTargetIdentifier(identifier) = &assignment.left {
            self.write(identifier, Some(assignment));
        }
        walk::walk_assignment_expression(self, assignment);
    }

    fn visit_update_expression(&mut self, update: &UpdateExpression<'a>) {
        if let SimpleAssignmentTarget::AssignmentTargetIdentifier(identifier) = &update.argument {
            self.write(identifier, None);
        }
        walk::walk_update_expression(self, update);
    }

    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        // Manual calls or writes to a macro binding do not have this closed value contract.
        if let Expression::Identifier(identifier) = call.callee.get_inner_expression()
            && let Some(binding) = self.identities.binding_for_reference(identifier)
            && self.states.contains_key(&binding)
        {
            self.invalid.insert(binding);
        }
        walk::walk_call_expression(self, call);
    }

    fn visit_identifier_reference(&mut self, identifier: &IdentifierReference<'a>) {
        let Some(binding) = self.identities.binding_for_reference(identifier) else {
            return;
        };
        let span = location(identifier.span);
        if self.states.contains_key(&binding)
            && self.identities.reference_is_write(identifier)
            && !self.recognized_writes.contains(&span)
        {
            self.invalid.insert(binding);
        }
        if self.creations.contains_key(&binding) {
            self.references.entry(binding).or_default().push(Consumer {
                owner: self.owner,
                location: span,
                returned: self.returned,
            });
        }
    }

    fn visit_jsx_element(&mut self, element: &JSXElement<'a>) {
        let previous = self.intrinsic;
        self.intrinsic &= matches!(&element.opening_element.name, JSXElementName::Identifier(_));
        if self.intrinsic {
            for child in &element.children {
                let JSXChild::ExpressionContainer(container) = child else {
                    continue;
                };
                let Some(value) = container.expression.as_expression() else {
                    continue;
                };
                if let Expression::Identifier(identifier) = value.get_inner_expression() {
                    let span = location(identifier.span);
                    if !self.creations.is_empty() {
                        self.jsx_reads.insert(span);
                    }
                    if let Some(text) = &mut self.text
                        && let Some(binding) = self.identities.binding_for_reference(identifier)
                        && self.states.contains_key(&binding)
                    {
                        text.children.push((span, binding));
                    }
                } else if let Some(text) = &mut self.text
                    && produces_text(value)
                    && let Some(inputs) =
                        scalar_dependencies(value, self.identities, &self.states, true)
                    && !inputs.is_empty()
                {
                    text.expressions
                        .push((location(value.span()), self.owner, inputs));
                }
            }
        }
        walk::walk_jsx_element(self, element);
        self.intrinsic = previous;
    }
}

fn scalar_dependencies(
    expression: &Expression<'_>,
    identities: &SemanticIdentities,
    states: &BTreeMap<BindingId, Location>,
    strings: bool,
) -> Option<Dependencies> {
    let combine = |expressions: &[&Expression<'_>]| {
        let mut inputs = BTreeSet::new();
        for expression in expressions {
            inputs.extend(scalar_dependencies(
                expression, identities, states, strings,
            )?);
        }
        Some(inputs)
    };
    match expression.get_inner_expression() {
        Expression::NumericLiteral(_)
        | Expression::BooleanLiteral(_)
        | Expression::NullLiteral(_) => Some(BTreeSet::new()),
        Expression::StringLiteral(_) if strings => Some(BTreeSet::new()),
        Expression::Identifier(identifier) => identities
            .binding_for_reference(identifier)
            .filter(|binding| states.contains_key(binding))
            .map(|binding| BTreeSet::from([binding])),
        Expression::UnaryExpression(unary)
            if unary.operator != UnaryOperator::Delete
                && (strings || unary.operator != UnaryOperator::Typeof) =>
        {
            combine(&[&unary.argument])
        }
        Expression::BinaryExpression(binary)
            if !matches!(
                binary.operator,
                BinaryOperator::In | BinaryOperator::Instanceof
            ) =>
        {
            combine(&[&binary.left, &binary.right])
        }
        Expression::LogicalExpression(logical) => combine(&[&logical.left, &logical.right]),
        Expression::ConditionalExpression(conditional) => combine(&[
            &conditional.test,
            &conditional.consequent,
            &conditional.alternate,
        ]),
        Expression::SequenceExpression(sequence) => {
            combine(&sequence.expressions.iter().collect::<Vec<_>>())
        }
        Expression::TemplateLiteral(template) if strings => {
            combine(&template.expressions.iter().collect::<Vec<_>>())
        }
        _ => None,
    }
}

fn location(span: Span) -> Location {
    (span.start, span.end)
}
