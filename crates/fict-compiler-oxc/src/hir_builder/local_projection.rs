//! Synchronous local scalar projections cannot retain an argument as a callback.
use super::*;
use oxc::ast::ast::{Argument, TSType};

pub(super) fn reads_scalar(
    semantic: &Semantic<'_>,
    aliases: &StaticHookAliases,
    call: &CallExpression<'_>,
) -> bool {
    let scoping = semantic.scoping();
    let Expression::Identifier(identifier) = call.callee.get_inner_expression() else {
        return false;
    };
    let Some(symbol) = identifier_symbol(scoping, identifier) else {
        return false;
    };
    let AstKind::Function(function) = semantic.symbol_declaration(symbol).kind() else {
        return false;
    };
    if scoping.symbol_is_mutated(symbol)
        || function.r#async
        || function.generator
        || function.params.rest.is_some()
        || function.params.items.len() != call.arguments.len()
        || function.params.items.iter().any(|p| {
            p.initializer.is_some() || !matches!(p.pattern, BindingPattern::BindingIdentifier(_))
        })
    {
        return false;
    }
    let Some(body) = &function.body else {
        return false;
    };
    let [Statement::ReturnStatement(ret)] = body.statements.as_slice() else {
        return false;
    };
    let Some(result) = ret.argument.as_ref().map(Expression::get_inner_expression) else {
        return false;
    };
    let mut value = match result {
        Expression::UnaryExpression(unary) if unary.operator == OxcUnaryOperator::Typeof => {
            unary.argument.get_inner_expression()
        }
        Expression::CallExpression(convert) => {
            let Expression::Identifier(name) = convert.callee.get_inner_expression() else {
                return false;
            };
            let [arg] = convert.arguments.as_slice() else {
                return false;
            };
            if !matches!(name.name.as_str(), "String" | "Boolean" | "Number")
                || identifier_symbol(scoping, name).is_some()
                || !aliases
                    .path_is_intact(&StaticAliasPath::unresolved_global(name.name.to_string()))
            {
                return false;
            }
            let Some(value) = Argument::as_expression(arg) else {
                return false;
            };
            value.get_inner_expression()
        }
        _ => return false,
    };
    if let Expression::LogicalExpression(choice) = value {
        if !matches!(
            choice.right.get_inner_expression(),
            Expression::StringLiteral(_)
                | Expression::NumericLiteral(_)
                | Expression::BooleanLiteral(_)
        ) {
            return false;
        }
        value = choice.left.get_inner_expression();
    }
    let parameter = |expr: &Expression<'_>| {
        let Expression::Identifier(id) = expr.get_inner_expression() else {
            return None;
        };
        let symbol = identifier_symbol(scoping, id)?;
        function.params.items.iter().find(|p| matches!(&p.pattern, BindingPattern::BindingIdentifier(i) if i.symbol_id.get() == Some(symbol)))
    };
    match value {
        Expression::StaticMemberExpression(property) => parameter(&property.object).is_some(),
        Expression::ComputedMemberExpression(property) => {
            parameter(&property.object).is_some()
                && (matches!(
                    property.expression.get_inner_expression(),
                    Expression::StringLiteral(_) | Expression::NumericLiteral(_)
                ) || parameter(&property.expression)
                    .and_then(|p| p.type_annotation.as_ref())
                    .is_some_and(|a| {
                        matches!(
                            a.type_annotation,
                            TSType::TSStringKeyword(_) | TSType::TSNumberKeyword(_)
                        )
                    }))
        }
        _ => false,
    }
}

