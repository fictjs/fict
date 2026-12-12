//! Match parameters and callbacks at synchronous call sites.
use super::*;
use oxc::ast::ast::FormalParameters;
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
    values: BTreeMap<NodeId, &'a Expression<'a>>,
    uses: BTreeSet<Option<NodeId>>,
}

impl<'a> Callbacks<'a> {
    pub(super) fn bind(
        &mut self,
        semantic: &Semantic<'a>,
        params: &'a FormalParameters<'a>,
        site: Option<NodeId>,
    ) -> Vec<(&'a Expression<'a>, Option<NodeId>)> {
        let mut calls = Vec::new();
        for (param, arg) in params
            .items
            .iter()
            .zip(arguments(semantic, site).into_iter().flatten())
        {
            if let BindingPattern::BindingIdentifier(id) = &param.pattern
                && !semantic.scoping().symbol_is_mutated(id.symbol_id())
            {
                let binding = self.0.entry(id.symbol_id()).or_default();
                if binding.values.insert(arg.node_id(), arg).is_none() {
                    calls.extend(binding.uses.iter().map(|&site| (arg, site)));
                }
            }
        }
        calls
    }

    pub(super) fn invoked(
        &mut self,
        semantic: &Semantic<'a>,
        value: &Expression<'a>,
        site: Option<NodeId>,
    ) -> Option<impl Iterator<Item = &'a Expression<'a>> + '_> {
        let Expression::Identifier(id) = value else {
            return None;
        };
        let binding = self
            .0
            .get_mut(&identifier_symbol(semantic.scoping(), id)?)?;
        let first = binding.uses.insert(site);
        Some(binding.values.values().copied().filter(move |_| first))
    }
}

/// A bound call prepends the stored arguments (excluding thisArg). Stop at
/// the first spread, where positional correspondence becomes unknown.
pub(super) fn arguments<'a>(
    semantic: &Semantic<'a>,
    site: Option<NodeId>,
) -> Option<Vec<&'a Expression<'a>>> {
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
pub(super) fn parameters<'a>(
    visitor: &mut impl Visit<'a>,
    semantic: &Semantic<'a>,
    params: &FormalParameters<'a>,
    site: Option<NodeId>,
    defined: Option<&BTreeSet<SymbolId>>,
) {
    let Some(args) = arguments(semantic, site) else {
        visitor.visit_formal_parameters(params);
        return;
    };
    let mut args = args.into_iter();
    for param in &params.items {
        let argument = args.next();
        if param.initializer.is_some()
            && argument.is_some_and(|arg| definitely_defined(semantic, arg, defined))
        {
            visitor.visit_binding_pattern(&param.pattern);
        } else {
            visitor.visit_formal_parameter(param);
        }
    }
    if let Some(rest) = &params.rest {
        visitor.visit_formal_parameter_rest(rest);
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
