//! Match parameters and callbacks at synchronous call sites.
use super::*;
use oxc::ast::ast::FormalParameter;
use oxc::syntax::node::NodeId;

pub(super) const ARRAY_CALLBACK_METHODS: &[&str] = &[
    "map",
    "filter",
    "flatMap",
    "forEach",
    "some",
    "every",
    "find",
    "findIndex",
    "findLast",
    "findLastIndex",
    "reduce",
    "reduceRight",
    "toSorted",
];

/// Treat a parameter as a callback only where it is actually invoked.
/// Values and uses can arrive in either order when two callers share a
/// forwarding function. Match each edge once, including in recursive calls.
#[derive(Default)]
pub(super) struct Callbacks<'a>(BTreeMap<SymbolId, Parameter<'a>>);

#[derive(Default)]
struct Parameter<'a> {
    values: BTreeMap<Option<NodeId>, Option<&'a Expression<'a>>>,
    forwards: BTreeMap<NodeId, &'a FormalParameter<'a>>,
    uses: BTreeSet<Option<NodeId>>,
}

impl<'a> Callbacks<'a> {
    /// Selecting a callback doesn't execute it. Resolve the possible functions
    /// only when a use invokes the selected value.
    pub(super) fn targets<'r>(
        &mut self,
        semantic: &Semantic<'a>,
        callee: &'r Expression<'a>,
        site: Option<NodeId>,
    ) -> Vec<&'r Expression<'a>>
    where
        'a: 'r,
    {
        let mut pending = vec![callee];
        let mut values = Vec::new();
        let mut seen = BTreeSet::new();
        while let Some(expression) = pending.pop() {
            let value = literal_members::stored(semantic, expression);
            if !seen.insert(value.node_id()) {
                continue;
            }
            if let Expression::Identifier(id) = value
                && let Some(symbol) = identifier_symbol(semantic.scoping(), id)
                && matches!(
                    semantic.symbol_declaration(symbol).kind(),
                    AstKind::FormalParameter(_)
                )
            {
                let binding = self.0.entry(symbol).or_default();
                binding.uses.insert(site);
                if !binding.values.is_empty() {
                    pending.extend(binding.values.values().flatten().copied());
                    continue;
                }
            }
            match value {
                Expression::SequenceExpression(e) => pending.extend(e.expressions.last()),
                Expression::ConditionalExpression(e) => {
                    pending.extend([&e.alternate, &e.consequent])
                }
                Expression::LogicalExpression(e)
                    if literal_members::callable(semantic, &e.left).is_some() =>
                {
                    pending.push(if e.operator == OxcLogicalOperator::And {
                        &e.right
                    } else {
                        &e.left
                    })
                }
                Expression::LogicalExpression(e) => pending.extend([&e.right, &e.left]),
                _ => values.push(value),
            }
        }
        values
    }
}

/// A bound call prepends the stored arguments (excluding thisArg). Stop at
/// the first spread, where positional correspondence becomes unknown.
fn arguments<'a>(semantic: &Semantic<'a>, site: Option<NodeId>) -> Option<Vec<&'a Expression<'a>>> {
    let AstKind::CallExpression(call) = semantic.nodes().get_node(site?).kind() else {
        return None;
    };
    let mut direct = call.arguments.as_slice();
    let mut target = &call.callee;
    let mut applied = None;
    if let Some(member) = target.get_member_expr()
        && let Some(method @ ("call" | "apply")) = member.static_property_name()
        && literal_members::access(semantic, member, PropertyKind::Init).is_none()
    {
        target = member.object();
        if matches!(direct.first(), Some(Argument::SpreadElement(_))) {
            return None;
        }
        direct = direct.get(1..).unwrap_or_default();
        if method == "apply" {
            if let Some(Expression::ArrayExpression(array)) = direct
                .first()
                .and_then(Argument::as_expression)
                .map(Expression::get_inner_expression)
            {
                applied = Some(array);
            }
            direct = &[];
        }
    }
    let mut groups = vec![direct];
    let mut seen = BTreeSet::new();
    while let Expression::CallExpression(bound) = literal_members::stored(semantic, target)
        && let Some(member) = bound.callee.get_member_expr()
        && member.static_property_name() == Some("bind")
    {
        if !seen.insert(bound.node_id.get())
            || matches!(bound.arguments.first(), Some(Argument::SpreadElement(_)))
        {
            return None;
        }
        groups.push(bound.arguments.get(1..).unwrap_or_default());
        target = member.object();
    }
    let mut args = Vec::new();
    for argument in groups.into_iter().rev().flatten() {
        let Some(value) = argument.as_expression() else {
            return Some(args);
        };
        args.push(value);
    }
    if let Some(array) = applied {
        args.extend(
            array
                .elements
                .iter()
                .map_while(ArrayExpressionElement::as_expression),
        );
    }
    Some(args)
}

