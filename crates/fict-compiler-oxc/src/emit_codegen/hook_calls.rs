//! Hooks keep state of their own, so setup calls each of them once. The output computes derived
//! values and JSX again, where a hook cannot run, and it can contain an expression twice. A hook
//! call in such a function moves in front of the statement of setup that contains it, and every
//! copy of the call becomes a read of the result.
use std::collections::BTreeSet;

use fict_diagnostics::SourceSpan;
use fict_emit::EmitProgram;
use oxc::{
    allocator::{Allocator, TakeIn, Vec as ArenaVec},
    ast::{
        AstBuilder, NONE,
        ast::{
            Argument, ArrowFunctionExpression, BindingIdentifier, BindingPattern, CallExpression,
            Expression, FormalParameters, Function, FunctionBody, IdentifierReference, Program,
            Statement, VariableDeclarationKind, VariableDeclarator,
        },
    },
    ast_visit::{Visit, VisitMut, walk, walk_mut},
    span::{GetSpan, Span},
    syntax::scope::ScopeFlags,
};

use super::semantic_identity::SemanticIdentities;

/// Whether the source of `span` contains a hook call that setup runs once.
pub(super) fn inside(emit: &EmitProgram, span: SourceSpan) -> bool {
    let mut calls = emit.hook_calls.iter();
    calls.any(|call| span.start() <= call.start() && call.end() <= span.end())
}

pub(super) fn hoist<'a>(
    allocator: &'a Allocator,
    program: &mut Program<'a>,
    emit: &EmitProgram,
    identities: &SemanticIdentities,
) {
    if emit.hook_calls.is_empty() {
        return;
    }
    HookCalls {
        allocator,
        identities,
        calls: &emit.hook_calls,
        authored: emit
            .functions
            .iter()
            .filter_map(|function| function.origin.primary_span)
            .map(|span| (span.start(), span.end()))
            .collect(),
        in_setup: false,
        moved: Vec::new(),
    }
    .visit_program(program);
}

/// The callback of `(helper.prepareChild ?? fallback)(() => renderRow())`, which runs on the spot.
fn prepared_callback<'c, 'a>(
    call: &'c CallExpression<'a>,
) -> Option<&'c ArrowFunctionExpression<'a>> {
    let Expression::LogicalExpression(callee) = call.callee.get_inner_expression() else {
        return None;
    };
    match (&callee.left, call.arguments.first()?) {
        (
            Expression::StaticMemberExpression(prepare),
            Argument::ArrowFunctionExpression(callback),
        ) if prepare.property.name == "prepareChild" => Some(callback),
        _ => None,
    }
}

struct HookCalls<'a, 'e> {
    allocator: &'a Allocator,
    identities: &'e SemanticIdentities,
    calls: &'e BTreeSet<SourceSpan>,
    authored: BTreeSet<(u32, u32)>,
    /// Whether the author wrote the function that runs the current statements.
    in_setup: bool,
    /// Calls that moved in front of a statement of the open lists, and the names of their results.
    moved: Vec<(Span, &'a str)>,
}

impl<'a, 'e> HookCalls<'a, 'e> {
    fn is_authored(&self, function: Span) -> bool {
        self.authored.contains(&(function.start, function.end))
    }

    /// The span of the hook call that `call` is or that it prepares.
    fn hook_call(&self, call: &CallExpression<'a>) -> Option<Span> {
        if let Some(callback) = prepared_callback(call) {
            return match callback.body.statements.first()? {
                Statement::ExpressionStatement(value) => match &value.expression {
                    Expression::CallExpression(call) => self.hook_call(call),
                    _ => None,
                },
                _ => None,
            };
        }
        // A generated read of the result has the span of the call, and so has what it calls.
        let callee = call.callee.span();
        let span = SourceSpan::new(call.span.start, call.span.end)?;
        let authored = call.span.start < callee.end && callee.end < call.span.end;
        (authored && self.calls.contains(&span)).then_some(call.span)
    }

    fn visit_function_with(&mut self, function: Span, walk: impl FnOnce(&mut Self)) {
        let in_setup = self.is_authored(function);
        let in_setup = std::mem::replace(&mut self.in_setup, in_setup);
        let moved = std::mem::take(&mut self.moved);
        walk(self);
        self.in_setup = in_setup;
        self.moved = moved;
    }

