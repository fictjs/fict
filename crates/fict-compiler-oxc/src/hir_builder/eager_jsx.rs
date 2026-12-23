//! A DOM template can claim its SSR node only while its insertion scope is active.

use std::collections::{BTreeMap, BTreeSet};

use fict_hir::JsxInsertion;
use oxc::{
    ast::{
        AstKind,
        ast::{
            Argument, ArrayExpression, ArrayExpressionElement, AssignmentExpression,
            BindingPattern, CallExpression, Expression, ForStatementLeft, JSXElementName,
            MemberExpression, PropertyKey, Statement, VariableDeclarator,
        },
    },
    semantic::{AstNode, Semantic, SymbolId},
    span::{GetSpan, Span},
    syntax::{
        node::NodeId,
        operator::{BinaryOperator, LogicalOperator, UnaryOperator},
    },
};

use super::{
    function_abi::is_component_name,
    identifier_symbol,
    literal_members::{callable, results_of},
};

/// When the value of a JSX expression gets into the page. While hydrating, a template claims the
/// server nodes at the current position, so only JSX that goes straight there may become one. JSX
/// that setup keeps, that a function receives or that follows other content in a list stays a
/// VNode, which claims its nodes when it is inserted.
pub(super) fn insertion(semantic: &Semantic<'_>, jsx: NodeId) -> JsxInsertion {
    let mut flow = Flow {
        semantic,
        pending: vec![Value {
            node: jsx,
            slots: Vec::new(),
            later: false,
            answer: false,
        }],
        seen: BTreeSet::new(),
        functions: BTreeSet::new(),
        ordered: BTreeMap::new(),
        unknown_caller: false,
    };
    let mut later = false;
    while let Some(value) = flow.pending.pop() {
        match flow.follow(value) {
            JsxInsertion::Element => return JsxInsertion::Element,
            end => later |= end == JsxInsertion::Later,
        }
    }
    if later {
        JsxInsertion::Later
    } else if flow.unknown_caller {
        JsxInsertion::Caller
    } else {
        JsxInsertion::Direct
    }
}

/// A JSX value on its way into the page.
#[derive(Clone)]
struct Value {
    node: NodeId,
    /// The lists and objects that contain it.
    slots: Vec<Slot>,
    /// Its insertion does not follow its evaluation at once.
    later: bool,
    /// It is what a function made of the JSX that it received.
    answer: bool,
}

impl Value {
    fn end(&self) -> JsxInsertion {
        if self.later {
            JsxInsertion::Later
        } else {
            JsxInsertion::Direct
        }
    }
}

/// Where the JSX in a list comes from.
#[derive(Default)]
struct Homes {
    jsx: BTreeSet<Option<NodeId>>,
    /// Functions whose results are known already.
    functions: BTreeSet<NodeId>,
}

struct Flow<'s, 'a> {
    semantic: &'s Semantic<'a>,
    pending: Vec<Value>,
    seen: BTreeSet<(NodeId, usize, bool, bool)>,
    functions: BTreeSet<(SymbolId, usize, bool)>,
    /// The answers of `keeps_order`.
    ordered: BTreeMap<NodeId, bool>,
    unknown_caller: bool,
}

/// Lists and objects around a value that the analysis tells apart.
const MAX_SLOTS: usize = 8;

/// The node that a value reaches next, or how its way ends.
type Step = Result<NodeId, JsxInsertion>;

impl<'s, 'a> Flow<'s, 'a> {
    fn push(&mut self, value: Value) {
        let state = (value.node, value.slots.len(), value.later, value.answer);
        if self.seen.insert(state) {
            self.pending.push(value);
        }
    }

    fn follow(&mut self, mut value: Value) -> JsxInsertion {
        // A recursive function can put each of its results into another list.
        while value.slots.len() <= MAX_SLOTS {
            match self.step(&mut value) {
                Ok(node) => value.node = node,
                Err(end) => return end,
            }
        }
        JsxInsertion::Later
    }

    fn step(&mut self, value: &mut Value) -> Step {
        let nodes = self.semantic.nodes();
        let kind = nodes.get_node(value.node).kind();
        let span = kind.span();
        let parent = nodes.parent_node(value.node);
        match parent.kind() {
            AstKind::ParenthesizedExpression(_)
            | AstKind::TSAsExpression(_)
            | AstKind::TSSatisfiesExpression(_)
            | AstKind::TSNonNullExpression(_)
            | AstKind::ChainExpression(_)
            | AstKind::LogicalExpression(_)
            | AstKind::ObjectExpression(_)
            | AstKind::SpreadElement(_) => {}
            AstKind::ConditionalExpression(choice) if choice.test.span() != span => {}
            AstKind::SequenceExpression(list)
                if list
                    .expressions
                    .last()
                    .is_some_and(|last| last.span() == span) => {}
            AstKind::AwaitExpression(_) => value.later = true,
            AstKind::ArrayExpression(_) => {
                if !matches!(kind, AstKind::SpreadElement(_)) {
                    value.slots.push(Slot::Item);
                }
                value.later |= !self.keeps_order(parent.id());
            }
            AstKind::ObjectProperty(property) if property.value.span() == span => {
                let key = property.key.static_name().map(|name| name.into_owned());
                value.slots.push(Slot::Property(key));
                value.later = true;
            }
            AstKind::CallExpression(call) if call.callee.span() != span => {
                return self.argument(parent.id(), call, value);
            }
            AstKind::NewExpression(new)
                if matches!(new.callee.get_inner_expression(), Expression::Identifier(id)
                    if matches!(id.name.as_str(), "Map" | "Set" | "WeakMap" | "WeakSet")) =>
            {
                return Err(JsxInsertion::Later);
            }
            AstKind::VariableDeclarator(var)
                if var.init.as_ref().is_some_and(|init| init.span() == span) =>
            {
                return self.declaration(parent.id(), var, value);
            }
            AstKind::AssignmentExpression(assignment) if assignment.right.span() == span => {
                let binding = assigned_binding(self.semantic, assignment, &mut value.slots);
                return Err(
                    binding.map_or(JsxInsertion::Direct, |binding| self.keep(binding, value))
                );
            }
            AstKind::AssignmentPattern(default) if default.right.span() == span => {
                return Err(self.keep_in(&default.left, value));
            }
            AstKind::FormalParameter(parameter)
                if parameter
                    .initializer
                    .as_ref()
                    .is_some_and(|default| default.span() == span) =>
            {
                return Err(self.keep_in(&parameter.pattern, value));
            }
            AstKind::PropertyDefinition(_) | AstKind::AccessorProperty(_) => {
                self.unknown_caller = true;
                return Err(value.end());
            }
            AstKind::ForOfStatement(repeat) if repeat.right.span() == span => {
                value.slots.pop();
                if let ForStatementLeft::VariableDeclaration(items) = &repeat.left {
                    for item in &items.declarations {
                        self.keep_in(&item.id, value);
                    }
                }
                return Err(JsxInsertion::Later);
            }
            AstKind::YieldExpression(_) => return Err(JsxInsertion::Later),
            AstKind::ReturnStatement(_) => return self.result(parent.id(), value),
            AstKind::ExpressionStatement(_) if self.is_arrow_result(parent.id()) => {
                return self.result(parent.id(), value);
            }
            AstKind::JSXExpressionContainer(_) | AstKind::JSXSpreadAttribute(_) => {
                return Err(value.end());
            }
            kind if kind
                .as_member_expression_kind()
                .is_some_and(|member| member.object().span() == span) =>
            {
                return self.member(parent.id(), value);
            }
            _ => return Err(JsxInsertion::Direct),
        }
        Ok(parent.id())
    }

