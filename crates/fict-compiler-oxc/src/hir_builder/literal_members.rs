//! Resolve a statically selected slot of a local literal whose contents cannot have changed.

use std::collections::{BTreeMap, BTreeSet};

use oxc::{
    ast::{AstKind, ast::*},
    ast_visit::Visit,
    semantic::{Semantic, SymbolId},
    span::GetSpan,
};

use super::{identifier_symbol, static_from_entries_key_name};

pub(super) fn value<'r, 'a: 'r>(
    semantic: &Semantic<'a>,
    expression: &'r Expression<'a>,
) -> Option<&'r Expression<'a>> {
    let mut current = expression.get_inner_expression();
    let mut keys = Vec::new();
    let mut bindings = BTreeMap::new();
    loop {
        if let Some(member) = current.as_member_expression() {
            keys.push(match member {
                MemberExpression::ComputedMemberExpression(member) => {
                    static_from_entries_key_name(&member.expression)?
                }
                _ => member.static_property_name()?.to_owned(),
            });
            current = member.object().get_inner_expression();
            continue;
        }
        let key = keys.last()?;
        let slot = match current {
            Expression::Identifier(id) => {
                let symbol = identifier_symbol(semantic.scoping(), id)?;
                if bindings.insert(symbol, keys.len()).is_some()
                    || semantic.scoping().symbol_is_mutated(symbol)
                {
                    return None;
                }
                let AstKind::VariableDeclarator(decl) = semantic.symbol_declaration(symbol).kind()
                else {
                    return None;
                };
                if !matches!(&decl.id, BindingPattern::BindingIdentifier(id) if id.symbol_id.get() == Some(symbol))
                {
                    return None;
                }
                current = decl.init.as_ref()?.get_inner_expression();
                continue;
            }
            Expression::ObjectExpression(object) => {
                let mut selected = None;
                for entry in object.properties.iter().rev() {
                    // A later spread or unknown key could override an earlier literal slot.
                    let ObjectPropertyKind::ObjectProperty(prop) = entry else {
                        return None;
                    };
                    if prop.key.static_name()?.as_ref() == key {
                        if prop.kind != PropertyKind::Init
                            || (key == "__proto__"
                                && !prop.computed
                                && !prop.method
                                && !prop.shorthand)
                        {
                            return None;
                        }
                        selected = Some(&prop.value);
                        break;
                    }
                }
                selected?
            }
            Expression::ArrayExpression(array) => {
                let index: usize = key.parse().ok()?;
                if index.to_string() != *key
                    || index >= array.elements.len()
                    || array.elements[..index]
                        .iter()
                        .any(|item| matches!(item, ArrayExpressionElement::SpreadElement(_)))
                {
                    return None;
                }
                array.elements[index].as_expression()?
            }
            _ => return None,
        };
        current = slot.get_inner_expression();
        let selected = keys.pop()?;
        if keys.is_empty() {
            let callable = matches!(
                current,
                Expression::FunctionExpression(_) | Expression::ArrowFunctionExpression(_)
            );
            let method = callable.then_some(selected.as_str());
            return bindings
                .into_iter()
                .all(|(binding, depth)| only_reads_slots(semantic, binding, depth, method, current))
                .then_some(current);
        }
    }
}

// A const binding protects the container identity, but aliases, property writes and
// receiver-mutating calls can still replace its slots.
fn only_reads_slots(
    semantic: &Semantic<'_>,
    symbol: SymbolId,
    depth: usize,
    method: Option<&str>,
    value: &Expression<'_>,
) -> bool {
    let mut pending = vec![(symbol, depth)];
    let mut seen = BTreeSet::new();
    while let Some((binding, depth)) = pending.pop() {
        if !seen.insert((binding, depth)) {
            continue;
        }
        if semantic.scoping().symbol_is_mutated(binding) {
            return false;
        }
        for reference in semantic.symbol_references(binding) {
            let nodes = semantic.nodes();
            let mut span = nodes.get_node(reference.node_id()).kind().span();
            let mut property = None;
            let mut remaining = depth;
            for parent in nodes.ancestors(reference.node_id()) {
                match parent.kind() {
                    AstKind::ParenthesizedExpression(_)
                    | AstKind::TSAsExpression(_)
                    | AstKind::TSNonNullExpression(_)
                    | AstKind::TSSatisfiesExpression(_) => {}
                    AstKind::StaticMemberExpression(member) if member.object.span() == span => {
                        remaining = remaining.saturating_sub(1);
                        property = Some(member.property.name.as_str());
                    }
                    AstKind::ComputedMemberExpression(member) if member.object.span() == span => {
                        remaining = remaining.saturating_sub(1);
                        property = Some(member.static_property_name().map_or("", |s| s.as_str()));
                    }
                    AstKind::VariableDeclarator(decl)
                        if decl.init.as_ref().is_some_and(|init| init.span() == span) =>
                    {
                        if remaining == 0 {
                            break;
                        }
                        let BindingPattern::BindingIdentifier(alias) = &decl.id else {
                            return false;
                        };
                        let Some(alias) = alias.symbol_id.get() else {
                            return false;
                        };
                        pending.push((alias, remaining));
                        break;
                    }
                    AstKind::CallExpression(call)
                        if call.callee.span() == span
                            && property.is_some()
                            && property == method =>
                    {
                        let mut receiver = UsesThis(false);
                        receiver.visit_expression(value);
                        if receiver.0 {
                            return false;
                        }
                        break;
                    }
                    AstKind::JSXExpressionContainer(_)
                    | AstKind::ReturnStatement(_)
                    | AstKind::BinaryExpression(_)
                    | AstKind::LogicalExpression(_)
                    | AstKind::ConditionalExpression(_)
                        if remaining == 0 =>
                    {
                        break;
                    }
                    _ => return false,
                }
                span = parent.kind().span();
            }
        }
    }
    true
}

struct UsesThis(bool);

impl<'a> Visit<'a> for UsesThis {
    fn visit_this_expression(&mut self, _: &ThisExpression) {
        self.0 = true;
    }
}
