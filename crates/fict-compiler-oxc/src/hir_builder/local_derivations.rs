//! Infer a tracked read through small, synchronous, same-module data functions.
//! Unknown calls and side effects end the proof. Nothing is evaluated at compile time.
use super::*;
use oxc::ast::ast::{Argument, FormalParameters, FunctionBody, TSType};

#[derive(Clone, Copy, PartialEq, Eq)]
enum Value {
    String,
    Primitive,
    StringArray,
    Record,
    RegExp,
    Unknown,
}

impl Value {
    fn primitive(self) -> bool {
        matches!(self, Self::String | Self::Primitive)
    }
}

struct Evaluator<'s> {
    semantic: &'s Semantic<'s>,
    factories: &'s factory_callbacks::FactoryCallbacks,
    aliases: &'s StaticHookAliases,
    active: BTreeSet<SymbolId>,
    tracked: BTreeSet<SymbolId>,
    slots: Option<&'s SlotReaders>,
    used_slot: bool,
    remaining: u16,
}
type Locals = BTreeMap<SymbolId, Value>;

pub(super) fn tracked_readers(
    semantic: &Semantic<'_>,
    factories: &factory_callbacks::FactoryCallbacks,
    aliases: &StaticHookAliases,
    bindings: &BTreeMap<SymbolId, BindingId>,
) -> Vec<fict_hir::RuntimeBindingFact> {
    let mut result = Vec::new();
    for (&symbol, &binding) in bindings {
        let scoping = semantic.scoping();
        let name = scoping.symbol_name(symbol);
        let candidate = match semantic.symbol_declaration(symbol).kind() {
            AstKind::Function(f) => f.params.items.is_empty(),
            AstKind::VariableDeclarator(v) => {
                matches!(v.init.as_ref().map(Expression::get_inner_expression),
                Some(Expression::ArrowFunctionExpression(f)) if f.params.items.is_empty())
            }
            _ => false,
        };
        if !candidate || is_hook_name(name) || name.starts_with(char::is_uppercase) {
            continue;
        }
        let mut evaluator = Evaluator::new(semantic, factories, aliases);
        if evaluator.function(symbol, &[]).is_some() && !evaluator.tracked.is_empty() {
            result.push(fict_hir::RuntimeBindingFact {
                binding,
                kind: fict_hir::RuntimeBindingKind::LocalReader,
            });
        }
    }
    result
}

pub(super) fn consumes_primitives(
    semantic: &Semantic<'_>,
    factories: &factory_callbacks::FactoryCallbacks,
    aliases: &StaticHookAliases,
    call: &CallExpression<'_>,
    receivers: &BTreeMap<SymbolId, StateReceiverKind>,
) -> bool {
    let Expression::Identifier(callee) = call.callee.get_inner_expression() else {
        return false;
    };
    let scoping = semantic.scoping();
    let Some(symbol) = identifier_symbol(scoping, callee) else {
        return false;
    };
    if call.arguments.is_empty() {
        return false;
    }
    let mut values = Vec::new();
    for arg in &call.arguments {
        let Some(value) = arg.as_expression() else {
            return false;
        };
        let kind = classify_state_receiver_assignment(scoping, value, receivers);
        match kind {
            StateReceiverKind::String => values.push(Value::String),
            StateReceiverKind::Number => values.push(Value::Primitive),
            _ if matches!(
                value.get_inner_expression(),
                Expression::NullLiteral(_) | Expression::BooleanLiteral(_)
            ) =>
            {
                values.push(Value::Primitive)
            }
            _ => return false,
        }
    }
    Evaluator::new(semantic, factories, aliases)
        .function(symbol, &values)
        .is_some()
}

struct SlotReader {
    kind: PropertyKind,
    result: Value,
    signals: BTreeSet<SymbolId>,
}

/// Prove the receiver stable once per literal, even if setup calls many
/// different methods. Ordinary calls keep their existing binding analysis.
#[derive(Default)]
pub(super) struct SlotReaders(BTreeMap<oxc::syntax::node::NodeId, BTreeMap<String, SlotReader>>);