    /// The value is the result of the function around `node`.
    fn result(&mut self, node: NodeId, value: &mut Value) -> Step {
        let Some(function) = self.function_around(node) else {
            return Err(JsxInsertion::Direct);
        };
        let mut name = None;
        match self.semantic.nodes().get_node(function).kind() {
            AstKind::Function(f) => {
                value.later |= f.r#async || f.generator;
                name = f.id.as_ref().and_then(|id| id.symbol_id.get());
            }
            AstKind::ArrowFunctionExpression(f) => value.later |= f.r#async,
            _ => {}
        }
        let (site, parent) = self.outer(function);
        if let AstKind::VariableDeclarator(var) = parent.kind()
            && let BindingPattern::BindingIdentifier(id) = &var.id
        {
            name = id.symbol_id.get();
        }
        if let AstKind::CallExpression(call) = parent.kind() {
            return self.callback(parent.id(), call, site, value);
        }
        if let Some(name) = name {
            // Setup runs a hook before it evaluates the JSX that contains the call.
            self.unknown_caller |= super::is_hook_name(self.semantic.scoping().symbol_name(name))
                || !self.is_component(name) && is_exported(self.semantic, function);
            self.callers(name, value);
        } else {
            self.unknown_caller |=
                !matches!(parent.kind(), AstKind::ObjectProperty(p) if is_component_key(&p.key));
        }
        Err(value.end())
    }

    /// The runtime calls a component where it inserts the output.
    fn is_component(&self, name: SymbolId) -> bool {
        is_component_name(Some(self.semantic.scoping().symbol_name(name)))
    }

    /// Continue in every place that calls the function `name`, which returns the value.
    fn callers(&mut self, name: SymbolId, value: &Value) {
        if !self
            .functions
            .insert((name, value.slots.len(), value.later))
        {
            return;
        }
        let scoping = self.semantic.scoping();
        let component = self.is_component(name);
        for reference in self.semantic.symbol_references(name) {
            if !reference.is_read() {
                continue;
            }
            let (site, parent) = self.outer(reference.node_id());
            let mut value = value.clone();
            match parent.kind() {
                AstKind::CallExpression(call) if !component || call.callee.span() == site => {
                    if let Ok(node) = self.callback(parent.id(), call, site, &mut value) {
                        self.push(Value { node, ..value });
                    }
                }
                AstKind::VariableDeclarator(var)
                    if let BindingPattern::BindingIdentifier(alias) = &var.id
                        && let Some(alias) = alias.symbol_id.get()
                        && !scoping.symbol_is_mutated(alias) =>
                {
                    self.callers(alias, &value);
                }
                // `const wrap = View => props => <View {...props} />`
                AstKind::JSXOpeningElement(_) | AstKind::JSXClosingElement(_) => {}
                _ => self.unknown_caller |= !component,
            }
        }
    }

    /// `call` calls the function at `function`, which returns the value, or receives it.
    fn callback(
        &mut self,
        node: NodeId,
        call: &CallExpression<'a>,
        function: Span,
        value: &mut Value,
    ) -> Step {
        if call.callee.span() == function {
            return Ok(node);
        }
        let method = call.callee.get_member_expr().and_then(member_key);
        match method.as_deref() {
            Some("map" | "flatMap" | "from") => {
                if method.as_deref() != Some("flatMap")
                    || !matches!(value.slots.last(), Some(Slot::Item))
                {
                    value.slots.push(Slot::Item);
                }
                value.later |= !self.keeps_order(node);
                return Ok(node);
            }
            Some("reduce" | "reduceRight") => {
                value.later = true;
                return Ok(node);
            }
            Some(
                "every" | "filter" | "find" | "findIndex" | "findLast" | "findLastIndex"
                | "forEach" | "some" | "sort" | "toSorted",
            ) => return Err(JsxInsertion::Direct),
            _ => {}
        }
        if self.names_component(node) {
            return Err(value.end());
        }
        match self.runtime_function(call).as_deref() {
            Some("$memo" | "batch" | "createMemo" | "peek" | "untrack") => return Ok(node),
            Some(name) if renders(name) => {}
            None if let Some(parameter) = self.parameter(call, function) => {
                self.callers(parameter, value);
            }
            _ => self.unknown_caller = true,
        }
        Err(value.end())
    }

