use std::collections::{BTreeMap, BTreeSet};

use fict_diagnostics::SourceSpan;
use oxc::{
    ast::{
        AstKind,
        ast::{
            AccessorProperty, Argument, ArrayExpressionElement, ArrowFunctionExpression,
            BindingIdentifier, BindingPattern, CallExpression, Class, ClassElement, Expression,
            FormalParameters, Function, FunctionBody, MemberExpression, ObjectPropertyKind,
            PropertyDefinition, PropertyKind, SimpleAssignmentTarget, VariableDeclarationKind,
            VariableDeclarator,
        },
    },
    ast_visit::{Visit, walk::walk_member_expression},
    semantic::{Semantic, SymbolId},
    span::GetSpan,
    syntax::{node::NodeId, operator::UnaryOperator, scope::ScopeFlags},
};

use super::{
    identifier_symbol, invocation,
    literal_members::{access, callable},
    source_span,
};

const PURE_CALLS: &[&str] = &[
    "JSON.stringify",
    "JSON.parse",
    "Object.keys",
    "Object.values",
    "Object.entries",
    "Object.isFrozen",
    "Object.isSealed",
    "Object.isExtensible",
    "Object.getOwnPropertyNames",
    "Object.getOwnPropertyDescriptor",
    "Object.getPrototypeOf",
    "Array.isArray",
    "Array.from",
    "Array.of",
    "Math.abs",
    "Math.ceil",
    "Math.floor",
    "Math.round",
    "Math.max",
    "Math.min",
    "Math.pow",
    "Math.sqrt",
    "Math.sin",
    "Math.cos",
    "Math.tan",
    "Math.log",
    "Math.exp",
    "Math.sign",
    "Math.trunc",
    "String",
    "Number",
    "Boolean",
    "parseInt",
    "parseFloat",
    "isNaN",
    "isFinite",
    "typeof",
    "Date.now",
    "Date.parse",
];

const EFFECTFUL_CALLS: &[&str] = &[
    "$effect",
    "render",
    "fetch",
    "setTimeout",
    "setInterval",
    "clearTimeout",
    "clearInterval",
    "requestAnimationFrame",
    "cancelAnimationFrame",
];

const MUTATING_MEMBER_PROPERTIES: &[&str] = &[
    "set",
    "add",
    "delete",
    "append",
    "appendChild",
    "remove",
    "removeChild",
    "setAttribute",
    "dispatchEvent",
    "replaceChildren",
    "replaceWith",
];

pub(super) fn local_array_method(method: &str) -> bool {
    fict_hir::is_mutating_array_method(method)
        || invocation::ARRAY_CALLBACK_METHODS.contains(&method)
}

#[derive(Default)]
pub(super) struct RuntimeCallContracts {
    pub(super) reflect_apply: BTreeSet<(u32, u32)>,
    pub(super) member_writes: invocation::MemberWrites,
    pub(super) defined_states: BTreeSet<SymbolId>,
    pub(super) readonly_methods: BTreeSet<(u32, u32)>,
    pub(super) intact_array_prototypes: bool,
    pub(super) replaced_array_prototypes: BTreeSet<String>,
    pub(super) intact_array_methods: BTreeSet<(u32, u32)>,
    pub(super) writes: BTreeSet<(u32, u32)>,
    pub(super) writes_first: BTreeMap<(u32, u32), String>,
}

impl RuntimeCallContracts {
    fn copies(&self, call: &CallExpression<'_>) -> bool {
        self.writes_first
            .get(&(call.span.start, call.span.end))
            .is_some_and(|method| method == "assign")
    }
}

/// Locate memo callbacks that perform work when evaluated. Functions merely created or
/// returned are lazy. IIFEs, built-in iterator callbacks and class static initialization run now.
pub(super) fn collect(
    semantic: &Semantic<'_>,
    memo_calls: &BTreeSet<(u32, u32)>,
    runtime_calls: &RuntimeCallContracts,
) -> Vec<SourceSpan> {
    if memo_calls.is_empty() {
        return Vec::new();
    }
    semantic
        .nodes()
        .iter()
        .filter_map(|node| {
            let AstKind::CallExpression(call) = node.kind() else {
                return None;
            };
            if !memo_calls.contains(&(call.span.start, call.span.end)) {
                return None;
            }
            first_side_effectful_callback(
                call.arguments.first()?.as_expression()?,
                semantic,
                runtime_calls,
            )
        })
        .collect()
}

