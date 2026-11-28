//! A closed local signal or store may replace its array while retaining native map semantics.
//! Prove the possible writes and uses before passing a getter to the keyed list emitter.
use super::*;

#[derive(Clone, Copy)]
enum Container<'a> {
    Signal,
    Store(Option<&'a str>),
}

pub(super) fn collect(
    semantic: &Semantic<'_>,
    imports: &runtime_callbacks::RuntimeImports,
    aliases: &StaticHookAliases,
    exports: &[ModuleExport],
) -> BTreeMap<(u32, u32), SymbolId> {
    let mut facts = BTreeMap::new();
    if !aliases.builtin_prototype_method_is_intact(StateReceiverKind::Array, "map")
        || !aliases.builtin_prototype_method_is_intact(StateReceiverKind::Array, "constructor")
    {
        return facts;
    }
    let exported: BTreeSet<_> = exports
        .iter()
        .filter_map(|export| match export {
            ModuleExport::Local {
                target: ModuleLocalExport::Binding(binding),
                ..
            } => Some(SymbolId::from_usize(binding.as_usize())),
            _ => None,
        })
        .collect();
    let scoping = semantic.scoping();
    for symbol in scoping.symbol_ids() {
        let AstKind::VariableDeclarator(decl) = semantic.symbol_declaration(symbol).kind() else {
            continue;
        };
        let BindingPattern::BindingIdentifier(id) = &decl.id else {
            continue;
        };
        if id.symbol_id.get() != Some(symbol)
            || scoping.symbol_is_mutated(symbol)
            || exported.contains(&symbol)
        {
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
        let [argument] = call.arguments.as_slice() else {
            continue;
        };
        let Some(value) = argument.as_expression() else {
            continue;
        };
        let container = match (module, name.as_str()) {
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
    facts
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
        Container::Store(None) => reference,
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
        AstKind::AssignmentExpression(write) if matches!(container, Container::Store(Some(_))) => {
            (write.left.span() == receiver
                && write.operator == OxcAssignmentOperator::Assign
                && dense(&write.right))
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

fn numeric_index(semantic: &Semantic<'_>, index: &Expression<'_>) -> bool {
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