    /// Takes the calls that the output would repeat out of a statement or declarator, and returns
    /// the declarations that go in front of it.
    fn move_calls<N>(
        &mut self,
        node: &mut N,
        kind: VariableDeclarationKind,
        find: impl FnOnce(&mut RepeatedCalls<'_, 'a, 'e>, &N),
        replace: impl FnOnce(&mut MovedCalls<'_, 'a, 'e>, &mut N),
    ) -> Vec<VariableDeclarator<'a>> {
        let mut repeated = RepeatedCalls {
            hooks: self,
            generated: 0,
            repeated: 0,
            invoked: None,
            names: Vec::new(),
            calls: Vec::new(),
        };
        find(&mut repeated, node);
        let calls = repeated.calls;
        let mut moved = MovedCalls {
            hooks: self,
            calls,
            kind,
            declarations: Vec::new(),
        };
        if !moved.calls.is_empty() {
            replace(&mut moved, node);
        }
        moved.declarations
    }
}

impl<'a> VisitMut<'a> for HookCalls<'a, '_> {
    fn visit_function(&mut self, function: &mut Function<'a>, flags: ScopeFlags) {
        self.visit_function_with(function.span, |hooks| {
            walk_mut::walk_function(hooks, function, flags);
        });
    }

    fn visit_arrow_function_expression(&mut self, function: &mut ArrowFunctionExpression<'a>) {
        self.visit_function_with(function.span, |hooks| {
            walk_mut::walk_arrow_function_expression(hooks, function);
        });
        let body = &mut *function.body;
        if function.expression
            && body.statements.len() > 1
            && let Some(Statement::ExpressionStatement(value)) = body.statements.pop()
        {
            function.expression = false;
            body.statements.push(Statement::new_return_statement(
                body.span,
                Some(value.unbox().expression),
                &AstBuilder::new(self.allocator),
            ));
        }
    }

    fn visit_statements(&mut self, statements: &mut ArenaVec<'a, Statement<'a>>) {
        if !self.in_setup {
            return walk_mut::walk_statements(self, statements);
        }
        let outer = self.moved.len();
        for mut statement in statements.take_in(&self.allocator) {
            self.visit_statement(&mut statement);
            if let Statement::VariableDeclaration(declaration) = &mut statement {
                // An earlier declarator of the same declaration can be an argument of the call.
                for mut declarator in declaration.declarations.take_in(&self.allocator) {
                    let calls = self.move_calls(
                        &mut declarator,
                        declaration.kind,
                        |calls, declarator| calls.visit_variable_declarator(declarator),
                        |calls, declarator| calls.visit_variable_declarator(declarator),
                    );
                    declaration.declarations.extend(calls);
                    declaration.declarations.push(declarator);
                }
            } else {
                let calls = self.move_calls(
                    &mut statement,
                    VariableDeclarationKind::Const,
                    |calls, statement| calls.visit_statement(statement),
                    |calls, statement| calls.visit_statement(statement),
                );
                if let Some(call) = calls.first() {
                    statements.push(Statement::new_variable_declaration(
                        call.span,
                        VariableDeclarationKind::Const,
                        ArenaVec::from_iter_in(calls, &self.allocator),
                        false,
                        &AstBuilder::new(self.allocator),
                    ));
                }
            }
            statements.push(statement);
        }
        self.moved.truncate(outer);
    }
}

/// Finds the hook calls that generated functions would run again.
struct RepeatedCalls<'h, 'a, 'e> {
    hooks: &'h HookCalls<'a, 'e>,
    /// Generated functions around the current node, and those of them that do not run on the spot.
    generated: u32,
    repeated: u32,
    /// The function that the current call expression runs on the spot.
    invoked: Option<Span>,
    /// Names that the generated functions declare. A call that reads one of them has to stay.
    names: Vec<&'a str>,
    calls: Vec<Span>,
}

impl<'a> RepeatedCalls<'_, 'a, '_> {
    fn visit_function_with(
        &mut self,
        function: Span,
        parameters: &FormalParameters<'a>,
        body: &FunctionBody<'a>,
    ) {
        let on_the_spot = self.invoked.take() == Some(function);
        if self.hooks.is_authored(function) {
            return;
        }
        let names = self.names.len();
        self.generated += 1;
        self.repeated += u32::from(!on_the_spot);
        // `(step => memo(() => useCount(step)))(step)` keeps a local that changes later. In front
        // of the statement it still has this value.
        if !on_the_spot {
            self.visit_formal_parameters(parameters);
        }
        self.visit_function_body(body);
        self.repeated -= u32::from(!on_the_spot);
        self.generated -= 1;
        self.names.truncate(names);
    }
}

impl<'a> Visit<'a> for RepeatedCalls<'_, 'a, '_> {
    fn visit_function(&mut self, function: &Function<'a>, _flags: ScopeFlags) {
        if let Some(body) = &function.body {
            self.visit_function_with(function.span, &function.params, body);
        }
    }