/// The only references to the local object must select its method and supply
/// the receiver. Neither the reader nor its result can expose the receiver.
pub(super) fn reads_own_receiver(
    semantic: &Semantic<'_>,
    aliases: &StaticHookAliases,
    call: &CallExpression<'_>,
) -> bool {
    let Some(helper) = call.callee.get_member_expr() else {
        return false;
    };
    let Some(name @ ("call" | "apply" | "bind")) = helper.static_property_name() else {
        return false;
    };
    let receiver = match call.arguments.as_slice() {
        [arg] => arg.as_expression(),
        [arg, list]
            if name == "apply"
                && matches!(list.as_expression(), Some(Expression::ArrayExpression(a)) if a.elements.is_empty()) =>
        {
            arg.as_expression()
        }
        _ => None,
    };
    let Some(receiver) = receiver.and_then(Expression::get_identifier_reference) else {
        return false;
    };
    let Some(symbol) = identifier_symbol(semantic.scoping(), receiver) else {
        return false;
    };
    let Some(method) = helper.object().get_member_expr() else {
        return false;
    };
    let Some(owner) = invocation::owner(semantic, call.node_id()) else {
        return false;
    };
    let AstKind::VariableDeclarator(decl) = semantic.symbol_declaration(symbol).kind() else {
        return false;
    };
    if decl.kind != VariableDeclarationKind::Const
        || !matches!(decl.id, BindingPattern::BindingIdentifier(_))
        || !matches!(
            decl.init.as_ref().map(Expression::get_inner_expression),
            Some(Expression::ObjectExpression(_))
        )
        || invocation::owner(semantic, decl.node_id()) != Some(owner)
        || method
            .object()
            .get_identifier_reference()
            .and_then(|id| identifier_symbol(semantic.scoping(), id))
            != Some(symbol)
        || semantic.symbol_references(symbol).count() != 2
        || !aliases.path_is_intact(
            &StaticAliasPath::unresolved_global("Function".into())
                .with_property("prototype".into())
                .with_property(name.into()),
        )
        || (name == "bind" && !bound_called_locally(semantic, call))
        || literal_members::access(semantic, method, PropertyKind::Get).is_some()
    {
        return false;
    }
    let Some(result) =
        literal_members::access(semantic, method, PropertyKind::Init).and_then(reader_return)
    else {
        return false;
    };
    if let Some(field) = result.get_member_expr()
        && matches!(
            field.object().get_inner_expression(),
            Expression::ThisExpression(_)
        )
        && let Some(key) = field.static_property_name()
    {
        return literal_members::lookup(
            semantic,
            method.object(),
            vec![key.into()],
            PropertyKind::Get,
            false,
        )
        .and_then(reader_return)
        .is_some_and(simple_read);
    }
    simple_read(result)
}

fn reader_return<'r, 'a>(expr: &'r Expression<'a>) -> Option<&'r Expression<'a>> {
    let Expression::FunctionExpression(f) = expr else {
        return None;
    };
    if f.r#async || f.generator || !f.params.items.is_empty() || f.params.rest.is_some() {
        return None;
    }
    let [Statement::ReturnStatement(ret)] = f.body.as_ref()?.statements.as_slice() else {
        return None;
    };
    ret.argument.as_ref().map(Expression::get_inner_expression)
}

fn simple_read(expr: &Expression<'_>) -> bool {
    match expr.get_inner_expression() {
        Expression::Identifier(id) => id.name != "arguments",
        Expression::BinaryExpression(b) => simple_read(&b.left) && simple_read(&b.right),
        value => value.is_literal(),
    }
}

fn bound_called_locally(semantic: &Semantic<'_>, call: &CallExpression<'_>) -> bool {
    let nodes = semantic.nodes();
    let mut id = call.node_id();
    while matches!(
        nodes.parent_kind(id),
        AstKind::ParenthesizedExpression(_)
            | AstKind::TSAsExpression(_)
            | AstKind::TSNonNullExpression(_)
            | AstKind::TSSatisfiesExpression(_)
    ) {
        id = nodes.parent_id(id);
    }
    let called =
        |id| matches!(nodes.parent_kind(id),AstKind::CallExpression(c) if c.callee.node_id()==id);
    if called(id) {
        return true;
    }
    let AstKind::VariableDeclarator(d) = nodes.parent_kind(id) else {
        return false;
    };
    let Some(binding) = d.id.get_binding_identifier() else {
        return false;
    };
    let mut uses = semantic.symbol_references(binding.symbol_id()).peekable();
    d.kind == VariableDeclarationKind::Const
        && uses.peek().is_some()
        && uses.all(|r| {
            called(r.node_id())
                && invocation::owner(semantic, r.node_id()) == invocation::owner(semantic, id)
        })
}

