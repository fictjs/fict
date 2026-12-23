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
    /// `const busy = usePosts().loading`
    Called,
    /// The initializer reads state, and also changes something that has to change once.
    Ordered,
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
                "declare the value as `const value = $memo(() => ...)`, which runs the code again when the state that it reads changes, run the code in JSX, or take an intentional snapshot with untrack(() => ...)",
            ),
            Cause::Called => (
                "takes a member of a hook result in the expression that calls the hook; the hook runs once, so reactive consumers keep a one-time snapshot.",
                "assign the hook result to a `const` first, then read the member from that `const`",
            ),
            Cause::Ordered => (
                "takes the result of a function that reads reactive state, but the function or a later statement also changes something else; setup runs the function once, so reactive consumers keep a one-time snapshot.",
                "compute the value in a function that changes nothing outside of itself, or take an intentional snapshot with untrack(() => ...)",
            ),
        }
    }
}

impl<'a> LetSnapshots<'_, 'a> {
    /// Report the declarations that a reactive consumer reads, and the values that hooks return.
    pub(super) fn validate_initializers(&self, diagnostics: &mut Vec<Diagnostic>) {
        let nodes = self.semantic.nodes();
        for node in nodes.iter() {
            let owner = invocation::owner(self.semantic, node.id());
            let (owner, init, declarator) = match node.kind() {
                AstKind::VariableDeclarator(declarator) => {
                    (owner, declarator.init.as_ref(), Some(declarator))
                }
                AstKind::ReturnStatement(statement) => (owner, statement.argument.as_ref(), None),
                // `const useBeta = () => useContext(Flags).beta`
                AstKind::ArrowFunctionExpression(function) => {
                    (Some(node.id()), function.get_expression(), None)
                }
                _ => continue,
            };
            let (Some(owner), Some(init)) = (owner, init) else {
                continue;
            };
            let span = nodes.get_node(owner).kind().span();
            let Some(&hook) = self.owners.get(&(span.start, span.end)) else {
                continue;
            };
            let Some(declarator) = declarator else {
                for value in returned_values(init).into_iter().filter(|_| hook) {
                    if !self.proven_read(value)
                        && let Some(cause) = self.opaque_cause(value)
                    {
                        let (message, help) = cause.describe();
                        diagnostics.push(snapshot(
                            format!("This hook result {message}"),
                            help,
                            value.span(),
                        ));
                    }
                }
                continue;
            };
            // A declaration inside a live region is evaluated again with the region.
            let Some(cause) = self
                .single_run(declarator, init)
                .filter(|_| !self.in_live_region(declarator.span))
            else {
                continue;
            };
            for identifier in declarator.id.get_binding_identifiers() {
                let symbol = identifier.symbol_id();
                let start = declarator.span.end;
                // A reassigned local is storage, which has its own diagnostic.
                if self.state.contains(&symbol) || self.semantic.scoping().symbol_is_mutated(symbol)
                {
                    continue;
                }
                let callable = self.takes_member_of_outside_hook(declarator, init);
                let consumer = self.find_stale(hook, || {
                    self.has_value_consumer(symbol, (owner, hook), start, callable)
                        .then_some(())
                });
                if consumer.is_none() {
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

    /// Report the branches of a component or hook that opaque code selects.
    pub(super) fn validate_conditions(&self, diagnostics: &mut Vec<Diagnostic>) {
        let nodes = self.semantic.nodes();
        for node in nodes.iter() {
            // `switch (true) { case cart.isEmpty(): return <Empty /> }`
            let (branch, test) = match node.kind() {
                AstKind::SwitchCase(case) => (nodes.parent_id(node.id()), case.test.as_ref()),
                kind => (node.id(), condition(kind)),
            };
            let Some(test) = test else {
                continue;
            };
            let Some(owner) = invocation::owner(self.semantic, node.id()) else {
                continue;
            };
            if self.owners.contains_key(&self.function_key(owner))
                && !self.proven_read(test)
                && self.opaque_read(test)
                && self.leaves_owner(branch, owner)
            {
                let (message, help) = Cause::Opaque.describe();
                diagnostics.push(snapshot(
                    format!("This condition {message}"),
                    help,
                    test.span(),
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
        if self.ordered.contains(&declarator.node_id())
            && self.evaluates_source(init, &mut BTreeSet::new())
        {
            return Some(Cause::Ordered);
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
        if initial || self.proven_read(init) {
            return None;
        }
        self.opaque_cause(init)
    }

    fn opaque_cause(&self, value: &Expression<'a>) -> Option<Cause> {
        self.opaque_read(value).then(|| {
            if self.reads_called_hook(value) {
                Cause::Called
            } else {
                Cause::Opaque
            }
        })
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

/// The values that a hook returns separately, as members of a literal.
fn returned_values<'r, 'a>(result: &'r Expression<'a>) -> Vec<&'r Expression<'a>> {
    let members: Option<Vec<_>> = match result.get_inner_expression() {
        Expression::ObjectExpression(object) => object
            .properties
            .iter()
            .map(|property| match property {
                OxcObjectPropertyKind::ObjectProperty(property) => Some(&property.value),
                OxcObjectPropertyKind::SpreadProperty(_) => None,
            })
            .collect(),
        Expression::ArrayExpression(array) => array
            .elements
            .iter()
            .map(|element| element.as_expression())
            .collect(),
        _ => None,
    };
    members.map_or_else(
        || vec![result],
        |members| members.into_iter().flat_map(returned_values).collect(),
    )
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