fn first_side_effectful_callback<'a>(
    expression: &Expression<'a>,
    semantic: &Semantic<'a>,
    runtime_calls: &RuntimeCallContracts,
) -> Option<SourceSpan> {
    invocation::Callbacks::with_writes(&runtime_calls.member_writes)
        .targets(semantic, expression, invocation::Site::default())
        .into_iter()
        .find_map(|(expression, site)| {
            let function = callable(semantic, expression)?;
            let (params, body) = match function {
                AstKind::ArrowFunctionExpression(f) => (&f.params, &*f.body),
                AstKind::Function(f) => (&f.params, f.body.as_deref()?),
                _ => return None,
            };
            let mut analyzer = MemoSideEffectAnalyzer {
                semantic,
                runtime_calls,
                locals: MemoLocals::default(),
                found: false,
                visited: BTreeSet::new(),
                pending: Vec::new(),
                arguments: invocation::Callbacks::with_writes(&runtime_calls.member_writes),
            };
            analyzer.inspect_body(params, body, site);
            while !analyzer.found
                && let Some((params, body, site)) = analyzer.pending.pop()
            {
                analyzer.inspect_body(params, body, site);
            }
            analyzer.found.then(|| source_span(function.span()))
        })
}

#[derive(Default)]
struct MemoLocals(BTreeSet<SymbolId>);

impl<'a> Visit<'a> for MemoLocals {
    fn visit_binding_identifier(&mut self, identifier: &BindingIdentifier<'a>) {
        self.0.extend(identifier.symbol_id.get());
    }
}

struct MemoSideEffectAnalyzer<'s, 'a> {
    semantic: &'s Semantic<'a>,
    runtime_calls: &'s RuntimeCallContracts,
    locals: MemoLocals,
    visited: BTreeSet<(NodeId, invocation::Site)>,
    pending: Vec<(
        &'a FormalParameters<'a>,
        &'a FunctionBody<'a>,
        invocation::Site,
    )>,
    found: bool,
    arguments: invocation::Callbacks<'a>,
}

