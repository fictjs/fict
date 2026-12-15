//! A closed local signal or store may replace its array while retaining native map semantics.
//! Prove the possible writes and uses before passing a getter to the keyed list emitter.
use super::*;

mod nested;

#[derive(Clone, Copy)]
enum Container<'a> {
    State,
    Signal,
    Store(Option<&'a str>),
}

/// Keyed list receivers: closed arrays whose values are proven plain Arrays, and getter calls of
/// signals whose value the runtime must check before using keyed rows.
#[derive(Debug, Default)]
pub(super) struct ListReceiverFacts {
    pub(super) closed: BTreeMap<(u32, u32), SymbolId>,
    pub(super) signal_calls: BTreeMap<(u32, u32), SymbolId>,
    /// Maps an untracked local to the bare binding read in its callback.
    parameter_snapshots: BTreeMap<SymbolId, SymbolId>,
}

pub(super) fn collect(
    semantic: &Semantic<'_>,
    imports: &runtime_callbacks::RuntimeImports,
    aliases: &StaticHookAliases,
    exports: &[ModuleExport],
) -> ListReceiverFacts {
    let mut result = ListReceiverFacts::default();
    if !aliases.builtin_prototype_method_is_intact(StateReceiverKind::Array, "map")
        || !aliases.builtin_prototype_method_is_intact(StateReceiverKind::Array, "constructor")
    {
        return result;
    }
    let facts = &mut result.closed;
    let exported = exported_symbols(exports);
    let scoping = semantic.scoping();
    for symbol in scoping.symbol_ids() {
        let AstKind::VariableDeclarator(decl) = semantic.symbol_declaration(symbol).kind() else {
            continue;
        };
        let BindingPattern::BindingIdentifier(id) = &decl.id else {
            continue;
        };
        if id.symbol_id.get() != Some(symbol) {
            continue;
        }
        let Some(Expression::CallExpression(call)) =
            decl.init.as_ref().map(Expression::get_inner_expression)
        else {
            continue;
        };
        let Some((module, name)) = imports.resolve(scoping, aliases, &call.callee) else {
            continue;
        };
        // Any reading call of an unreassigned signal getter can feed keyed rows: the runtime
        // keeps them only while the value is a plain Array and otherwise calls its own `map`.
        if matches!(
            module,
            "fict/advanced"
                | "@fictjs/runtime/advanced"
                | "fict/internal"
                | "@fictjs/runtime/internal"
        ) && matches!(name.as_str(), "createSignal" | "signal")
            && !scoping.symbol_is_mutated(symbol)
        {
            for reference in semantic.symbol_references(symbol) {
                let node = semantic.nodes().get_node(reference.node_id());
                if let AstKind::CallExpression(read) = semantic.nodes().parent_kind(node.id())
                    && !read.optional
                    && read.arguments.is_empty()
                    && read.callee.span() == node.kind().span()
                {
                    result
                        .signal_calls
                        .insert((read.span.start, read.span.end), symbol);
                }
            }
        }
        if exported.contains(&symbol) {
            continue;
        }
        let [argument] = call.arguments.as_slice() else {
            continue;
        };
        let Some(value) = argument.as_expression() else {
            continue;
        };
        // Only snapshot an exact read of a parameter. More complex callbacks may
        // invoke getters or have other observable effects. Resolve the import so
        // unrelated functions named untrack keep their normal reactive behavior.
        if name == "untrack"
            && !call.optional
            && !scoping.symbol_is_mutated(symbol)
            && imports.host(scoping, aliases, &call.callee)
                == Some(runtime_callbacks::RuntimeCallbackHost::Snapshot)
            && let Expression::ArrowFunctionExpression(arrow) = value.get_inner_expression()
            && !arrow.r#async
            && arrow.params.items.is_empty()
            && arrow.params.rest.is_none()
            && let Some(Expression::Identifier(id)) =
                arrow.get_expression().map(Expression::get_inner_expression)
            && let Some(parameter) = identifier_symbol(scoping, id)
        {
            result.parameter_snapshots.insert(symbol, parameter);
            continue;
        }
        let container = match (module, name.as_str()) {
            ("fict" | "@fictjs/runtime" | "fict/plus", "$state") if dense(value) => {
                if let Some(proofs) = nested::receivers(semantic, symbol, value) {
                    facts.extend(proofs);
                    continue;
                }
                Container::State
            }
            _ if scoping.symbol_is_mutated(symbol) => continue,
            (
                "fict/advanced"
                | "@fictjs/runtime/advanced"
                | "fict/internal"
                | "@fictjs/runtime/internal",
                "createSignal" | "signal",
            ) if dense(value) => Container::Signal,
            ("fict" | "@fictjs/runtime" | "fict/plus", "$store") if dense(value) => {
                Container::Store(None)
            }
            ("fict" | "@fictjs/runtime" | "fict/plus", "$store") => {
                let Expression::ObjectExpression(object) = value.get_inner_expression() else {
                    continue;
                };
                let [OxcObjectPropertyKind::ObjectProperty(field)] = object.properties.as_slice()
                else {
                    continue;
                };
                let OxcPropertyKey::StaticIdentifier(key) = &field.key else {
                    continue;
                };
                if field.computed
                    || field.kind != PropertyKind::Init
                    || key.name == "__proto__"
                    || !dense(&field.value)
                {
                    continue;
                }
                Container::Store(Some(key.name.as_str()))
            }
            _ => continue,
        };
        let mut receivers = Vec::new();
        if semantic.symbol_references(symbol).all(|reference| {
            let node = semantic.nodes().get_node(reference.node_id());
            inspect(
                semantic,
                container,
                node.kind().span(),
                semantic.nodes().ancestor_kinds(node.id()),
                &mut receivers,
            )
            .is_some()
        }) {
            facts.extend(
                receivers
                    .into_iter()
                    .map(|span| ((span.start, span.end), symbol)),
            );
        }
    }
    result
}