/// An inline reader may be kept only in a fresh local array if every alias
/// is confined to this insertion and immediate synchronous calls of the
/// elements. Returning the array, its elements or a retaining callback fails.
pub(super) fn collects_readers(
    semantic: &Semantic<'_>,
    aliases: &StaticHookAliases,
    call: &CallExpression<'_>,
) -> bool {
    let nodes = semantic.nodes();
    let Some(member) = call.callee.get_member_expr() else {
        return false;
    };
    let Some(method) = member.static_property_name() else {
        return false;
    };
    let reader = match (method, call.arguments.as_slice()) {
        ("push" | "unshift" | "fill", [reader]) => reader,
        ("splice", [at, delete, reader])
            if [at, delete]
                .iter()
                .all(|a| matches!(a.as_expression(), Some(Expression::NumericLiteral(_)))) =>
        {
            reader
        }
        _ => return false,
    };
    let Some(Expression::ArrowFunctionExpression(f)) = reader.as_expression() else {
        return false;
    };
    let [Statement::ExpressionStatement(v)] = f.body.statements.as_slice() else {
        return false;
    };
    if !f.expression
        || f.r#async
        || f.params.rest.is_some()
        || !f.params.items.is_empty()
        || !simple_read(&v.expression)
        || !matches!(
            nodes.parent_kind(call.node_id()),
            AstKind::ExpressionStatement(_)
        )
        || !aliases.receiver_method_is_intact(
            semantic.scoping(),
            member.object(),
            StateReceiverKind::Array,
            method,
        )
    {
        return false;
    }
    let Some(owner) = invocation::owner(semantic, call.node_id()) else {
        return false;
    };
    let mut bindings = BTreeMap::new();
    let mut path = Vec::new();
    if !matches!(
        literal_members::base(semantic, member.object(), &mut path, &mut bindings),
        Some(Expression::ArrayExpression(_))
    ) || !path.is_empty()
    {
        return false;
    }
    let mut pending: Vec<_> = bindings.into_keys().collect();
    let mut seen = BTreeSet::new();
    let mut consumed = false;
    while let Some(symbol) = pending.pop() {
        if !seen.insert(symbol) {
            continue;
        }
        let AstKind::VariableDeclarator(d) = semantic.symbol_declaration(symbol).kind() else {
            return false;
        };
        if d.kind != VariableDeclarationKind::Const
            || !matches!(d.id, BindingPattern::BindingIdentifier(_))
            || invocation::owner(semantic, d.node_id()) != Some(owner)
            || semantic.scoping().symbol_is_mutated(symbol)
        {
            return false;
        }
        for r in semantic.symbol_references(symbol) {
            let node = r.node_id();
            if invocation::owner(semantic, node) != Some(owner) {
                return false;
            }
            if let AstKind::VariableDeclarator(alias) = nodes.parent_kind(node)
                && let Some(id) = alias.id.get_binding_identifier()
                && alias.init.as_ref().is_some_and(|v| v.node_id() == node)
            {
                pending.push(id.symbol_id());
                continue;
            }
            // Assigning a known array length neither exposes a reader nor
            // changes the method subsequently used to consume it.
            if literal_members::sets_array_length(semantic, node) {
                continue;
            }
            let AstKind::CallExpression(use_site) = nodes.parent_kind(nodes.parent_id(node)) else {
                return false;
            };
            let Some(m) = use_site.callee.get_member_expr() else {
                return false;
            };
            if m.object().node_id() != node {
                return false;
            }
            if use_site.node_id() == call.node_id() {
                continue;
            }
            let Some(name @ ("map" | "forEach")) = m.static_property_name() else {
                return false;
            };
            if use_site.span.start < call.span.end
                || !aliases.receiver_method_is_intact(
                    semantic.scoping(),
                    m.object(),
                    StateReceiverKind::Array,
                    name,
                )
                || !calls_element(semantic, use_site)
            {
                return false;
            }
            consumed = true;
        }
    }
    consumed
}