impl<'a> MemoSideEffectAnalyzer<'_, 'a> {
    fn inspect_body(
        &mut self,
        params: &'a FormalParameters<'a>,
        body: &FunctionBody<'a>,
        site: invocation::Site,
    ) {
        self.locals.visit_formal_parameters(params);
        self.locals.visit_function_body(body);
        for (value, site) in invocation::parameters(
            self,
            |v| &mut v.arguments,
            self.semantic,
            params,
            site,
            Some(&self.runtime_calls.defined_states),
        ) {
            self.enqueue_call(value, site);
        }
        self.visit_function_body(body);
    }

    fn enqueue_callback(&mut self, callee: &Expression<'a>) -> bool {
        self.enqueue_call(callee, invocation::Site::default())
    }

    // The same function can be called both with and without a defaulted argument.
    fn enqueue_call(&mut self, callee: &Expression<'a>, site: invocation::Site) -> bool {
        let choices = self.arguments.targets(self.semantic, callee, site);
        let mut resolved = !choices.is_empty();
        for (value, site) in choices {
            resolved &= self.enqueue_target(value, site);
        }
        resolved
    }

    fn enqueue_target(&mut self, callee: &Expression<'a>, site: invocation::Site) -> bool {
        let Some(function) = callable(self.semantic, callee) else {
            return false;
        };
        let Some((params, body)) = invocation::synchronous(function) else {
            return false;
        };
        if self.visited.insert((function.node_id(), site.clone())) {
            self.pending.push((params, body, site));
        }
        true
    }

    fn is_undefined_argument(&self, argument: &Argument<'_>) -> bool {
        let Some(Expression::Identifier(id)) = argument
            .as_expression()
            .map(Expression::get_inner_expression)
        else {
            return false;
        };
        id.name == "undefined" && identifier_symbol(self.semantic.scoping(), id).is_none()
    }

    fn local_literal(&self, object: &Expression<'a>) -> Option<&'a Expression<'a>> {
        let Expression::Identifier(id) = object.get_inner_expression() else {
            return None;
        };
        let symbol = identifier_symbol(self.semantic.scoping(), id)?;
        if !self.locals.0.contains(&symbol) {
            return None;
        }
        let AstKind::VariableDeclarator(decl) = self.semantic.symbol_declaration(symbol).kind()
        else {
            return None;
        };
        if decl.kind != VariableDeclarationKind::Const
            || !matches!(decl.id, BindingPattern::BindingIdentifier(_))
        {
            return None;
        }
        Some(decl.init.as_ref()?.get_inner_expression())
    }

    fn local_origin<'r>(&self, mut receiver: &'r Expression<'a>) -> Option<&'r Expression<'a>>
    where
        'a: 'r,
    {
        let mut seen = BTreeSet::new();
        while seen.insert(receiver.node_id()) {
            match self.local_literal(receiver)? {
                Expression::ArrayExpression(_) | Expression::ObjectExpression(_) => {
                    return Some(receiver);
                }
                alias @ Expression::Identifier(_) => receiver = alias,
                _ => break,
            }
        }
        None
    }

    /// The general alias analysis counts a returned array as escaped. It is still local
    /// during evaluation if its uses are limited to indexing, method calls and the return.
    fn only_local_array_uses(&self, receiver: &Expression<'a>, method: &str) -> bool {
        let Expression::Identifier(id) = receiver else {
            return false;
        };
        let Some(symbol) = identifier_symbol(self.semantic.scoping(), id) else {
            return false;
        };
        let nodes = self.semantic.nodes();
        let mut pending = vec![symbol];
        let mut visited = BTreeSet::new();
        while let Some(symbol) = pending.pop() {
            if !visited.insert(symbol) {
                continue;
            }
            for reference in self.semantic.symbol_references(symbol) {
                let mut parents = nodes
                    .ancestor_kinds(reference.node_id())
                    .skip_while(|kind| {
                        matches!(
                            kind,
                            AstKind::ParenthesizedExpression(_)
                                | AstKind::TSAsExpression(_)
                                | AstKind::TSNonNullExpression(_)
                                | AstKind::TSSatisfiesExpression(_)
                        )
                    });
                let member = match parents.next() {
                    Some(AstKind::CallExpression(c))
                        if self.runtime_calls.copies(c)
                            && c.arguments.first().is_some_and(|a| {
                                a.span() == nodes.get_node(reference.node_id()).kind().span()
                            })
                            && matches!(parents.next(), Some(AstKind::ExpressionStatement(_)))
                            && super::literal_members::assigned_indices(self.semantic, c)
                                .is_some() =>
                    {
                        continue;
                    }
                    Some(AstKind::VariableDeclarator(d))
                        if d.kind == VariableDeclarationKind::Const =>
                    {
                        let BindingPattern::BindingIdentifier(alias) = &d.id else {
                            return false;
                        };
                        if !self.locals.0.contains(&alias.symbol_id()) {
                            return false;
                        }
                        pending.push(alias.symbol_id());
                        continue;
                    }
                    Some(AstKind::StaticMemberExpression(member)) => {
                        if member.property.name != method {
                            continue;
                        }
                        member.span
                    }
                    Some(AstKind::ComputedMemberExpression(member)) => {
                        if member
                            .static_property_name()
                            .is_some_and(|key| key != method)
                            || super::list_receivers::numeric_index(
                                self.semantic,
                                &member.expression,
                            )
                        {
                            continue;
                        }
                        member.span
                    }
                    Some(AstKind::ReturnStatement(_)) => continue,
                    Some(AstKind::ObjectProperty(_) | AstKind::ArrayExpression(_)) => {
                        let outer = parents.find(|kind| {
                            !matches!(
                                kind,
                                AstKind::ObjectExpression(_)
                                    | AstKind::ObjectProperty(_)
                                    | AstKind::ArrayExpression(_)
                            )
                        });
                        if matches!(outer, Some(AstKind::ReturnStatement(_))) {
                            continue;
                        }
                        return false;
                    }
                    _ => return false,
                };
                if !matches!(parents.next(), Some(AstKind::CallExpression(call)) if call.callee.span() == member)
                {
                    return false;
                }
            }
        }
        true
    }

    fn array_call_has_effects(
        &mut self,
        call: &CallExpression<'a>,
        receiver: &Expression<'a>,
        method: &str,
    ) -> bool {
        let span = (call.span.start, call.span.end);
        let origin = self.local_origin(receiver).filter(|root| {
            matches!(
                self.local_literal(root),
                Some(Expression::ArrayExpression(_))
            )
        });
        if matches!(receiver, Expression::ArrayExpression(_)) || origin.is_some() {
            if self
                .runtime_calls
                .replaced_array_prototypes
                .contains(method)
                || ((origin.is_some_and(|root| root.node_id() != receiver.node_id())
                    || !self.runtime_calls.intact_array_methods.contains(&span))
                    && !self.only_local_array_uses(origin.unwrap_or(receiver), method))
            {
                return true;
            }
        } else if fict_hir::is_mutating_array_method(method)
            || matches!(
                self.local_literal(receiver),
                Some(Expression::ObjectExpression(_))
            )
            || (method != "toSorted" && self.is_effectful_call(call))
        {
            return true;
        }
        // Receiver safety alone says nothing about writes performed by the callback.
        // Check it for aliases and outer arrays too. Sorting can omit the comparator.
        let callback = call.arguments.first();
        if matches!(method, "sort" | "toSorted") {
            if callback.is_none_or(|arg| self.is_undefined_argument(arg)) {
                return false;
            }
        } else if !invocation::ARRAY_CALLBACK_METHODS.contains(&method) {
            return false;
        }
        if self.runtime_calls.intact_array_prototypes
            && invocation::skips_iteration(self.semantic, call, Some(&self.arguments))
        {
            return false;
        }
        !callback
            .and_then(Argument::as_expression)
            .is_some_and(|callback| {
                self.enqueue_call(callback, invocation::Site::callback(call, 0))
            })
    }

    fn is_local_data_member(&self, object: &Expression<'a>, key: Option<&str>) -> bool {
        if key == Some("__proto__") {
            return false;
        }
        match self
            .local_origin(object)
            .and_then(|root| self.local_literal(root))
        {
            Some(Expression::ArrayExpression(_)) => true,
            Some(Expression::ObjectExpression(object)) => object.properties.iter().all(|p| {
                let ObjectPropertyKind::ObjectProperty(p) = p else {
                    return true;
                };
                let name = p.key.static_name();
                if p.kind != PropertyKind::Init {
                    return key
                        .zip(name.as_deref())
                        .is_some_and(|(key, name)| key != name);
                }
                p.computed || p.method || p.shorthand || name.as_deref() != Some("__proto__")
            }),
            _ => false,
        }
    }

    /// Visits what a local write evaluates and reports whether its target is memo-local.
    fn visit_local_target(&mut self, target: &SimpleAssignmentTarget<'a>) -> bool {
        match target {
            SimpleAssignmentTarget::AssignmentTargetIdentifier(id) => {
                identifier_symbol(self.semantic.scoping(), id)
                    .is_some_and(|s| self.locals.0.contains(&s))
            }
            SimpleAssignmentTarget::StaticMemberExpression(m) => {
                self.is_local_data_member(&m.object, Some(m.property.name.as_str()))
            }
            SimpleAssignmentTarget::ComputedMemberExpression(m) => {
                self.visit_expression(&m.expression);
                self.is_local_data_member(&m.object, m.static_property_name().as_deref())
            }
            _ => false,
        }
    }

    // Resolve the lexical owner before accepting an otherwise pure local
    // method. A shadowed Math.max or JSON.stringify is not a builtin contract.
    fn shadows_builtin_method(&self, callee: &Expression<'a>) -> bool {
        let Some(member) = callee.get_member_expr() else {
            return false;
        };
        let Expression::Identifier(root) = member.object().get_inner_expression() else {
            return false;
        };
        identifier_symbol(self.semantic.scoping(), root).is_some()
            && member.static_property_name().is_some_and(|method| {
                PURE_CALLS
                    .iter()
                    .any(|name| name.split_once('.') == Some((root.name.as_str(), method)))
            })
    }

    fn call_name(&self, callee: &Expression<'_>) -> Option<String> {
        match callee.get_inner_expression() {
            Expression::Identifier(identifier) => Some(identifier.name.to_string()),
            Expression::StaticMemberExpression(member) => {
                let Expression::Identifier(object) = member.object.get_inner_expression() else {
                    return None;
                };
                Some(format!("{}.{}", object.name, member.property.name))
            }
            _ => None,
        }
    }

    // Assign invokes the inherited __proto__ setter for an own enumerable key.
    // A literal prototype initializer itself is not an own property. A named
    // target can be written again through another alias after the copy.
    fn may_copy_prototype(&self, source: &Expression<'a>, named: bool) -> bool {
        use super::literal_members::{lookup, stored};
        let mut pending = vec![source];
        let mut seen = BTreeSet::new();
        while let Some(source) = pending.pop() {
            let source = stored(
                self.semantic,
                lookup(self.semantic, source, Vec::new(), PropertyKind::Init, false)
                    .unwrap_or(source),
            );
            if !seen.insert(source.node_id()) {
                continue;
            }
            let Expression::ObjectExpression(object) = source else {
                if named
                    && !matches!(source, Expression::ArrayExpression(_))
                    && !is_plain_primitive_memo_value(source)
                {
                    return true;
                }
                continue;
            };
            for entry in &object.properties {
                let prop = match entry {
                    ObjectPropertyKind::SpreadProperty(s) => {
                        pending.push(&s.argument);
                        continue;
                    }
                    ObjectPropertyKind::ObjectProperty(prop) => prop,
                };
                if prop.computed {
                    let name = prop.key.as_expression().and_then(|k| {
                        super::static_from_entries_key_name(stored(self.semantic, k))
                    });
                    if name.as_deref().is_none_or(|k| k == "__proto__") {
                        return true;
                    }
                } else if (prop.shorthand || prop.method || prop.kind != PropertyKind::Init)
                    && prop.key.static_name().as_deref() == Some("__proto__")
                {
                    return true;
                }
            }
        }
        false
    }

    // A fresh target alone cannot prove a reflective operation is isolated.
    // Converting a key or a descriptor can invoke user code, and a newly
    // installed accessor, prototype or callable can run on a later local read.
    fn plain_metadata_write(
        &self,
        call: &CallExpression<'a>,
        method: &str,
        target: &Expression<'a>,
        array: bool,
    ) -> bool {
        use super::literal_members::{single_use, stored};
        let arg = |i: usize| {
            call.arguments
                .get(i)
                .and_then(Argument::as_expression)
                .map(Expression::get_inner_expression)
        };
        let data = |expr: &Expression<'_>| {
            let value = stored(self.semantic, expr);
            is_plain_primitive_memo_value(value)
                && !matches!(value, Expression::UnaryExpression(u) if u.operator == UnaryOperator::Void)
        };
        let descriptor = |expr: &Expression<'_>| {
            if !single_use(self.semantic, expr) {
                return false;
            }
            let Expression::ObjectExpression(obj) = stored(self.semantic, expr) else {
                return false;
            };
            obj.properties.iter().all(|entry| {
                let ObjectPropertyKind::ObjectProperty(p) = entry else {
                    return false;
                };
                p.kind == PropertyKind::Init
                    && !p.computed
                    && data(&p.value)
                    && matches!(
                        p.key.static_name().as_deref(),
                        Some("value" | "writable" | "configurable" | "enumerable")
                    )
            })
        };
        let safe_key = |name: &str| name != "__proto__" && (!array || name != "length");
        let key = || {
            arg(1)
                .and_then(|expr| super::static_from_entries_key_name(stored(self.semantic, expr)))
                .is_some_and(|name| safe_key(&name))
        };
        match method {
            "freeze" | "seal" | "preventExtensions" => true,
            "setPrototypeOf" => matches!(arg(1), Some(Expression::NullLiteral(_))),
            "set" => call.arguments.len() == 3 && key() && arg(2).is_some_and(data),
            "deleteProperty" => key() && (!array || single_use(self.semantic, target)),
            "defineProperty" => key() && arg(2).is_some_and(descriptor),
            "defineProperties" => {
                let Some(Expression::ObjectExpression(props)) = arg(1) else {
                    return false;
                };
                props.properties.iter().all(|entry| {
                    let ObjectPropertyKind::ObjectProperty(p) = entry else {
                        return false;
                    };
                    p.kind == PropertyKind::Init
                        && p.key.static_name().as_deref().is_some_and(safe_key)
                        && descriptor(&p.value)
                })
            }
            _ => false,
        }
    }

    fn is_effectful_call(&self, call: &CallExpression<'_>) -> bool {
        let span = (call.span.start, call.span.end);
        if self.runtime_calls.writes.contains(&span) {
            return true;
        }
        if let Some(method) = self.runtime_calls.writes_first.get(&span) {
            // The write is isolated only on a plain target constructed during this
            // evaluation. Object.assign can also trigger a setter on the target.
            let Some(target) = call.arguments.first().and_then(Argument::as_expression) else {
                return true;
            };
            let copy = method == "assign";
            let target = if copy {
                if call.arguments.iter().skip(1).any(|arg| {
                    arg.as_expression().is_none_or(|source| {
                        self.may_copy_prototype(source, target.get_identifier_reference().is_some())
                    })
                }) {
                    return true;
                }
                self.local_origin(target).unwrap_or(target)
            } else {
                target
            };
            let literal = self
                .local_literal(target)
                .unwrap_or(target.get_inner_expression());
            if !copy
                && !self.plain_metadata_write(
                    call,
                    method,
                    target,
                    matches!(literal, Expression::ArrayExpression(_)),
                )
            {
                return true;
            }
            return !match literal {
                Expression::ArrayExpression(_) => {
                    !copy || super::literal_members::assigned_indices(self.semantic, call).is_some()
                },
                Expression::ObjectExpression(object) => object.properties.iter().all(|entry| {
                    matches!(entry, ObjectPropertyKind::ObjectProperty(p)
                        if p.kind == PropertyKind::Init && p.key.static_name().as_deref() != Some("__proto__"))
                }),
                _ => false,
            };
        }
        if self.runtime_calls.readonly_methods.contains(&span) {
            return false;
        }
        let Some(name) = self.call_name(&call.callee) else {
            return true;
        };
        if PURE_CALLS.contains(&name.as_str())
            && let Expression::Identifier(id) = call.callee.get_inner_expression()
            && identifier_symbol(self.semantic.scoping(), id).is_some()
        {
            return true;
        }
        if self.is_user_code_invoking_builtin(&name, call) {
            return true;
        }
        if PURE_CALLS.contains(&name.as_str()) {
            return false;
        }
        if EFFECTFUL_CALLS.contains(&name.as_str())
            || name.starts_with("console.")
            || name.starts_with("document.")
            || name.starts_with("window.")
        {
            return true;
        }
        call.callee.get_member_expr().is_some_and(|member| {
            member
                .static_property_name()
                .is_some_and(|name| MUTATING_MEMBER_PROPERTIES.contains(&name))
                || matches!(member.object().get_inner_expression(),
                    Expression::Identifier(id) if matches!(id.name.as_str(), "document" | "window"))
        })
    }

    fn is_user_code_invoking_builtin(&self, name: &str, call: &CallExpression<'_>) -> bool {
        let mut values = call.arguments.iter().filter_map(Argument::as_expression);
        let can_invoke = match name {
            "JSON.parse" => call.arguments.len() > 1,
            "JSON.stringify" => !values.all(is_plain_memo_data_value),
            "Object.values" | "Object.entries" => values
                .next()
                .is_some_and(|source| !is_plain_memo_data_value(source)),
            "Array.from" => {
                call.arguments.len() > 1
                    || values
                        .next()
                        .is_some_and(|source| !is_plain_array_from_source(source))
            }
            "String" | "Number" | "parseInt" | "parseFloat" | "isNaN" | "isFinite" => {
                !values.all(is_plain_primitive_memo_value)
            }
            _ => return false,
        };
        can_invoke || call.arguments.iter().any(Argument::is_spread)
    }

    fn visit_class_property(&mut self, property: &PropertyDefinition<'a>) {
        self.visit_decorators(&property.decorators);
        if property.computed {
            self.visit_property_key(&property.key);
        }
        if property.r#static
            && let Some(value) = &property.value
        {
            self.visit_expression(value);
        }
    }

    fn visit_class_accessor(&mut self, property: &AccessorProperty<'a>) {
        self.visit_decorators(&property.decorators);
        if property.computed {
            self.visit_property_key(&property.key);
        }
        if property.r#static
            && let Some(value) = &property.value
        {
            self.visit_expression(value);
        }
    }
}