fn dense(value: &Expression<'_>) -> bool {
    matches!(value.get_inner_expression(), Expression::ArrayExpression(array)
        if array.elements.iter().all(|element| !matches!(element, ArrayExpressionElement::Elision(_))))
}

fn inspect<'a>(
    semantic: &Semantic<'a>,
    container: Container<'_>,
    reference: Span,
    mut parents: impl Iterator<Item = AstKind<'a>>,
    receivers: &mut Vec<Span>,
) -> Option<()> {
    let receiver = match container {
        Container::Signal => {
            let AstKind::CallExpression(call) = parents.next()? else {
                return None;
            };
            if call.optional || call.callee.span() != reference {
                return None;
            }
            match call.arguments.as_slice() {
                [] => call.span,
                [value] => return dense(value.as_expression()?).then_some(()),
                _ => return None,
            }
        }
        Container::Store(Some(key)) => {
            let AstKind::StaticMemberExpression(field) = parents.next()? else {
                return None;
            };
            if field.optional || field.object.span() != reference || field.property.name != key {
                return None;
            }
            field.span
        }
        Container::State | Container::Store(None) => reference,
    };
    match parents.next()? {
        AstKind::StaticMemberExpression(member)
            if member.object.span() == receiver && member.property.name == "map" =>
        {
            let AstKind::CallExpression(call) = parents.next()? else {
                return None;
            };
            let [callback] = call.arguments.as_slice() else {
                return None;
            };
            let Expression::ArrowFunctionExpression(callback) =
                callback.as_expression()?.get_inner_expression()
            else {
                return None;
            };
            // The third map argument exposes the array and can replace its method.
            if call.callee.span() != member.span
                || callback.params.rest.is_some()
                || callback.params.items.len() > 2
            {
                return None;
            }
            receivers.push(receiver);
            Some(())
        }
        AstKind::AssignmentExpression(write)
            if matches!(container, Container::State | Container::Store(Some(_))) =>
        {
            (write.left.span() == receiver
                && write.operator == OxcAssignmentOperator::Assign
                && dense(&write.right)
                && assignment_value_is_discarded(parents))
            .then_some(())
        }
        AstKind::StaticMemberExpression(member)
            if member.object.span() == receiver && member.property.name == "length" =>
        {
            matches!(parents.next()?, AstKind::BinaryExpression(_)).then_some(())
        }
        AstKind::ComputedMemberExpression(index)
            if index.object.span() == receiver && numeric_index(semantic, &index.expression) =>
        {
            let AstKind::StaticMemberExpression(field) = parents.next()? else {
                return None;
            };
            let AstKind::AssignmentExpression(write) = parents.next()? else {
                return None;
            };
            (field.object.span() == index.span
                && write.left.span() == field.span
                && !matches!(
                    field.property.name.as_str(),
                    "__proto__" | "constructor" | "prototype"
                ))
            .then_some(())
        }
        _ => None,
    }
}