    /// Setup keeps the value in `binding`.
    fn keep(&mut self, binding: SymbolId, value: &Value) -> JsxInsertion {
        for reference in self.semantic.symbol_references(binding) {
            if reference.is_read() {
                self.push(Value {
                    node: reference.node_id(),
                    later: true,
                    ..value.clone()
                });
            }
        }
        JsxInsertion::Later
    }

    fn keep_in(&mut self, pattern: &BindingPattern<'a>, value: &Value) -> JsxInsertion {
        match pattern {
            BindingPattern::BindingIdentifier(id) if let Some(binding) = id.symbol_id.get() => {
                self.keep(binding, value)
            }
            _ => JsxInsertion::Later,
        }
    }

    fn declaration(
        &mut self,
        node: NodeId,
        var: &VariableDeclarator<'a>,
        value: &mut Value,
    ) -> Step {
        // Module initialization runs outside a component's hydration scope.
        if self.function_around(node).is_none() {
            return Err(JsxInsertion::Direct);
        }
        if let BindingPattern::BindingIdentifier(id) = &var.id
            && let Some(binding) = id.symbol_id.get()
            && immediately_returned(self.semantic, var, binding)
        {
            return self.result(node, value);
        }
        Err(self.keep_in(&var.id, value))
    }

    /// `call` receives the value.
    fn argument(&mut self, node: NodeId, call: &CallExpression<'a>, value: &mut Value) -> Step {
        let argument = self.semantic.nodes().get_node(value.node).kind();
        let spread = matches!(argument, AstKind::SpreadElement(_));
        let method = call.callee.get_member_expr().and_then(member_key);
        let parameter = self.parameter(call, argument.span());
        if parameter.is_none()
            && let Some((list, values)) = array_insertion(self.semantic, call)
            && values.iter().any(|value| value.span() == argument.span())
        {
            // `nodes.push = node => { node.focus() }`
            if self.is_replaced(list, method.as_deref()) {
                return Err(JsxInsertion::Element);
            }
            if !spread {
                value.slots.push(Slot::Item);
            }
            return Err(self.keep(list, value));
        }
        match method.as_deref().filter(|_| parameter.is_none()) {
            Some("push" | "unshift" | "splice") => return Err(JsxInsertion::Later),
            Some("concat") => {
                if !matches!(value.slots.last(), Some(Slot::Item)) {
                    value.slots.push(Slot::Item);
                }
                value.later |= !self.keeps_order(node);
                return Ok(node);
            }
            // `host.append(<p />)`
            Some(name) if is_element_method(name) => return Err(JsxInsertion::Element),
            _ => {}
        }
        if self
            .runtime_function(call)
            .is_some_and(|name| renders(&name))
        {
            return Err(value.end());
        }
        value.later = true;
        if let Some(parameter) = parameter {
            self.keep(parameter, value);
        }
        value.slots.clear();
        value.answer = true;
        Ok(node)
    }

    /// Whether setup writes the member `name` of `object`.
    fn is_replaced(&self, object: SymbolId, name: Option<&str>) -> bool {
        let nodes = self.semantic.nodes();
        self.semantic.symbol_references(object).any(|reference| {
            let member = nodes.parent_node(reference.node_id());
            matches!(member.kind(), AstKind::StaticMemberExpression(m) if Some(&*m.property.name) == name)
                && matches!(nodes.parent_kind(member.id()), AstKind::AssignmentExpression(write)
                    if write.left.span() == member.kind().span())
        })
    }

    /// The member at `node` reads the value, or takes it out of a list or an object.
    fn member(&mut self, node: NodeId, value: &mut Value) -> Step {
        let key = match self.semantic.nodes().get_node(node).kind() {
            AstKind::StaticMemberExpression(member) => Some(member.property.name.to_string()),
            AstKind::ComputedMemberExpression(member) => {
                super::static_member_name(&member.expression)
            }
            _ => None,
        };
        let Some(slot) = value.slots.last() else {
            let element =
                !value.answer || key.is_some_and(|key| is_element_use(self.semantic, node, &key));
            return Err(if element {
                JsxInsertion::Element
            } else {
                JsxInsertion::Direct
            });
        };
        let (site, parent) = self.outer(node);
        match (slot, key.as_deref()) {
            (Slot::Property(Some(name)), Some(key)) if name != key => {
                return Err(JsxInsertion::Direct);
            }
            (Slot::Item, Some(key)) => match parent.kind() {
                AstKind::CallExpression(call) if call.callee.span() == site => {
                    return self.list_method(parent.id(), call, key, value);
                }
                _ if key.parse::<usize>().is_err() => return Err(JsxInsertion::Direct),
                _ => {}
            },
            _ => {}
        }
        value.slots.pop();
        value.later = true;
        Ok(node)
    }

    /// A method of the list that contains the value.
    fn list_method(
        &mut self,
        node: NodeId,
        call: &CallExpression<'a>,
        name: &str,
        value: &mut Value,
    ) -> Step {
        // `badges.forEach(badge => badge.focus())`
        let position = usize::from(matches!(name, "reduce" | "reduceRight"));
        if let Some(callback) = call.arguments.first().and_then(Argument::as_expression)
            && let Some(item) = callable(self.semantic, callback)
                .and_then(|function| parameter_at(function, position))
        {
            let mut slots = value.slots.clone();
            slots.pop();
            self.keep(
                item,
                &Value {
                    slots,
                    ..value.clone()
                },
            );
        }
        match name {
            "concat" | "flat" => value.later |= !self.keeps_order(node),
            "copyWithin" | "fill" | "filter" | "reverse" | "slice" | "sort" | "splice"
            | "toReversed" | "toSorted" | "toSpliced" | "with" => value.later = true,
            "at" | "find" | "findLast" | "pop" | "shift" => {
                value.slots.pop();
                value.later = true;
            }
            "flatMap" | "map" | "reduce" | "reduceRight" => return Err(JsxInsertion::Later),
            _ => return Err(JsxInsertion::Direct),
        }
        Ok(node)
    }