    fn visit_arrow_function_expression(&mut self, function: &ArrowFunctionExpression<'a>) {
        self.visit_function_with(function.span, &function.params, &function.body);
    }

    fn visit_binding_identifier(&mut self, identifier: &BindingIdentifier<'a>) {
        if self.generated > 0 {
            self.names.push(identifier.name.as_str());
        }
    }

    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if self.repeated > 0
            && let Some(span) = self.hooks.hook_call(call)
        {
            let mut locals = LocalReads {
                names: &self.names,
                found: false,
            };
            locals.visit_call_expression(call);
            if !locals.found {
                self.calls.push(span);
            }
        }
        if let Some(callback) = prepared_callback(call) {
            self.invoked = Some(callback.span);
            return self.visit_arrow_function_expression(callback);
        }
        self.invoked = match call.callee.get_inner_expression() {
            Expression::ArrowFunctionExpression(function) if !function.r#async => {
                Some(function.span)
            }
            Expression::FunctionExpression(function)
                if !function.r#async && !function.generator =>
            {
                Some(function.span)
            }
            _ => None,
        };
        walk::walk_call_expression(self, call);
    }
}

struct LocalReads<'n, 'a> {
    names: &'n [&'a str],
    found: bool,
}

impl<'a> Visit<'a> for LocalReads<'_, 'a> {
    fn visit_identifier_reference(&mut self, identifier: &IdentifierReference<'a>) {
        self.found |= self.names.contains(&identifier.name.as_str());
    }
}

/// Replaces every copy of `calls` by a read of the local that holds the result.
struct MovedCalls<'h, 'a, 'e> {
    hooks: &'h mut HookCalls<'a, 'e>,
    calls: Vec<Span>,
    kind: VariableDeclarationKind,
    declarations: Vec<VariableDeclarator<'a>>,
}

impl<'a> VisitMut<'a> for MovedCalls<'_, 'a, '_> {
    fn visit_expression(&mut self, expression: &mut Expression<'a>) {
        let span = match expression {
            Expression::CallExpression(call) => self.hooks.hook_call(call),
            _ => None,
        };
        let Some(index) = self.calls.iter().position(|call| Some(*call) == span) else {
            return walk_mut::walk_expression(self, expression);
        };
        // A hook call among the arguments moves first.
        let span = self.calls.swap_remove(index);
        walk_mut::walk_expression(self, expression);
        self.calls.push(span);
        let allocator = self.hooks.allocator;
        let builder = AstBuilder::new(allocator);
        let known = self.hooks.moved.iter().find(|(call, _)| *call == span);
        let known = known.map(|(_, name)| *name);
        let name = known.unwrap_or_else(|| {
            allocator.alloc_str(&self.hooks.identities.pattern_temporary_name("hook", span))
        });
        let result = Expression::new_identifier(span, name, &builder);
        let call = std::mem::replace(expression, result);
        if known.is_none() {
            self.hooks.moved.push((span, name));
            self.declarations.push(VariableDeclarator::new(
                span,
                self.kind,
                BindingPattern::new_binding_identifier(span, name, &builder),
                NONE,
                Some(call),
                false,
                &builder,
            ));
        }
    }
}