// Assignment evaluates to the raw RHS. A caller retaining it can override map.
fn assignment_value_is_discarded<'a>(mut parents: impl Iterator<Item = AstKind<'a>>) -> bool {
    loop {
        match parents.next() {
            Some(AstKind::ParenthesizedExpression(_)) => continue,
            Some(AstKind::UnaryExpression(expr)) => return expr.operator == OxcUnaryOperator::Void,
            Some(AstKind::ExpressionStatement(_)) => {
                // OXC also represents a concise arrow's implicit return as a statement.
                return !matches!(parents.next(), Some(AstKind::FunctionBody(_)))
                    || !matches!(parents.next(), Some(AstKind::ArrowFunctionExpression(arrow)) if arrow.expression);
            }
            _ => return false,
        }
    }
}

pub(super) fn numeric_index(semantic: &Semantic<'_>, index: &Expression<'_>) -> bool {
    let Expression::Identifier(id) = index.get_inner_expression() else {
        return matches!(index.get_inner_expression(), Expression::NumericLiteral(_));
    };
    let Some(symbol) = identifier_symbol(semantic.scoping(), id) else {
        return false;
    };
    let AstKind::VariableDeclarator(decl) = semantic.symbol_declaration(symbol).kind() else {
        return false;
    };
    if !matches!(&decl.id, BindingPattern::BindingIdentifier(binding) if binding.symbol_id.get() == Some(symbol))
        || semantic.scoping().get_resolved_reference_ids(symbol).len() > 128
    {
        return false;
    }
    matches!(
        decl.init.as_ref().map(Expression::get_inner_expression),
        Some(Expression::NumericLiteral(_))
    ) && semantic
        .symbol_references(symbol)
        .filter(|reference| reference.is_write())
        .all(
            |reference| match semantic.nodes().parent_kind(reference.node_id()) {
                AstKind::UpdateExpression(_) => true,
                AstKind::AssignmentExpression(write) => {
                    matches!(
                        write.operator,
                        OxcAssignmentOperator::Assign
                            | OxcAssignmentOperator::Addition
                            | OxcAssignmentOperator::Subtraction
                    ) && matches!(
                        write.right.get_inner_expression(),
                        Expression::NumericLiteral(_)
                    )
                }
                _ => false,
            },
        )
}