    /// Whether the items of a list claim their nodes in document order. They do when all are JSX of
    /// the same expression or results of one function. Text, a component or a VNode between
    /// templates claims its nodes only when the list is inserted.
    fn keeps_order(&mut self, list: NodeId) -> bool {
        if let Some(ordered) = self.ordered.get(&list) {
            return *ordered;
        }
        let mut homes = Homes::default();
        let known = match self.semantic.nodes().get_node(list).kind() {
            AstKind::ArrayExpression(list) => self.collect_item_homes(list, None, &mut homes),
            AstKind::CallExpression(call) => self.collect_result_homes(call, None, &mut homes),
            _ => false,
        };
        let ordered = known && homes.jsx.len() < 2;
        self.ordered.insert(list, ordered);
        ordered
    }

    /// Collect the functions whose JSX `value` consists of, with `home` for its own JSX. The
    /// result is `false` if `value` can be something else.
    fn collect_homes(
        &self,
        value: &Expression<'a>,
        home: Option<NodeId>,
        homes: &mut Homes,
    ) -> bool {
        match value.get_inner_expression() {
            Expression::NullLiteral(_) | Expression::BooleanLiteral(_) => true,
            Expression::JSXElement(element) => {
                homes.jsx.insert(home);
                matches!(element.opening_element.name, JSXElementName::Identifier(_))
            }
            Expression::JSXFragment(_) => {
                homes.jsx.insert(home);
                true
            }
            Expression::Identifier(id) => match identifier_symbol(self.semantic.scoping(), id) {
                Some(symbol) => {
                    let declaration = self.semantic.symbol_declaration(symbol).kind();
                    matches!(declaration, AstKind::VariableDeclarator(var)
                    if immediately_returned(self.semantic, var, symbol)
                        && var.init.as_ref().is_some_and(|init| {
                            self.collect_homes(init, home, homes)
                        }))
                }
                None => id.name == "undefined",
            },
            Expression::ConditionalExpression(choice) => {
                self.collect_homes(&choice.consequent, home, homes)
                    && self.collect_homes(&choice.alternate, home, homes)
            }
            Expression::LogicalExpression(choice) => {
                (if choice.operator == LogicalOperator::And {
                    is_boolean(&choice.left)
                } else {
                    self.collect_homes(&choice.left, home, homes)
                }) && self.collect_homes(&choice.right, home, homes)
            }
            Expression::ArrayExpression(list) => self.collect_item_homes(list, home, homes),
            Expression::CallExpression(call) => self.collect_result_homes(call, home, homes),
            _ => false,
        }
    }

    fn collect_item_homes(
        &self,
        list: &ArrayExpression<'a>,
        home: Option<NodeId>,
        homes: &mut Homes,
    ) -> bool {
        list.elements.iter().all(|item| match item {
            ArrayExpressionElement::Elision(_) => true,
            ArrayExpressionElement::SpreadElement(spread) => {
                self.collect_homes(&spread.argument, home, homes)
            }
            item => item
                .as_expression()
                .is_some_and(|item| self.collect_homes(item, home, homes)),
        })
    }

    fn collect_result_homes(
        &self,
        call: &CallExpression<'a>,
        home: Option<NodeId>,
        homes: &mut Homes,
    ) -> bool {
        let member = call.callee.get_member_expr();
        let callback = match member.and_then(member_key).as_deref() {
            Some("map" | "flatMap") => call.arguments.first(),
            Some("from") => call.arguments.get(1),
            Some("concat") => {
                return member
                    .is_some_and(|member| self.collect_homes(member.object(), home, homes))
                    && call.arguments.iter().all(|argument| {
                        argument
                            .as_expression()
                            .is_some_and(|list| self.collect_homes(list, home, homes))
                    });
            }
            Some("flat") => {
                return member
                    .is_some_and(|member| self.collect_homes(member.object(), home, homes));
            }
            _ => None,
        };
        let function = match callback {
            Some(argument) => argument.as_expression(),
            None => Some(&call.callee),
        };
        let Some(function) = function else {
            return false;
        };
        let inline = callback.is_some() && function.get_inner_expression().is_function();
        let Some(function) = callable(self.semantic, function) else {
            return false;
        };
        let id = function.node_id();
        if !homes.functions.insert(id) {
            return true;
        }
        let home = if inline { home } else { Some(id) };
        let results = results_of(function);
        !results.is_empty()
            && results
                .into_iter()
                .all(|result| self.collect_homes(result, home, homes))
    }

    /// The parameter of a local function that receives an argument of `call`.
    fn parameter(&self, call: &CallExpression<'a>, argument: Span) -> Option<SymbolId> {
        let position = call
            .arguments
            .iter()
            .take_while(|other| !other.is_spread())
            .position(|other| other.span() == argument)?;
        parameter_at(callable(self.semantic, &call.callee)?, position)
    }

    /// The name of the function of `fict` that `call` runs.
    fn runtime_function(&self, call: &CallExpression<'a>) -> Option<String> {
        let callee = call.callee.get_inner_expression();
        let member = callee.as_member_expression();
        let root = member.map_or(callee, |member| member.object().get_inner_expression());
        let Expression::Identifier(id) = root else {
            return None;
        };
        let symbol = identifier_symbol(self.semantic.scoping(), id)?;
        let declaration = self.semantic.symbol_declaration(symbol);
        if !is_runtime_import(self.semantic, declaration.id()) {
            return None;
        }
        Some(match (declaration.kind(), member.and_then(member_key)) {
            (AstKind::ImportSpecifier(specifier), _) => specifier.imported.name().to_string(),
            (_, key) => key.unwrap_or_default(),
        })
    }