fn calls_element(semantic: &Semantic<'_>, call: &CallExpression<'_>) -> bool {
    let [cb] = call.arguments.as_slice() else {
        return false;
    };
    let Some(Expression::ArrowFunctionExpression(f)) = cb.as_expression() else {
        return false;
    };
    let [param] = f.params.items.as_slice() else {
        return false;
    };
    let [Statement::ExpressionStatement(body)] = f.body.statements.as_slice() else {
        return false;
    };
    let Expression::CallExpression(invoke) = body.expression.get_inner_expression() else {
        return false;
    };
    let Some(id) = param.pattern.get_binding_identifier() else {
        return false;
    };
    !f.r#async
        && f.expression
        && f.params.rest.is_none()
        && param.initializer.is_none()
        && invoke.arguments.is_empty()
        && invoke
            .callee
            .get_identifier_reference()
            .and_then(|v| identifier_symbol(semantic.scoping(), v))
            == Some(id.symbol_id())
}

// Only scan the parameters and body of this accessor. A nested function
// or the receiver itself could carry the accessor past the local use.
#[derive(Default)]
struct AccessorExposure(bool);

impl<'a> Visit<'a> for AccessorExposure {
    fn enter_node(&mut self, kind: AstKind<'a>) {
        self.0 |= matches!(
            kind,
            AstKind::Function(_) | AstKind::ArrowFunctionExpression(_) | AstKind::ThisExpression(_)
        );
    }
}