pub(super) fn raw_jsx_list_expression(
    scoping: &Scoping,
    known_arrays: &BTreeSet<SymbolId>,
    aliases: &StaticHookAliases,
    expression: &Expression<'_>,
) -> Option<RawJsxListExpression> {
    let call = match expression.get_inner_expression() {
        Expression::CallExpression(call) => call.as_ref(),
        Expression::ChainExpression(chain) => match &chain.expression {
            ChainElement::CallExpression(call) => call.as_ref(),
            ChainElement::TSNonNullExpression(_)
            | ChainElement::ComputedMemberExpression(_)
            | ChainElement::StaticMemberExpression(_)
            | ChainElement::PrivateFieldExpression(_) => return None,
        },
        _ => return None,
    };
    if call.optional || call.arguments.len() != 1 {
        return None;
    }
    let (items, optional) = match call.callee.get_inner_expression() {
        Expression::StaticMemberExpression(member) if member.property.name == "map" => {
            (&member.object, member.optional)
        }
        Expression::ComputedMemberExpression(member)
            if matches!(member.expression.get_inner_expression(),
                    Expression::StringLiteral(property) if property.value == "map") =>
        {
            (&member.object, member.optional)
        }
        _ => return None,
    };
    let receiver_span = items.span();
    let receiver_key = (receiver_span.start, receiver_span.end);
    if !aliases.list_receivers.closed.contains_key(&receiver_key)
        && !aliases
            .list_receivers
            .signal_calls
            .contains_key(&receiver_key)
        && !aliases.receiver_method_is_intact(scoping, items, StateReceiverKind::Array, "map")
    {
        return None;
    }
    let callback = call.arguments[0].as_expression()?.get_inner_expression();
    let (parameters, returned, function_expression) = match callback {
        Expression::ArrowFunctionExpression(callback) if !callback.r#async => (
            &callback.params,
            analyze_direct_arrow_return(callback)?,
            false,
        ),
        Expression::FunctionExpression(callback)
            if !callback.r#async
                && !callback.generator
                && callback.id.is_none()
                && callback.this_param.is_none() =>
        {
            (
                &callback.params,
                analyze_direct_function_return(callback)?,
                true,
            )
        }
        _ => return None,
    };
    if parameters.rest.is_some() || !(1..=2).contains(&parameters.items.len()) {
        return None;
    }
    let item = simple_parameter_symbol(parameters, 0)?;
    let index = if parameters.items.len() == 2 {
        Some(simple_parameter_symbol(parameters, 1)?)
    } else {
        None
    };
    let returned_expression = returned.expression.get_inner_expression();
    let Expression::JSXElement(element) = returned_expression else {
        return None;
    };
    let key = direct_jsx_key_span(element).ok()?;
    let mut row_local = None;
    let mut accessor_alias = None;
    let (key_source, key_alias_initializer) = match returned.key_alias {
        Some((alias, initializer)) => {
            key?;
            let key_expression = direct_jsx_key_expression(element)?.get_inner_expression();
            let aliases_key = match key_expression {
                Expression::Identifier(identifier) => identifier
                    .reference_id
                    .get()
                    .and_then(|reference| scoping.get_reference(reference).symbol_id())
                    .is_some_and(|resolved| resolved == alias),
                _ => false,
            };
            if aliases_key {
                let initializer = source_span(initializer.span());
                (Some(initializer), Some(initializer))
            } else {
                // A leading `const` that is not the key is an ordinary callback
                // local. Keep the list keyed by its own key expression, but only
                // when the runtime key function can evaluate that expression
                // without the callback-local binding.
                if expression_references_symbol(scoping, key_expression, alias) {
                    return None;
                }
                // A snapshot must be captured when the row is created, even
                // when its first read is deferred until an event after a move.
                let snapshot = aliases
                    .list_receivers
                    .parameter_snapshots
                    .get(&alias)
                    .is_some_and(|&parameter| parameter == item || Some(parameter) == index);
                if !snapshot
                    && (expression_references_symbol(scoping, initializer, item)
                        || index.is_some_and(|index| {
                            expression_references_symbol(scoping, initializer, index)
                        }))
                {
                    row_local = Some(alias);
                    // The runtime already supplies a live accessor for both parameters.
                    // Copy that accessor and rewrite reads of the local, leaving only
                    // the identifier in its initializer untouched.
                    if let Expression::Identifier(id) = initializer.get_inner_expression()
                        && let Some(symbol) = identifier_symbol(scoping, id)
                        && (symbol == item || Some(symbol) == index)
                    {
                        accessor_alias = Some(source_span(id.span));
                    }
                }
                (key, None)
            }
        }
        None => (key, None),
    };
    let mut references = ListParameterReferenceCollector {
        row_local,
        scoping,
        item,
        index,
        item_references: Vec::new(),
        index_references: Vec::new(),
        readonly: true,
        uses_arguments: false,
        context_sensitive: false,
    };
    references.visit_expression(callback);
    if !references.readonly
        || references.uses_arguments
        || function_expression && references.context_sensitive
    {
        return None;
    }
    references.item_references.sort_unstable();
    references.item_references.dedup();
    references.index_references.sort_unstable();
    references.index_references.dedup();
    if let Some(alias) = accessor_alias {
        references.item_references.retain(|span| *span != alias);
        references.index_references.retain(|span| *span != alias);
    }
    if let Some(key) = key {
        references
            .item_references
            .retain(|reference| reference.start() < key.start() || reference.end() > key.end());
        references
            .index_references
            .retain(|reference| reference.start() < key.start() || reference.end() > key.end());
    }
    if let Some(initializer) = key_alias_initializer {
        references.item_references.retain(|reference| {
            reference.start() < initializer.start() || reference.end() > initializer.end()
        });
        references.index_references.retain(|reference| {
            reference.start() < initializer.start() || reference.end() > initializer.end()
        });
    }
    let receiver = classify_raw_list_receiver(scoping, known_arrays, aliases, items)?;
    Some(RawJsxListExpression {
        items: source_span(items.span()),
        optional,
        receiver,
        callback: source_span(callback.span()),
        key,
        key_source,
        key_alias_initializer,
        reactive_row_local: row_local,
        row_local_is_accessor: accessor_alias.is_some(),
        item_references: references.item_references,
        index_references: references.index_references,
        needs_index: index.is_some(),
    })
}