    /// `const Row = memo(() => <li />)` and `export default memo(() => <li />)`.
    fn names_component(&self, mut node: NodeId) -> bool {
        loop {
            let (_, parent) = self.outer(node);
            match parent.kind() {
                AstKind::CallExpression(_) => node = parent.id(),
                AstKind::VariableDeclarator(var) => {
                    return matches!(&var.id, BindingPattern::BindingIdentifier(id)
                        if is_component_name(Some(&id.name)));
                }
                AstKind::ObjectProperty(property) => return is_component_key(&property.key),
                AstKind::ExportDefaultDeclaration(_) => return true,
                _ => return false,
            }
        }
    }

    fn function_around(&self, node: NodeId) -> Option<NodeId> {
        self.semantic
            .nodes()
            .ancestors(node)
            .find(|node| {
                matches!(
                    node.kind(),
                    AstKind::Function(_) | AstKind::ArrowFunctionExpression(_)
                )
            })
            .map(|node| node.id())
    }

    fn is_arrow_result(&self, statement: NodeId) -> bool {
        let nodes = self.semantic.nodes();
        let body = nodes.parent_id(statement);
        matches!(nodes.parent_kind(body), AstKind::ArrowFunctionExpression(f) if f.expression)
    }

    /// The span of `node` with the parentheses and type assertions around it, and its parent.
    fn outer(&self, node: NodeId) -> (Span, &'s AstNode<'a>) {
        let nodes = self.semantic.nodes();
        let mut span = nodes.get_node(node).kind().span();
        let mut parent = nodes.parent_node(node);
        while matches!(
            parent.kind(),
            AstKind::ParenthesizedExpression(_)
                | AstKind::TSAsExpression(_)
                | AstKind::TSSatisfiesExpression(_)
                | AstKind::TSNonNullExpression(_)
                | AstKind::ChainExpression(_)
        ) {
            span = parent.kind().span();
            parent = nodes.parent_node(parent.id());
        }
        (span, parent)
    }
}

/// Whether the function of `fict` inserts what it gets at once.
fn renders(name: &str) -> bool {
    name == "hydrate" || name.starts_with("render")
}

fn parameter_at(function: AstKind<'_>, position: usize) -> Option<SymbolId> {
    let parameters = match function {
        AstKind::Function(f) => &f.params,
        AstKind::ArrowFunctionExpression(f) => &f.params,
        _ => return None,
    };
    match &parameters.items.get(position)?.pattern {
        BindingPattern::BindingIdentifier(id) => id.symbol_id.get(),
        _ => None,
    }
}

/// Whether the left side of `&&` never renders, unlike the `0` of `items.length && <List />`.
fn is_boolean(value: &Expression<'_>) -> bool {
    match value.get_inner_expression() {
        Expression::BooleanLiteral(_) => true,
        Expression::UnaryExpression(unary) => unary.operator == UnaryOperator::LogicalNot,
        Expression::BinaryExpression(binary) => matches!(
            binary.operator,
            BinaryOperator::Equality
                | BinaryOperator::Inequality
                | BinaryOperator::StrictEquality
                | BinaryOperator::StrictInequality
                | BinaryOperator::LessThan
                | BinaryOperator::LessEqualThan
                | BinaryOperator::GreaterThan
                | BinaryOperator::GreaterEqualThan
                | BinaryOperator::In
                | BinaryOperator::Instanceof
        ),
        Expression::LogicalExpression(choice) => {
            is_boolean(&choice.left) && is_boolean(&choice.right)
        }
        _ => false,
    }
}

fn is_component_key(key: &PropertyKey<'_>) -> bool {
    key.static_name()
        .is_some_and(|key| is_component_name(Some(&key)) || key.ends_with("omponent"))
}

fn is_exported(semantic: &Semantic<'_>, function: NodeId) -> bool {
    let nodes = semantic.nodes();
    let mut parents = nodes.ancestors(function);
    parents
        .find(|parent| {
            !matches!(
                parent.kind(),
                AstKind::VariableDeclarator(_) | AstKind::VariableDeclaration(_)
            )
        })
        .is_some_and(|parent| {
            matches!(
                parent.kind(),
                AstKind::ExportNamedDeclaration(_) | AstKind::ExportDefaultDeclaration(_)
            )
        })
}

fn array_insertion<'r, 'a>(
    semantic: &Semantic<'a>,
    call: &'r CallExpression<'a>,
) -> Option<(SymbolId, &'r [Argument<'a>])> {
    let member = call.callee.get_member_expr()?;
    let start = match member_key(member)?.as_str() {
        "push" | "unshift" => 0,
        "splice" => 2,
        _ => return None,
    };
    let Expression::Identifier(id) = member.object().get_inner_expression() else {
        return None;
    };
    Some((array_root(semantic, id)?, call.arguments.get(start..)?))
}

fn array_root(
    semantic: &Semantic<'_>,
    id: &oxc::ast::ast::IdentifierReference<'_>,
) -> Option<SymbolId> {
    let mut binding = super::identifier_symbol(semantic.scoping(), id)?;
    let mut seen = BTreeSet::new();
    while seen.insert(binding) && !semantic.scoping().symbol_is_mutated(binding) {
        let AstKind::VariableDeclarator(decl) = semantic.symbol_declaration(binding).kind() else {
            break;
        };
        if !matches!(&decl.id, BindingPattern::BindingIdentifier(id) if id.symbol_id.get() == Some(binding))
        {
            break;
        }
        match decl.init.as_ref()?.get_inner_expression() {
            Expression::ArrayExpression(_) => return Some(binding),
            Expression::Identifier(id) => {
                binding = super::identifier_symbol(semantic.scoping(), id)?
            }
            _ => break,
        }
    }
    None
}