impl SlotReaders {
    pub(super) fn collect(
        semantic: &Semantic<'_>,
        factories: &factory_callbacks::FactoryCallbacks,
        aliases: &StaticHookAliases,
    ) -> Self {
        let mut slots = Self::default();
        if !factories.has_signals() {
            return slots;
        }
        'records: for node in semantic.nodes().iter() {
            let AstKind::VariableDeclarator(d) = node.kind() else {
                continue;
            };
            let BindingPattern::BindingIdentifier(id) = &d.id else {
                continue;
            };
            let Some(Expression::ObjectExpression(object)) =
                d.init.as_ref().map(Expression::get_inner_expression)
            else {
                continue;
            };
            if d.kind != VariableDeclarationKind::Const {
                continue;
            }
            let mut methods = BTreeMap::new();
            let mut readers = BTreeMap::new();
            for (key, prop) in record_members::properties(object) {
                let Some(target) = literal_members::local_function(semantic, &prop.value) else {
                    continue;
                };
                if prop.kind == PropertyKind::Init {
                    methods.insert(key.clone(), target);
                } else if prop.kind == PropertyKind::Get && literal_members::uses_this(target) {
                    // Merely selecting another getter could replace the reader.
                    continue 'records;
                }
                let Some((parameters, body)) = invocation::synchronous(target) else {
                    continue;
                };
                let implicit =
                    matches!(target, AstKind::ArrowFunctionExpression(f) if f.expression);
                let mut evaluator = Evaluator::new(semantic, factories, aliases);
                if let Some(result) = evaluator.body(parameters, body, implicit, &[])
                    && !evaluator.tracked.is_empty()
                {
                    readers.insert(
                        key,
                        SlotReader {
                            kind: prop.kind,
                            result,
                            signals: evaluator.tracked,
                        },
                    );
                }
            }
            if !readers.is_empty()
                && literal_members::only_reads_slots(semantic, id.symbol_id(), 1, |name| {
                    methods.get(name).copied()
                })
            {
                slots.0.insert(object.node_id.get(), readers);
            }
        }
        slots
    }

    pub(super) fn reads(
        &self,
        semantic: &Semantic<'_>,
        factories: &factory_callbacks::FactoryCallbacks,
        aliases: &StaticHookAliases,
        expression: &Expression<'_>,
    ) -> Option<BTreeSet<SymbolId>> {
        if self.0.is_empty() {
            return None;
        }
        let mut evaluator = Evaluator::new(semantic, factories, aliases);
        evaluator.slots = Some(self);
        evaluator.expr(expression, &Locals::new())?;
        evaluator.used_slot.then_some(evaluator.tracked)
    }

    fn select(&self, semantic: &Semantic<'_>, expression: &Expression<'_>) -> Option<&SlotReader> {
        let (source, kind) = match expression.get_inner_expression() {
            Expression::CallExpression(call) if call.arguments.is_empty() => {
                (&call.callee, PropertyKind::Init)
            }
            member if member.is_member_expression() => (member, PropertyKind::Get),
            _ => return None,
        };
        let mut keys = Vec::new();
        let record = literal_members::base(semantic, source, &mut keys, &mut BTreeMap::new())?;
        let [key] = keys.as_slice() else { return None };
        self.0
            .get(&record.node_id())?
            .get(key)
            .filter(|reader| reader.kind == kind)
    }
}

impl<'s> Evaluator<'s> {
    fn new(
        semantic: &'s Semantic<'s>,
        factories: &'s factory_callbacks::FactoryCallbacks,
        aliases: &'s StaticHookAliases,
    ) -> Self {
        Self {
            semantic,
            factories,
            aliases,
            active: BTreeSet::new(),
            tracked: BTreeSet::new(),
            slots: None,
            used_slot: false,
            remaining: 256,
        }
    }

