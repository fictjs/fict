//! Declarations and hook results that keep the value of setup although it depends on reactive
//! state.
//!
//! The compiler runs the initializer of a derived `const` again when its inputs change. It cannot
//! repeat an initializer that is itself an assignment or update, because that would repeat the
//! write, and it cannot derive a value from code whose reads it does not follow.
use super::*;
use oxc::ast::ast::{AssignmentExpression, SimpleAssignmentTarget};

/// Why a declaration keeps the value that its initializer had during setup.
enum Cause {
    Write,
    Opaque,
}

impl Cause {
    fn describe(&self) -> (&'static str, &'static str) {
        match self {
            Cause::Write => (
                "takes the result of an assignment that reads reactive state; setup runs the assignment once, so reactive consumers keep a one-time snapshot.",
                "derive the value in a `const` of its own instead of inside an assignment, or read an intentional snapshot with untrack(() => ...)",
            ),
            Cause::Opaque => (
                "takes the result of code that may read reactive state, but the compiler cannot follow which state it reads; setup runs the code once, so reactive consumers keep a one-time snapshot.",
                "run the code in JSX, where the value is used, or compute the value with a plain function of this component or hook",
            ),
        }
    }
}

impl<'a> LetSnapshots<'_, 'a> {
    /// Report the declarations that a reactive consumer reads, and the values that hooks return.
    pub(super) fn validate_initializers(&self, diagnostics: &mut Vec<Diagnostic>) {
        let nodes = self.semantic.nodes();
        for node in nodes.iter() {
            let (init, declarator) = match node.kind() {
                AstKind::VariableDeclarator(declarator) => (&declarator.init, Some(declarator)),
                AstKind::ReturnStatement(statement) => (&statement.argument, None),
                _ => continue,
            };
            let Some(init) = init else {
                continue;
            };
            let Some(owner) = invocation::owner(self.semantic, node.id()) else {
                continue;
            };
            let span = nodes.get_node(owner).kind().span();
            let Some(&hook) = self.owners.get(&(span.start, span.end)) else {
                continue;
            };
            let Some(declarator) = declarator else {
                if hook && !self.proven_read(init) && self.opaque_read(init) {
                    let (message, help) = Cause::Opaque.describe();
                    diagnostics.push(snapshot(
                        format!("This hook result {message}"),
                        help,
                        init.span(),
                    ));
                }
                continue;
            };
            let Some(cause) = self.single_run(declarator, init) else {
                continue;
            };
            for identifier in declarator.id.get_binding_identifiers() {
                let symbol = identifier.symbol_id();
                // A reassigned local is storage, which has its own diagnostic.
                if self.state.contains(&symbol)
                    || self.semantic.scoping().symbol_is_mutated(symbol)
                    || !self.has_consumer(symbol, owner, hook, declarator.span.end)
                {
                    continue;
                }
                let (message, help) = cause.describe();
                diagnostics.push(snapshot(
                    format!("`{}` {message}", identifier.name),
                    help,
                    declarator.span,
                ));
            }
        }
    }

    fn single_run(
        &self,
        declarator: &VariableDeclarator<'a>,
        init: &Expression<'a>,
    ) -> Option<Cause> {
        match init.get_inner_expression() {
            Expression::AssignmentExpression(assignment) => {
                return self
                    .assigned_value_reads(assignment)
                    .then_some(Cause::Write);
            }
            // `const before = count++` asks for the value of this moment.
            Expression::UpdateExpression(update) => {
                let member = !matches!(
                    update.argument,
                    SimpleAssignmentTarget::AssignmentTargetIdentifier(_)
                );
                return (member && self.reads_source(init, &mut BTreeSet::new()))
                    .then_some(Cause::Write);
            }
            _ => {}
        }
        if self.opaque_pattern(declarator, init) {
            return Some(Cause::Opaque);
        }
        // The arguments of a hook or factory are initial values.
        let initial = matches!(
            init.get_inner_expression(),
            Expression::CallExpression(call) if self.containers.contains(&source_span(call.span))
        );
        // A proven read makes the declaration derived, and then the code runs again.
        (!initial && !self.proven_read(init) && self.opaque_read(init)).then_some(Cause::Opaque)
    }

    /// Whether the result of `assignment` depends on reactive state other than the state that it
    /// writes. Writing state during setup is an action; its result is the value of this moment.
    fn assigned_value_reads(&self, assignment: &AssignmentExpression<'a>) -> bool {
        let mut written = BTreeSet::new();
        if let Some(id) = direct_assignment_target_identifier(&assignment.left)
            && let Some(symbol) = identifier_symbol(self.semantic.scoping(), id)
            && self.is_accessor(symbol)
        {
            written.insert(symbol);
        } else if !assignment.operator.is_assign()
            && assignment
                .left
                .as_simple_assignment_target()
                .is_some_and(|target| self.target_reads_source(target))
        {
            return true;
        }
        self.reads_source(&assignment.right, &mut written)
    }

    /// State, or an accessor that a hook returned.
    fn is_accessor(&self, symbol: SymbolId) -> bool {
        self.state.contains(&symbol)
            || matches!(
                self.semantic.symbol_declaration(symbol).kind(),
                AstKind::VariableDeclarator(declarator)
                    if matches!(
                        declarator.init.as_ref().map(Expression::get_inner_expression),
                        Some(Expression::CallExpression(call))
                            if self.containers.contains(&source_span(call.span))
                    )
            )
    }

    /// `box.total += 2` also reads the member that it writes.
    fn target_reads_source(&self, target: &SimpleAssignmentTarget<'a>) -> bool {
        match target.as_member_expression() {
            Some(member) => self.reads_source(member.object(), &mut BTreeSet::new()),
            None => target.get_identifier_name().is_some_and(|_| {
                matches!(target, SimpleAssignmentTarget::AssignmentTargetIdentifier(id)
                    if identifier_symbol(self.semantic.scoping(), id)
                        .is_some_and(|symbol| self.is_source(symbol, &mut BTreeSet::new())))
            }),
        }
    }
}

fn snapshot(message: String, help: &'static str, span: Span) -> Diagnostic {
    Diagnostic::new(
        DiagnosticCode::new("FICT-R006").expect("diagnostic literal"),
        DiagnosticSeverity::Warning,
        message,
    )
    .with_primary_span(source_span(span))
    .with_guarantee_class(GuaranteeClass::Fallback)
    .with_help(help)
}