impl<'a> Visit<'a> for MemoSideEffectAnalyzer<'_, 'a> {
    fn visit_member_expression(&mut self, member: &MemberExpression<'a>) {
        for getter in self.arguments.getters(self.semantic, member) {
            self.enqueue_call(getter, invocation::Site::new(member.node_id()));
        }
        walk_member_expression(self, member);
    }

    fn visit_object_property_kind(&mut self, entry: &ObjectPropertyKind<'a>) {
        if let ObjectPropertyKind::SpreadProperty(spread) = entry {
            for getter in self
                .arguments
                .copied_getters(self.semantic, &spread.argument)
            {
                self.enqueue_callback(getter);
            }
        }
        oxc::ast_visit::walk::walk_object_property_kind(self, entry);
    }

    fn visit_variable_declarator(&mut self, decl: &VariableDeclarator<'a>) {
        for (value, site) in
            invocation::declaration(self, |v| &mut v.arguments, self.semantic, decl)
        {
            self.enqueue_call(value, site);
        }
    }

    fn visit_function(&mut self, _function: &Function<'a>, _flags: ScopeFlags) {
        // The call visitor schedules invoked functions. Creating one is lazy.
    }

    fn visit_arrow_function_expression(&mut self, _function: &ArrowFunctionExpression<'a>) {
        // The call visitor schedules invoked functions. Creating one is lazy.
    }