/// Only the caller can see how the result of a module-level factory is consumed.
/// Keep calls eager and preserve their receiver and argument evaluation order.
/// The value is `true` for a call whose result is read as a DOM element.
pub(crate) fn prepared_calls(semantic: &Semantic<'_>) -> BTreeMap<(u32, u32), bool> {
    let mut sites = BTreeMap::new();
    let mut record = |expr: &Expression<'_>| {
        if let Expression::CallExpression(call) = expr.get_inner_expression()
            && module_callable(semantic, &call.callee)
        {
            sites.insert((call.span.start, call.span.end), false);
        }
    };
    for node in semantic.nodes().iter() {
        match node.kind() {
            AstKind::VariableDeclarator(decl)
                if let Some(init) = &decl.init
                    && matches!(init.get_inner_expression(), Expression::CallExpression(_))
                    && let BindingPattern::BindingIdentifier(id) = &decl.id
                    && id.symbol_id.get().is_some_and(|id| {
                        semantic.scoping().symbol_scope_id(id) != semantic.scoping().root_scope_id()
                            && only_used_as_child(semantic, id, false)
                    }) =>
            {
                record(init)
            }
            AstKind::CallExpression(call)
                if let Some((binding, args)) = array_insertion(semantic, call)
                    && args.iter().any(|arg| {
                        arg.as_expression().is_some_and(|expr| {
                            matches!(expr.get_inner_expression(), Expression::CallExpression(_))
                        })
                    })
                    && only_used_as_child(semantic, binding, true) =>
            {
                for arg in args.iter().filter_map(Argument::as_expression) {
                    record(arg);
                }
            }
            _ => {}
        }
    }
    for node in semantic.nodes().iter() {
        if let AstKind::CallExpression(call) = node.kind() {
            if read_as_element(semantic, node.id(), call) {
                sites.insert((call.span.start, call.span.end), true);
            }
            if let Some(span) = child_array(semantic, node.id()) {
                sites.insert((span.start, span.end), false);
            }
            if spreads_into_component(semantic, node.id()) {
                sites.insert((call.span.start, call.span.end), false);
            }
        }
    }
    sites
}

/// JSX of an unknown function stays a VNode for a later insertion, unless its caller uses the
/// result like `const badge = makeBadge(); badge.classList.add('new')`.
fn read_as_element(semantic: &Semantic<'_>, site: NodeId, call: &CallExpression<'_>) -> bool {
    let nodes = semantic.nodes();
    // Neither the runtime nor the DOM returns JSX.
    let mut function = call.callee.get_inner_expression();
    if let Some(member) = function.as_member_expression() {
        if member_key(member).is_some_and(|key| is_element_method(&key)) {
            return false;
        }
        function = member.object().get_inner_expression();
    }
    while let Some(member) = function.as_member_expression() {
        function = member.object().get_inner_expression();
    }
    match function {
        Expression::Identifier(id) => {
            let Some(root) = super::identifier_symbol(semantic.scoping(), id) else {
                return false;
            };
            if is_runtime_import(semantic, semantic.symbol_declaration(root).id()) {
                return false;
            }
        }
        Expression::CallExpression(_) => {}
        _ => return false,
    }
    let mut span = call.span;
    let mut slots = Vec::new();
    for parent in nodes.ancestors(site) {
        match parent.kind() {
            AstKind::ParenthesizedExpression(_)
            | AstKind::TSAsExpression(_)
            | AstKind::TSSatisfiesExpression(_)
            | AstKind::TSNonNullExpression(_)
            | AstKind::LogicalExpression(_)
            | AstKind::ObjectExpression(_) => {}
            AstKind::ConditionalExpression(branch) if branch.test.span() != span => {}
            AstKind::ArrayExpression(_) => slots.push(Slot::Item),
            AstKind::ObjectProperty(prop) if prop.value.span() == span => slots.push(
                Slot::Property(prop.key.static_name().map(|name| name.into_owned())),
            ),
            AstKind::VariableDeclarator(var) => {
                return var.id.get_binding_identifiers().iter().any(|id| {
                    id.symbol_id
                        .get()
                        .is_some_and(|binding| observes_dom(semantic, binding, &slots))
                });
            }
            AstKind::AssignmentExpression(assignment) if assignment.right.span() == span => {
                return assigned_binding(semantic, assignment, &mut slots)
                    .is_some_and(|binding| observes_dom(semantic, binding, &slots));
            }
            AstKind::CallExpression(call) => {
                return slots.is_empty()
                    && call
                        .callee
                        .as_member_expression()
                        .and_then(member_key)
                        .is_some_and(|key| is_element_method(&key));
            }
            AstKind::StaticMemberExpression(member) => {
                return slots.is_empty()
                    && is_element_use(semantic, parent.id(), &member.property.name);
            }
            _ => return false,
        }
        span = parent.kind().span();
    }
    false
}

/// The local that an assignment writes, or whose member it writes.
fn assigned_binding(
    semantic: &Semantic<'_>,
    assignment: &AssignmentExpression<'_>,
    slots: &mut Vec<Slot>,
) -> Option<SymbolId> {
    let mut target = super::assignment_target_member(&assignment.left);
    while let Some(member) = target {
        slots.push(Slot::Property(member_key(member)));
        target = member
            .object()
            .get_inner_expression()
            .as_member_expression();
    }
    super::assignment_target_symbol(semantic.scoping(), &assignment.left).map(|(symbol, _)| symbol)
}

/// Members that elements have and plain data hardly uses in the same way.
fn is_element_use(semantic: &Semantic<'_>, member: NodeId, name: &str) -> bool {
    let nodes = semantic.nodes();
    let span = nodes.get_node(member).kind().span();
    match nodes.parent_kind(member) {
        AstKind::CallExpression(call) if call.callee.span() == span => is_element_method(name),
        AstKind::AssignmentExpression(write) if write.left.span() == span => {
            name.starts_with("on")
                || matches!(
                    name,
                    "className"
                        | "hidden"
                        | "id"
                        | "innerHTML"
                        | "innerText"
                        | "tabIndex"
                        | "textContent"
                        | "title"
                )
        }
        parent if parent.as_member_expression_kind().is_some() => {
            matches!(name, "attributes" | "classList" | "dataset" | "style")
        }
        _ => matches!(
            name,
            "childNodes"
                | "classList"
                | "firstChild"
                | "firstElementChild"
                | "innerHTML"
                | "innerText"
                | "nodeName"
                | "nodeType"
                | "outerHTML"
                | "ownerDocument"
                | "parentElement"
                | "parentNode"
                | "tagName"
                | "textContent"
        ),
    }
}