fn classify_raw_list_receiver(
    scoping: &Scoping,
    known_arrays: &BTreeSet<SymbolId>,
    aliases: &StaticHookAliases,
    expression: &Expression<'_>,
) -> Option<RawJsxListReceiver> {
    let span = expression.span();
    if let Some(&root) = aliases.list_receivers.closed.get(&(span.start, span.end)) {
        return Some(RawJsxListReceiver::Binding {
            root,
            projected: false,
            known_array: true,
        });
    }
    if let Some(&root) = aliases
        .list_receivers
        .signal_calls
        .get(&(span.start, span.end))
    {
        return Some(RawJsxListReceiver::SignalCall { root });
    }
    match expression.get_inner_expression() {
        Expression::ArrayExpression(_) => Some(RawJsxListReceiver::ArrayLiteral),
        Expression::Identifier(identifier) => scoping
            .get_reference(identifier.reference_id.get()?)
            .symbol_id()
            .map(|root| RawJsxListReceiver::Binding {
                root,
                projected: false,
                known_array: known_arrays.contains(&root),
            }),
        Expression::StaticMemberExpression(_)
        | Expression::ComputedMemberExpression(_)
        | Expression::PrivateFieldExpression(_) => {
            expression_root_symbol(scoping, expression).map(|root| RawJsxListReceiver::Binding {
                root,
                projected: true,
                known_array: false,
            })
        }
        Expression::CallExpression(call) if !call.optional => {
            let (receiver, method) = match call.callee.get_inner_expression() {
                Expression::StaticMemberExpression(member)
                    if !member.optional
                        && trusted_array_returning_method(member.property.name.as_str()) =>
                {
                    (&member.object, member.property.name.as_str())
                }
                Expression::ComputedMemberExpression(member) if !member.optional => {
                    let Expression::StringLiteral(property) =
                        member.expression.get_inner_expression()
                    else {
                        return None;
                    };
                    if !trusted_array_returning_method(property.value.as_str()) {
                        return None;
                    }
                    (&member.object, property.value.as_str())
                }
                _ => return None,
            };
            if !aliases.receiver_method_is_intact(
                scoping,
                receiver,
                StateReceiverKind::Array,
                method,
            ) {
                return None;
            }
            classify_raw_list_receiver(scoping, known_arrays, aliases, receiver)
        }
        _ => None,
    }
}

fn trusted_array_returning_method(name: &str) -> bool {
    matches!(name, "filter" | "map" | "slice" | "toReversed" | "toSorted")
}