    fn visit_assignment_expression(
        &mut self,
        expression: &oxc::ast::ast::AssignmentExpression<'a>,
    ) {
        let local = expression
            .left
            .as_simple_assignment_target()
            .is_some_and(|target| self.visit_local_target(target));
        if !local {
            self.found = true;
            return;
        }
        self.visit_expression(&expression.right);
    }

    fn visit_update_expression(&mut self, expression: &oxc::ast::ast::UpdateExpression<'a>) {
        if !self.visit_local_target(&expression.argument) {
            self.found = true;
        }
    }

    fn visit_await_expression(&mut self, _expression: &oxc::ast::ast::AwaitExpression<'a>) {
        self.found = true;
    }

    fn visit_new_expression(&mut self, _expression: &oxc::ast::ast::NewExpression<'a>) {
        self.found = true;
    }

    fn visit_throw_statement(&mut self, _statement: &oxc::ast::ast::ThrowStatement<'a>) {
        self.found = true;
    }

    fn visit_unary_expression(&mut self, expression: &oxc::ast::ast::UnaryExpression<'a>) {
        if expression.operator == UnaryOperator::Delete {
            self.found = true;
        } else {
            self.visit_expression(&expression.argument);
        }
    }

    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if self.found {
            return;
        }
        self.visit_expression(&call.callee);
        for argument in &call.arguments {
            self.visit_argument(argument);
        }
        if self.found {
            return;
        }
        let callee = call.callee.get_inner_expression();
        if self.shadows_builtin_method(callee) {
            self.found = true;
            return;
        }
        if self
            .runtime_calls
            .reflect_apply
            .contains(&(call.span.start, call.span.end))
            && let Some(target) = call.arguments.first().and_then(Argument::as_expression)
            && self.enqueue_call(target, invocation::Site::reflect(call))
        {
            return;
        }
        if self.enqueue_call(callee, invocation::Site::new(call.node_id.get())) {
            return;
        }
        for getter in self.arguments.reflected_getters(self.semantic, call) {
            self.enqueue_call(getter, invocation::Site::new(call.node_id()));
        }
        if self.runtime_calls.copies(call) {
            for source in call
                .arguments
                .iter()
                .skip(1)
                .filter_map(Argument::as_expression)
            {
                for getter in self.arguments.copied_getters(self.semantic, source) {
                    self.enqueue_callback(getter);
                }
            }
        }
        if let Some(member) = callee.get_member_expr()
            && let Some(method) = member.static_property_name()
            && local_array_method(method)
        {
            self.found =
                self.array_call_has_effects(call, member.object().get_inner_expression(), method);
            return;
        }
        if let Some(member) = callee.get_member_expr() {
            if let Some(method) = access(self.semantic, member, PropertyKind::Init) {
                self.enqueue_call(method, invocation::Site::new(call.node_id.get()));
            } else if matches!(member.static_property_name(), Some("call" | "apply"))
                && self.enqueue_call(member.object(), invocation::Site::new(call.node_id.get()))
            {
                return;
            } else if member.static_property_name() == Some("bind")
                && self.arguments.can_bind(self.semantic, member.object())
            {
                // Evaluating the receiver may have run a getter. Binding
                // its result does not invoke the returned function.
                return;
            }
        }
        self.found = self.is_effectful_call(call);
    }

    fn visit_class(&mut self, class: &Class<'a>) {
        if self.found {
            return;
        }
        self.visit_decorators(&class.decorators);
        if let Some(super_class) = &class.super_class {
            self.visit_expression(super_class);
        }
        for element in &class.body.body {
            if self.found {
                return;
            }
            match element {
                ClassElement::StaticBlock(block) => {
                    for statement in &block.body {
                        self.visit_statement(statement);
                    }
                }
                ClassElement::MethodDefinition(method) => {
                    self.visit_decorators(&method.decorators);
                    if method.computed {
                        self.visit_property_key(&method.key);
                    }
                }
                ClassElement::PropertyDefinition(property) => {
                    self.visit_class_property(property);
                }
                ClassElement::AccessorProperty(property) => {
                    self.visit_class_accessor(property);
                }
                ClassElement::TSIndexSignature(_) => {}
            }
        }
    }
}