    fn function(&mut self, symbol: SymbolId, args: &[Value]) -> Option<Value> {
        if self.semantic.scoping().symbol_is_mutated(symbol)
            || self.active.len() >= 16
            || !self.active.insert(symbol)
        {
            return None;
        }
        let (parameters, body, implicit) = match self.semantic.symbol_declaration(symbol).kind() {
            AstKind::Function(f) if !f.r#async && !f.generator => {
                (&*f.params, f.body.as_deref()?, false)
            }
            AstKind::VariableDeclarator(v) => {
                let Expression::ArrowFunctionExpression(f) =
                    v.init.as_ref()?.get_inner_expression()
                else {
                    return None;
                };
                if f.r#async {
                    return None;
                }
                (&*f.params, &*f.body, f.expression)
            }
            _ => return None,
        };
        let value = self.body(parameters, body, implicit, args);
        self.active.remove(&symbol);
        value
    }

    fn body(
        &mut self,
        parameters: &FormalParameters<'_>,
        body: &FunctionBody<'_>,
        implicit: bool,
        args: &[Value],
    ) -> Option<Value> {
        if parameters.items.len() != args.len() || parameters.rest.is_some() {
            return None;
        }
        let mut locals = Locals::new();
        for (p, &arg) in parameters.items.iter().zip(args) {
            let BindingPattern::BindingIdentifier(id) = &p.pattern else {
                return None;
            };
            if p.initializer.is_some() {
                return None;
            }
            let value = if arg == Value::Unknown {
                match p.type_annotation.as_deref().map(|a| &a.type_annotation) {
                    Some(TSType::TSStringKeyword(_)) => Value::String,
                    Some(TSType::TSNumberKeyword(_) | TSType::TSBooleanKeyword(_)) => {
                        Value::Primitive
                    }
                    _ => arg,
                }
            } else {
                arg
            };
            locals.insert(id.symbol_id.get()?, value);
        }
        let (last, declarations) = body.statements.split_last()?;
        for stmt in declarations {
            let Statement::VariableDeclaration(declaration) = stmt else {
                return None;
            };
            if declaration.kind != VariableDeclarationKind::Const {
                return None;
            }
            for d in &declaration.declarations {
                let v = self.expr(d.init.as_ref()?, &locals)?;
                match &d.id {
                    BindingPattern::BindingIdentifier(id) => {
                        locals.insert(id.symbol_id.get()?, v);
                    }
                    BindingPattern::ArrayPattern(pattern)
                        if v == Value::StringArray && pattern.rest.is_none() =>
                    {
                        for p in pattern.elements.iter().flatten() {
                            let id = match p {
                                BindingPattern::BindingIdentifier(id) => id,
                                BindingPattern::AssignmentPattern(p)
                                    if matches!(
                                        p.right.get_inner_expression(),
                                        Expression::StringLiteral(_)
                                    ) =>
                                {
                                    let BindingPattern::BindingIdentifier(id) = &p.left else {
                                        return None;
                                    };
                                    id
                                }
                                _ => return None,
                            };
                            locals.insert(id.symbol_id.get()?, Value::String);
                        }
                    }
                    _ => return None,
                }
            }
        }
        let expression = match last {
            Statement::ReturnStatement(s) => s.argument.as_ref()?,
            Statement::ExpressionStatement(s) if implicit => &s.expression,
            _ => return None,
        };
        self.expr(expression, &locals)
    }

    fn expr(&mut self, expression: &Expression<'_>, locals: &Locals) -> Option<Value> {
        self.remaining = self.remaining.checked_sub(1)?;
        if let Some(slot) = self.slots.and_then(|s| s.select(self.semantic, expression)) {
            self.tracked.extend(&slot.signals);
            self.used_slot = true;
            return Some(slot.result);
        }
        let scoping = self.semantic.scoping();
        match expression.get_inner_expression() {
            Expression::StringLiteral(_) => Some(Value::String),
            Expression::NumericLiteral(_)
            | Expression::BooleanLiteral(_)
            | Expression::NullLiteral(_) => Some(Value::Primitive),
            Expression::RegExpLiteral(_) => Some(Value::RegExp),
            Expression::Identifier(id) => match identifier_symbol(scoping, id) {
                Some(symbol) => locals.get(&symbol).copied(),
                None if matches!(id.name.as_str(), "NaN" | "undefined") => Some(Value::Primitive),
                _ => None,
            },
            Expression::ObjectExpression(obj) => {
                for prop in &obj.properties {
                    let OxcObjectPropertyKind::ObjectProperty(p) = prop else {
                        return None;
                    };
                    if p.computed || p.method || p.kind != PropertyKind::Init {
                        return None;
                    }
                    self.expr(&p.value, locals)?;
                }
                Some(Value::Record)
            }
            Expression::UnaryExpression(e)
                if matches!(
                    e.operator,
                    OxcUnaryOperator::LogicalNot | OxcUnaryOperator::Typeof
                ) =>
            {
                self.expr(&e.argument, locals)?;
                Some(Value::Primitive)
            }
            Expression::BinaryExpression(e) => {
                let left = self.expr(&e.left, locals)?;
                let right = self.expr(&e.right, locals)?;
                (left.primitive() && right.primitive()).then_some(Value::Primitive)
            }
            Expression::ConditionalExpression(e) => {
                self.expr(&e.test, locals)?;
                let left = self.expr(&e.consequent, locals)?;
                let right = self.expr(&e.alternate, locals)?;
                Some(if left == right {
                    left
                } else if left.primitive() && right.primitive() {
                    Value::Primitive
                } else {
                    Value::Unknown
                })
            }
            Expression::CallExpression(call) if !call.optional => self.call(call, locals),
            _ => None,
        }
    }

    fn call(&mut self, call: &CallExpression<'_>, locals: &Locals) -> Option<Value> {
        let scoping = self.semantic.scoping();
        if call.arguments.is_empty()
            && self.factories.host(scoping, self.aliases, &call.callee)
                == Some(runtime_callbacks::RuntimeCallbackHost::Signal)
        {
            let path = static_alias_source_path(scoping, &call.callee)?;
            self.tracked
                .insert(self.aliases.resolve(&path).binding_root()?);
            return Some(
                match self
                    .factories
                    .signal_value_family(scoping, self.aliases, call)
                {
                    StateReceiverKind::String => Value::String,
                    StateReceiverKind::Number => Value::Primitive,
                    _ => Value::Unknown,
                },
            );
        }
        let mut args = Vec::new();
        for a in &call.arguments {
            args.push(self.expr(Argument::as_expression(a)?, locals)?);
        }
        match call.callee.get_inner_expression() {
            Expression::Identifier(id) => {
                if let Some(symbol) = identifier_symbol(scoping, id) {
                    return self.function(symbol, &args);
                }
                (matches!(
                    id.name.as_str(),
                    "parseInt" | "parseFloat" | "isNaN" | "isFinite"
                ) && args.iter().all(|v| v.primitive())
                    && self
                        .aliases
                        .path_is_intact(&StaticAliasPath::unresolved_global(id.name.to_string())))
                .then_some(Value::Primitive)
            }
            Expression::StaticMemberExpression(m)
                if !m.optional && self.expr(&m.object, locals)? == Value::String =>
            {
                let method = m.property.name.as_str();
                if !self
                    .aliases
                    .builtin_prototype_method_is_intact(StateReceiverKind::String, method)
                {
                    return None;
                }
                match (method, args.as_slice()) {
                    ("toUpperCase" | "toLowerCase" | "trim", []) => Some(Value::String),
                    ("replace" | "replaceAll", [Value::String | Value::RegExp, Value::String]) => {
                        Some(Value::String)
                    }
                    ("split", [] | [Value::String]) => Some(Value::StringArray),
                    _ => None,
                }
            }
            _ => None,
        }
    }
}
