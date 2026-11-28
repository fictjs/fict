//! Prove nested Array receivers only when the entire literal graph stays private.
//! Inspect each row use by symbol, including uses in closures. An escape or write
//! anywhere invalidates every proof for the graph.
use super::*;

pub(super) fn receivers<'a>(
    semantic: &Semantic<'a>,
    root: SymbolId,
    value: &'a Expression<'a>,
) -> Option<BTreeMap<(u32, u32), SymbolId>> {
    let mut proofs = BTreeMap::new();
    let mut pending = vec![(root, vec![value])];
    let mut budget = 512usize;
    while let Some((symbol, values)) = pending.pop() {
        if semantic.scoping().symbol_is_mutated(symbol) {
            return None;
        }
        for reference in semantic.symbol_references(symbol) {
            let mut projections = values.clone();
            let mut span = semantic.reference_span(reference);
            let mut parents = semantic.nodes().ancestor_kinds(reference.node_id());
            loop {
                budget = budget.checked_sub(projections.len().max(1))?;
                match parents.next()? {
                    AstKind::StaticMemberExpression(m)
                        if !m.optional && m.object.span() == span =>
                    {
                        let key = m.property.name.as_str();
                        if key == "map" {
                            let AstKind::CallExpression(call) = parents.next()? else {
                                return None;
                            };
                            let [arg] = call.arguments.as_slice() else {
                                return None;
                            };
                            if call.optional || call.callee.span() != m.span {
                                return None;
                            }
                            let Expression::ArrowFunctionExpression(callback) =
                                arg.as_expression()?.get_inner_expression()
                            else {
                                return None;
                            };
                            if callback.params.rest.is_some() || callback.params.items.len() > 2 {
                                return None;
                            }
                            let row = simple_parameter_symbol(&callback.params, 0)?;
                            let mut items = Vec::new();
                            for value in projections {
                                let Expression::ArrayExpression(array) =
                                    value.get_inner_expression()
                                else {
                                    return None;
                                };
                                budget = budget.checked_sub(array.elements.len())?;
                                for el in &array.elements {
                                    items.push(el.as_expression()?);
                                }
                            }
                            // An empty input never supplies a row shape for nested calls.
                            if !items.is_empty() {
                                pending.push((row, items));
                            }
                            proofs.insert((span.start, span.end), symbol);
                            break;
                        }
                        for value in &mut projections {
                            let Expression::ObjectExpression(object) = value.get_inner_expression()
                            else {
                                return None;
                            };
                            let mut field = None;
                            for prop in &object.properties {
                                let OxcObjectPropertyKind::ObjectProperty(p) = prop else {
                                    return None;
                                };
                                if p.computed || p.method || p.kind != PropertyKind::Init {
                                    return None;
                                }
                                let name = p.key.static_name()?;
                                if name == "__proto__" {
                                    return None;
                                }
                                if name == key {
                                    field = Some(&p.value);
                                }
                            }
                            *value = field?;
                        }
                        span = m.span;
                    }
                    AstKind::JSXExpressionContainer(_)
                        if projections.iter().all(|v| {
                            matches!(
                                v.get_inner_expression(),
                                Expression::BooleanLiteral(_)
                                    | Expression::StringLiteral(_)
                                    | Expression::NumericLiteral(_)
                                    | Expression::NullLiteral(_)
                            )
                        }) =>
                    {
                        break;
                    }
                    _ => return None,
                }
            }
        }
    }
    Some(proofs)
}