fn is_element_method(name: &str) -> bool {
    matches!(
        name,
        "addEventListener"
            | "after"
            | "animate"
            | "append"
            | "appendChild"
            | "before"
            | "blur"
            | "click"
            | "cloneNode"
            | "closest"
            | "dispatchEvent"
            | "focus"
            | "getAttribute"
            | "getBoundingClientRect"
            | "getContext"
            | "hasAttribute"
            | "insertAdjacentElement"
            | "insertAdjacentHTML"
            | "insertBefore"
            | "matches"
            | "prepend"
            | "querySelector"
            | "querySelectorAll"
            | "removeAttribute"
            | "removeChild"
            | "removeEventListener"
            | "replaceChildren"
            | "replaceWith"
            | "scrollIntoView"
            | "setAttribute"
            | "toggleAttribute"
    )
}

/// The outermost array literal around a call that a JSX child contains or a function returns. The
/// call can be a render prop, and it runs before the items in front of it are inserted.
fn child_array(semantic: &Semantic<'_>, call: NodeId) -> Option<Span> {
    let nodes = semantic.nodes();
    let mut array: Option<&ArrayExpression<'_>> = None;
    for node in nodes.ancestors(call) {
        match node.kind() {
            AstKind::ArrayExpression(list) => array = Some(list),
            AstKind::JSXExpressionContainer(_) => {
                return array.map(|list| list.span).filter(|_| {
                    matches!(
                        nodes.parent_kind(node.id()),
                        AstKind::JSXElement(_) | AstKind::JSXFragment(_)
                    )
                });
            }
            AstKind::ReturnStatement(_) | AstKind::ArrowFunctionExpression(_)
                if let Some(list) = array
                    && list.elements.iter().any(|item| {
                        item.as_expression()
                            .is_some_and(|item| item.get_inner_expression().is_jsx())
                    }) =>
            {
                return Some(list.span);
            }
            _ => {}
        }
    }
    None
}

/// Whether a spread hands the result of a call to a component, as in
/// `<Row {...{ icon: renderIcon(row) }} />`.
fn spreads_into_component(semantic: &Semantic<'_>, call: NodeId) -> bool {
    let nodes = semantic.nodes();
    for node in nodes.ancestors(call) {
        match node.kind() {
            AstKind::ObjectProperty(_)
            | AstKind::ObjectExpression(_)
            | AstKind::ArrayExpression(_)
            | AstKind::ConditionalExpression(_)
            | AstKind::LogicalExpression(_)
            | AstKind::ParenthesizedExpression(_)
            | AstKind::TSAsExpression(_)
            | AstKind::TSSatisfiesExpression(_)
            | AstKind::TSNonNullExpression(_) => {}
            AstKind::JSXSpreadAttribute(_) => {
                return matches!(nodes.parent_kind(node.id()), AstKind::JSXOpeningElement(element)
                    if !matches!(element.name, JSXElementName::Identifier(_)));
            }
            _ => return false,
        }
    }
    false
}

fn module_callable(semantic: &Semantic<'_>, callee: &Expression<'_>) -> bool {
    let scoping = semantic.scoping();
    let mut seen = BTreeSet::new();
    let mut source = super::static_alias_source_path(scoping, callee);
    while let Some(path) = source
        && let super::StaticAliasRoot::Binding(binding) = path.root
        && seen.insert(binding)
    {
        if scoping.symbol_scope_id(binding) == scoping.root_scope_id() {
            let declaration = semantic.symbol_declaration(binding);
            if matches!(callee.get_inner_expression(), Expression::Identifier(id)
                if super::identifier_symbol(scoping, id) == Some(binding))
                && !scoping.symbol_is_mutated(binding)
                && let AstKind::Function(function) = declaration.kind()
                && let Some(body) = &function.body
                && matches!(body.statements.as_slice(), [Statement::ReturnStatement(ret)]
                    if ret.argument.as_ref().is_none_or(|value| value.get_inner_expression().is_literal()))
            {
                return false;
            }
            return !is_runtime_import(semantic, declaration.id());
        }
        let AstKind::VariableDeclarator(decl) = semantic.symbol_declaration(binding).kind() else {
            break;
        };
        if scoping.symbol_is_mutated(binding) {
            break;
        }
        source = decl
            .init
            .as_ref()
            .and_then(|init| super::static_alias_source_path(scoping, init));
    }
    false
}

fn is_runtime_import(semantic: &Semantic<'_>, declaration: NodeId) -> bool {
    semantic.nodes().ancestors(declaration).any(|node| {
        matches!(node.kind(), AstKind::ImportDeclaration(d) if d.source.value == "fict" || d.source.value.starts_with("fict/") || d.source.value.starts_with("@fictjs/runtime"))
    })
}