impl ReactiveEscapeCollector<'_, '_, '_> {
    // A descriptor target does not escape, but an installed getter or callback
    // retains its captures. Object.create also retains its prototype argument.
    pub(super) fn local_descriptor_argument(
        &self,
        callee: &Expression<'_>,
        index: usize,
        argument: EscapeArgument<'_, '_>,
    ) -> bool {
        let local = self
            .callback_aliases
            .non_escaping_local_call_arguments
            .contains(&(argument.span.start(), argument.span.end()));
        if argument.spread
            || !local
                && !matches!(
                    argument.expression.get_inner_expression(),
                    Expression::ObjectExpression(_)
                )
        {
            return false;
        }
        let create = self.resolves_to_intact_global_method(callee, "Object", "create");
        (local && index == 0 && !create)
            || ((local || create) && self.fresh_descriptor_data(argument.expression))
    }

    // A local accessor used exclusively during setup cannot outlive its
    // owner. Check both escape routes: obtaining the accessor itself and
    // changing its state later, after a synchronous reader took a snapshot.
    pub(super) fn setup_accessor(
        &self,
        call: &CallExpression<'_>,
        captured: &BTreeSet<SymbolId>,
    ) -> Option<()> {
        use invocation::owner;
        let nodes = self.semantic.nodes();
        let [target, key, descriptor] = call.arguments.as_slice() else {
            return None;
        };
        let descriptor = descriptor.as_expression()?;
        if !self
            .callback_aliases
            .non_escaping_local_call_arguments
            .contains(&(descriptor.span().start, descriptor.span().end))
            || !["Object", "Reflect"].iter().any(|global| {
                self.resolves_to_intact_global_method(&call.callee, global, "defineProperty")
            })
            || !matches!(
                nodes.parent_kind(call.node_id.get()),
                AstKind::ExpressionStatement(_)
            )
        {
            return None;
        }
        let home = owner(self.semantic, call.node_id.get())?;
        let target = target.as_expression()?.get_identifier_reference()?;
        let symbol = identifier_symbol(self.scoping, target)?;
        let key = static_from_entries_key_name(key.as_expression()?)?;
        let decl = self.semantic.symbol_declaration(symbol);
        let AstKind::VariableDeclarator(d) = decl.kind() else {
            return None;
        };
        if owner(self.semantic, decl.id()) != Some(home)
            || !matches!(
                d.init.as_ref()?.get_inner_expression(),
                Expression::ObjectExpression(_)
            )
            || !matches!(d.id, BindingPattern::BindingIdentifier(_))
            || self.scoping.symbol_is_mutated(symbol)
        {
            return None;
        }
        let Expression::ObjectExpression(object) = descriptor.get_inner_expression() else {
            return None;
        };
        let mut accessors = BTreeSet::new();
        for entry in &object.properties {
            let OxcObjectPropertyKind::ObjectProperty(p) = entry else {
                return None;
            };
            match p.key.static_name()?.as_ref() {
                "get" | "set" if p.kind == PropertyKind::Init => {
                    let Expression::FunctionExpression(f) = p.value.get_inner_expression() else {
                        return None;
                    };
                    let mut exposed = AccessorExposure::default();
                    exposed.visit_formal_parameters(&f.params);
                    exposed.visit_function_body(f.body.as_ref()?);
                    if f.r#async || f.generator || f.id.is_some() || exposed.0 {
                        return None;
                    }
                    accessors.insert(f.node_id.get());
                }
                "configurable" | "enumerable" if p.value.is_literal() => {}
                _ => return None,
            }
        }
        if accessors.is_empty() {
            return None;
        }
        for &state in captured {
            if !self.state_symbols.contains(&state)
                || owner(self.semantic, self.semantic.symbol_declaration(state).id()) != Some(home)
            {
                return None;
            }
            for r in self
                .semantic
                .symbol_references(state)
                .filter(|r| r.is_write())
            {
                let writer = owner(self.semantic, r.node_id())?;
                if writer != home && !accessors.contains(&writer) {
                    return None;
                }
            }
        }
        for r in self.semantic.symbol_references(symbol) {
            let id = r.node_id();
            if id == target.node_id.get() {
                continue;
            }
            if owner(self.semantic, id) != Some(home) {
                return None;
            }
            match nodes.parent_kind(id) {
                AstKind::StaticMemberExpression(m) if m.property.name == key.as_str() => {}
                AstKind::ComputedMemberExpression(m)
                    if m.object.node_id() == id
                        && static_from_entries_key_name(&m.expression).as_ref() == Some(&key) => {}
                AstKind::CallExpression(c)
                    if c.arguments.first()?.as_expression()?.node_id() == id
                        && self.resolves_to_intact_global_method(
                            &c.callee,
                            "Object",
                            "getOwnPropertyDescriptor",
                        ) =>
                {
                    let AstKind::VariableDeclarator(d) = nodes.parent_kind(c.node_id.get()) else {
                        return None;
                    };
                    let metadata = d.id.get_binding_identifier()?.symbol_id();
                    let flags_only = self.semantic.symbol_references(metadata).all(|r| {
                        matches!(nodes.parent_kind(r.node_id()), AstKind::StaticMemberExpression(m)
                            if matches!(m.property.name.as_str(), "configurable" | "enumerable" | "writable"))
                    });
                    if self.scoping.symbol_is_mutated(metadata) || !flags_only {
                        return None;
                    }
                }
                _ => return None,
            }
        }
        Some(())
    }

    // An inline descriptor can contain another local object. Later writes to that
    // object must not attach callbacks to its earlier use as plain data.
    fn fresh_descriptor_data(&self, expr: &Expression<'_>) -> bool {
        let semantic = self.semantic;
        let mut pending = vec![expr];
        let mut bindings = BTreeMap::new();
        let mut path = Vec::new();
        while let Some(input) = pending.pop() {
            let Some(value) = literal_members::base(semantic, input, &mut path, &mut bindings)
            else {
                return false;
            };
            if !path.is_empty() {
                return false;
            }
            match value {
                Expression::ObjectExpression(o) => {
                    for p in &o.properties {
                        let OxcObjectPropertyKind::ObjectProperty(p) = p else {
                            return false;
                        };
                        pending.push(&p.value);
                    }
                }
                // untrack executes its callback now. Only its result is retained.
                _ if value.is_literal()
                    || self.snapshots.permits_argument(
                        self.scoping,
                        self.callback_aliases,
                        None,
                        EscapeArgument {
                            expression: value,
                            span: source_span(value.span()),
                            spread: false,
                        },
                    ) => {}
                _ => return false,
            }
        }
        bindings.keys().all(|&symbol| {
            semantic
                .symbol_references(symbol)
                .filter(|r| {
                    semantic.nodes().get_node(r.node_id()).kind().span().start < expr.span().end
                })
                .count()
                == 1
        })
    }
}
