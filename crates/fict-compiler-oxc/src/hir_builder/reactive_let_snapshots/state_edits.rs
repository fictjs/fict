//! Code that changes a `$state` value or a derived container in place.
//!
//! `const add = (list, item) => { list.push(item) }; add(items, item)` changes the array of a
//! `$state` value. The setter never runs, so no consumer updates. The direct form
//! `items.push(item)` has its own check; this one follows the value into the parameter of a local
//! function, into new containers that hold it, and into writers such as `Object.assign`.
//!
//! A derived container has no setter at all. After `const open = items.filter(isOpen)`, a handler
//! that runs `open.push(item)` changes a result that is thrown away at the next update.
use super::mutations::Edit;
use super::*;
use invocation::owner;
use value_origins::Origin;

impl<'a> LetSnapshots<'_, 'a> {
    /// Reports the edits that need the whole file to be found, and returns the other ones that
    /// change a `$state` value.
    pub(super) fn validate_state_edits(
        &self,
        diagnostics: &mut Vec<Diagnostic>,
    ) -> Vec<SourceSpan> {
        let mut direct = Vec::new();
        let mut reported = BTreeSet::new();
        for edit in self.edits().values() {
            if !self.changes_unknown(edit) {
                continue;
            }
            let arguments = self.edited_arguments(edit);
            if arguments.is_empty() && self.edits_state(edit) {
                let site = self.semantic.nodes().get_node(edit.site);
                direct.push(source_span(site.kind().span()));
            }
            for (argument, name) in arguments {
                if reported.insert((argument.start, argument.end)) {
                    diagnostics.push(state_edit(argument, name));
                }
            }
            for argument in self.edited_derivation(edit) {
                if reported.insert((argument.start, argument.end)) {
                    diagnostics.push(derived_edit(argument));
                }
            }
        }
        direct
    }

    /// Whether `edit` changes an object that a `$state` value holds.
    pub(super) fn edits_state(&self, edit: &Edit<'a>) -> bool {
        self.changes_unknown(edit) && self.origins.origin(edit.receiver) == Origin::State
    }

    /// The expressions that name a derived container which `edit` changes after setup.
    fn edited_derivation(&self, edit: &Edit<'a>) -> Vec<Span> {
        let mut edited = vec![(edit.receiver, edit.site)];
        if let Some((function, index, _)) = self.edited_parameter(edit.receiver) {
            let calls = self.calls_of(function).into_iter();
            edited = calls
                .filter(|(_, callback)| callback.is_none())
                .filter_map(|(call, _)| {
                    let argument = call.arguments.get(index)?.as_expression()?;
                    Some((argument, call.node_id()))
                })
                .collect();
        }
        edited
            .into_iter()
            .filter(|&(value, site)| {
                // The members of an object literal are read-only aliases with their own check.
                let Expression::Identifier(id) = value.get_inner_expression() else {
                    return false;
                };
                identifier_symbol(self.semantic.scoping(), id).is_some_and(|symbol| {
                    let memo = || {
                        self.memo_container(symbol)
                            .filter(|_| edit.method.is_some())
                    };
                    self.derived_container(symbol)
                        .or_else(memo)
                        .is_some_and(|(home, hook)| {
                            let start = self.semantic.symbol_declaration(symbol).kind().span().end;
                            let used =
                                || self.has_consumer(symbol, home, hook, start).then_some(());
                            self.setup_sites(site, home, None).is_empty()
                                && (self.recomputed(symbol).is_some()
                                    || !self.has_alias_check(edit, symbol))
                                && self.find_stale(hook, used).is_some()
                        })
                })
            })
            .map(|(value, _)| value.span())
            .collect()
    }

    /// The values that the `$memo` of a declaration returns.
    fn memo_results(&self, symbol: SymbolId) -> Vec<&'a Expression<'a>> {
        let declaration = self.semantic.symbol_declaration(symbol).kind();
        let AstKind::VariableDeclarator(declarator) = declaration else {
            return Vec::new();
        };
        match declarator
            .init
            .as_ref()
            .map(Expression::get_inner_expression)
        {
            Some(Expression::CallExpression(call))
                if self.owned_calls.contains(&(call.span.start, call.span.end)) =>
            {
                let callback = call.arguments.first().and_then(Argument::as_expression);
                callback.map_or_else(Vec::new, |callback| {
                    literal_members::results(self.semantic, callback)
                })
            }
            _ => Vec::new(),
        }
    }

    /// The component or hook whose `$memo` creates the container that `symbol` holds.
    fn memo_container(&self, symbol: SymbolId) -> Option<(NodeId, bool)> {
        let creates = self
            .memo_results(symbol)
            .into_iter()
            .any(|result| self.creates_container(result));
        let home = owner(self.semantic, self.semantic.symbol_declaration(symbol).id())?;
        let &hook = self.owners.get(&self.function_key(home))?;
        creates.then_some((home, hook))
    }

    /// Whether `edit` assigns a member of an object literal, which is a read-only alias.
    fn has_alias_check(&self, edit: &Edit<'a>, symbol: SymbolId) -> bool {
        let AstKind::VariableDeclarator(declarator) =
            self.semantic.symbol_declaration(symbol).kind()
        else {
            return false;
        };
        edit.method.is_none()
            && matches!(
                declarator.init.as_ref().map(Expression::get_inner_expression),
                Some(Expression::ObjectExpression(object)) if !object
                    .properties
                    .iter()
                    .any(|property| matches!(property, OxcObjectPropertyKind::SpreadProperty(_)))
            )
    }

    /// The arguments that hand state to the function that makes `edit`, with its name.
    fn edited_arguments(&self, edit: &Edit<'a>) -> Vec<(Span, Option<String>)> {
        let Some((function, index, name)) = self.edited_parameter(edit.receiver) else {
            return Vec::new();
        };
        self.calls_of(function)
            .into_iter()
            .filter(|(_, callback)| callback.is_none())
            .filter_map(|(call, _)| call.arguments.get(index)?.as_expression())
            .filter(|argument| self.origins.origin(argument) == Origin::State)
            .map(|argument| (argument.span(), name.clone()))
            .collect()
    }

    /// The parameter that `receiver` starts from: its function, position and function name.
    fn edited_parameter(
        &self,
        receiver: &Expression<'a>,
    ) -> Option<(NodeId, usize, Option<String>)> {
        let symbol = self.root_symbol(receiver)?;
        let declaration = self.semantic.symbol_declaration(symbol);
        let AstKind::FormalParameter(parameter) = declaration.kind() else {
            return None;
        };
        if self.semantic.scoping().symbol_is_mutated(symbol) {
            return None;
        }
        let function = owner(self.semantic, declaration.id())?;
        let kind = self.semantic.nodes().get_node(function).kind();
        let (parameters, _) = invocation::synchronous(kind)?;
        let index = parameters
            .items
            .iter()
            .position(|item| item.node_id == parameter.node_id)?;
        let name = match (kind, literal_members::outer(self.semantic, function).1) {
            (AstKind::Function(f), _) if f.id.is_some() => f.id.as_ref().map(|id| id.name),
            (_, AstKind::VariableDeclarator(d)) => d.id.get_binding_identifier().map(|id| id.name),
            _ => None,
        };
        Some((function, index, name.map(|name| name.to_string())))
    }
}

fn derived_edit(value: Span) -> Diagnostic {
    Diagnostic::new(
        DiagnosticCode::new("FICT-M").expect("diagnostic literal"),
        DiagnosticSeverity::Warning,
        "this code changes a derived value in place, which does not notify its reactive consumers; the change is lost when the value is computed again",
    )
    .with_primary_span(source_span(value))
    .with_guarantee_class(GuaranteeClass::Fallback)
    .with_help(
        "change the $state that the value is computed from, or keep the additional data in its own $state",
    )
}

fn state_edit(argument: Span, function: Option<String>) -> Diagnostic {
    let subject = function.map_or_else(|| "this call".to_owned(), |name| format!("`{name}`"));
    Diagnostic::new(
        DiagnosticCode::new("FICT-M").expect("diagnostic literal"),
        DiagnosticSeverity::Warning,
        format!(
            "{subject} changes this $state value in place, which does not notify its reactive consumers"
        ),
    )
    .with_primary_span(source_span(argument))
    .with_guarantee_class(GuaranteeClass::Fallback)
    .with_help(
        "assign a changed copy, for example `items = [...items, item]`, or use $store for state that is changed in place",
    )
}