fn only_used_as_child(semantic: &Semantic<'_>, binding: SymbolId, array: bool) -> bool {
    let nodes = semantic.nodes();
    let mut pending = vec![binding];
    let mut seen = BTreeSet::new();
    let mut inserted = false;
    while let Some(binding) = pending.pop() {
        if !seen.insert(binding) {
            continue;
        }
        if semantic.scoping().symbol_is_mutated(binding) {
            return false;
        }
        for reference in semantic.symbol_references(binding) {
            let site = reference.node_id();
            let mut span = nodes.get_node(site).kind().span();
            let mut parents = nodes.ancestors(site);
            while let Some(parent) = parents.next() {
                match parent.kind() {
                    AstKind::ParenthesizedExpression(_)
                    | AstKind::TSAsExpression(_)
                    | AstKind::TSNonNullExpression(_)
                    | AstKind::TSSatisfiesExpression(_) => span = parent.kind().span(),
                    AstKind::ConditionalExpression(branch) if branch.test.span() != span => {
                        span = branch.span
                    }
                    AstKind::LogicalExpression(branch) => span = branch.span,
                    kind if array
                        && let Some(member) = kind.as_member_expression_kind()
                        && member.object().span() == span =>
                    {
                        let key = member.static_property_name();
                        match key.as_deref() {
                            Some("length") => break,
                            Some("push" | "unshift" | "splice") if parents.next().is_some_and(|node|
                                matches!(node.kind(), AstKind::CallExpression(call) if call.callee.span() == parent.kind().span()))
                                && (key.as_deref() != Some("splice") || parents.next().is_some_and(|node| matches!(node.kind(), AstKind::ExpressionStatement(_)))) => break,
                            _ => return false,
                        }
                    }
                    AstKind::VariableDeclarator(decl)
                        if decl.init.as_ref().is_some_and(|init| init.span() == span)
                            && let BindingPattern::BindingIdentifier(id) = &decl.id
                            && let Some(alias) = id.symbol_id.get() =>
                    {
                        pending.push(alias);
                        break;
                    }
                    AstKind::JSXExpressionContainer(_)
                        if matches!(
                            nodes.parent_kind(parent.id()),
                            AstKind::JSXElement(_) | AstKind::JSXFragment(_)
                        ) =>
                    {
                        inserted = true;
                        break;
                    }
                    _ => return false,
                }
            }
        }
    }
    inserted
}

#[derive(Clone)]
enum Slot {
    Item,
    Property(Option<String>),
}

fn member_key(member: &MemberExpression<'_>) -> Option<String> {
    match member {
        MemberExpression::ComputedMemberExpression(member) => {
            super::static_member_name(&member.expression)
        }
        _ => member.static_property_name().map(str::to_owned),
    }
}

// The result of a call can be plain data: only what one does with elements counts, and a statement
// such as `highlight(badge)` when the value is inserted, too. Container reads such as
// fields.length and slots.field may run before insertion.
fn observes_dom(semantic: &Semantic<'_>, binding: SymbolId, slots: &[Slot]) -> bool {
    let nodes = semantic.nodes();
    let mut pending = vec![(binding, slots.len())];
    let mut seen = BTreeSet::new();
    let mut handed_over = false;
    let mut inserted = false;
    while let Some((symbol, depth)) = pending.pop() {
        if !seen.insert((symbol, depth)) {
            continue;
        }
        for reference in semantic.symbol_references(symbol).filter(|r| r.is_read()) {
            let mut remaining = depth;
            let mut span = nodes.get_node(reference.node_id()).kind().span();
            for parent in nodes.ancestors(reference.node_id()) {
                let key = match parent.kind() {
                    AstKind::StaticMemberExpression(member) if member.object.span() == span => {
                        Some(member.property.name.to_string())
                    }
                    AstKind::ComputedMemberExpression(member) if member.object.span() == span => {
                        super::static_member_name(&member.expression)
                    }
                    AstKind::VariableDeclarator(var)
                        if var.init.as_ref().is_some_and(|init| init.span() == span) =>
                    {
                        if let BindingPattern::BindingIdentifier(alias) = &var.id
                            && let Some(alias) = alias.symbol_id.get()
                        {
                            pending.push((alias, remaining));
                        }
                        break;
                    }
                    AstKind::ParenthesizedExpression(_)
                    | AstKind::TSAsExpression(_)
                    | AstKind::TSSatisfiesExpression(_)
                    | AstKind::TSNonNullExpression(_) => {
                        span = parent.kind().span();
                        continue;
                    }
                    AstKind::CallExpression(call)
                        if !slots.is_empty() && call.callee.span() == span =>
                    {
                        span = call.span;
                        continue;
                    }
                    kind => {
                        let next = nodes.parent_kind(parent.id());
                        match kind {
                            AstKind::CallExpression(_) if remaining == 0 => {
                                handed_over |= matches!(next, AstKind::ExpressionStatement(_));
                            }
                            AstKind::JSXExpressionContainer(_) => {
                                inserted |= matches!(
                                    next,
                                    AstKind::JSXElement(_) | AstKind::JSXFragment(_)
                                );
                            }
                            AstKind::ReturnStatement(_) => inserted = true,
                            _ => {}
                        }
                        break;
                    }
                };
                if remaining == 0 {
                    if key.is_some_and(|key| is_element_use(semantic, parent.id(), &key)) {
                        return true;
                    }
                    break;
                }
                let matches = match (&slots[remaining - 1], key.as_deref()) {
                    (Slot::Item, Some(key)) => key == "at" || key.parse::<usize>().is_ok(),
                    (Slot::Property(Some(expected)), Some(key)) => expected == key,
                    _ => true,
                };
                if !matches {
                    break;
                }
                remaining -= 1;
                span = parent.kind().span();
            }
        }
    }
    handed_over && inserted
}

fn immediately_returned(
    semantic: &Semantic<'_>,
    var: &VariableDeclarator<'_>,
    binding: SymbolId,
) -> bool {
    let nodes = semantic.nodes();
    let declaration = nodes.parent_node(var.node_id.get());
    let statements = match nodes.parent_kind(declaration.id()) {
        AstKind::FunctionBody(body) => &body.statements,
        AstKind::BlockStatement(block) => &block.body,
        _ => return false,
    };
    let position = statements.partition_point(|statement| statement.span().start <= var.span.start);
    matches!(statements.get(position), Some(Statement::ReturnStatement(ret))
        if matches!(ret.argument.as_ref().map(Expression::get_inner_expression), Some(Expression::Identifier(id))
            if super::identifier_symbol(semantic.scoping(), id) == Some(binding)))
}