/// Only skip a default if an actual argument is known to be defined. A spread
/// makes subsequent positions uncertain. Destructuring inside a supplied
/// parameter still runs, including defaults on missing fields.
pub(super) fn parameters<'a, V: Visit<'a>>(
    visitor: &mut V,
    callbacks: fn(&mut V) -> &mut Callbacks<'a>,
    semantic: &Semantic<'a>,
    params: &'a FormalParameters<'a>,
    site: Option<NodeId>,
    defined: Option<&BTreeSet<SymbolId>>,
) -> Vec<(&'a Expression<'a>, Option<NodeId>)> {
    let mut calls = Vec::new();
    let mut args = arguments(semantic, site).into_iter().flatten();
    let mut pending = Vec::new();
    for param in &params.items {
        let arg = args.next();
        // A forwarding site can run again with a missing argument. Propagate
        // the actual values (including absence), never the parameter name.
        if let Some(Expression::Identifier(id)) = arg.map(|e| literal_members::stored(semantic, e))
            && let Some(symbol) = identifier_symbol(semantic.scoping(), id)
            && let Some(source) = callbacks(visitor).0.get_mut(&symbol)
            && !source.values.is_empty()
        {
            source.forwards.insert(param.node_id.get(), param);
            pending.extend(source.values.values().map(|&value| (param, value)));
        } else {
            pending.push((param, arg));
        }
        while let Some((target, arg)) = pending.pop() {
            let default = target
                .initializer
                .as_deref()
                .filter(|_| !arg.is_some_and(|arg| definitely_defined(semantic, arg, defined)));
            if let Some(default) = default {
                visitor.visit_expression(default);
            }
            let BindingPattern::BindingIdentifier(id) = &target.pattern else {
                continue;
            };
            if semantic.scoping().symbol_is_mutated(id.symbol_id()) {
                continue;
            }
            let binding = callbacks(visitor).0.entry(id.symbol_id()).or_default();
            // Missing without a default also flows through a forwarding call.
            let fallback = default.filter(|_| arg.is_some());
            for value in std::iter::once(arg.or(default)).chain(fallback.map(Some)) {
                let key = value.map(Expression::node_id);
                if binding.values.insert(key, value).is_none() {
                    if let Some(value) = value {
                        calls.extend(binding.uses.iter().map(|&site| (value, site)));
                    }
                    pending.extend(binding.forwards.values().map(|&target| (target, value)));
                }
            }
        }
        visitor.visit_binding_pattern(&param.pattern);
    }
    if let Some(rest) = &params.rest {
        visitor.visit_formal_parameter_rest(rest);
    }
    calls
}

pub(super) fn synchronous(
    function: AstKind<'_>,
) -> Option<(&FormalParameters<'_>, &FunctionBody<'_>)> {
    match function {
        AstKind::ArrowFunctionExpression(f) if !f.r#async => Some((&f.params, &f.body)),
        AstKind::Function(f) if !f.r#async && !f.generator => Some((&f.params, f.body.as_deref()?)),
        _ => None,
    }
}

pub(super) fn definitely_defined<'a>(
    semantic: &Semantic<'a>,
    mut arg: &Expression<'a>,
    defined: Option<&BTreeSet<SymbolId>>,
) -> bool {
    let mut seen = BTreeSet::new();
    loop {
        match arg.get_inner_expression() {
            Expression::Identifier(id) => {
                let Some(symbol) = identifier_symbol(semantic.scoping(), id) else {
                    return false;
                };
                if defined.is_some_and(|states| states.contains(&symbol)) {
                    return true;
                }
                if !seen.insert(symbol) || semantic.scoping().symbol_is_mutated(symbol) {
                    return false;
                }
                match semantic.symbol_declaration(symbol).kind() {
                    AstKind::VariableDeclarator(decl)
                        if matches!(decl.id, BindingPattern::BindingIdentifier(_))
                            && decl.kind == VariableDeclarationKind::Const
                            && let Some(init) = &decl.init =>
                    {
                        arg = init
                    }
                    AstKind::Function(_) => return true,
                    _ => return false,
                }
            }
            Expression::UnaryExpression(e) => return e.operator != OxcUnaryOperator::Void,
            Expression::ArrayExpression(_)
            | Expression::ObjectExpression(_)
            | Expression::ArrowFunctionExpression(_)
            | Expression::FunctionExpression(_)
            | Expression::BinaryExpression(_)
            | Expression::UpdateExpression(_)
            | Expression::TemplateLiteral(_)
            | Expression::NewExpression(_) => return true,
            value => return value.is_literal(),
        }
    }
}