fn is_plain_primitive_memo_value(expression: &Expression<'_>) -> bool {
    match expression.get_inner_expression() {
        Expression::StringLiteral(_)
        | Expression::NumericLiteral(_)
        | Expression::BooleanLiteral(_)
        | Expression::NullLiteral(_)
        | Expression::BigIntLiteral(_) => true,
        Expression::UnaryExpression(unary)
            if matches!(
                unary.operator,
                UnaryOperator::UnaryPlus
                    | UnaryOperator::UnaryNegation
                    | UnaryOperator::LogicalNot
                    | UnaryOperator::BitwiseNot
                    | UnaryOperator::Void
            ) =>
        {
            is_plain_primitive_memo_value(&unary.argument)
        }
        _ => false,
    }
}

fn is_plain_memo_data_value(expression: &Expression<'_>) -> bool {
    let expression = expression.get_inner_expression();
    if is_plain_primitive_memo_value(expression) {
        return true;
    }
    match expression {
        Expression::ArrayExpression(array) => array.elements.iter().all(|element| match element {
            ArrayExpressionElement::Elision(_) => true,
            ArrayExpressionElement::SpreadElement(_) => false,
            _ => element
                .as_expression()
                .is_some_and(is_plain_memo_data_value),
        }),
        Expression::ObjectExpression(object) => object.properties.iter().all(|property| {
            let ObjectPropertyKind::ObjectProperty(property) = property else {
                return false;
            };
            !property.computed && is_plain_memo_data_value(&property.value)
        }),
        _ => false,
    }
}

fn is_plain_array_from_source(expression: &Expression<'_>) -> bool {
    matches!(
        expression.get_inner_expression(),
        Expression::StringLiteral(_) | Expression::ArrayExpression(_)
    ) && is_plain_memo_data_value(expression)
}
