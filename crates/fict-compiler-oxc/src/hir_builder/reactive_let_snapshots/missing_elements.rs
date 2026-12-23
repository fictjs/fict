//! Effects that read no state while an element is missing.
//!
//! `$effect(() => { if (!canvas.current) return; draw(canvas.current, rows) })` subscribes to
//! `rows` only when it finds the element. With `{open && <canvas ref={canvas} />}` it may find none.
//! Such a run reads no state, so nothing runs the effect again when the element appears.
use super::*;
use invocation::owner;
use late_reads::{LatePlace, LateRead};
use literal_members::{callable, outer};
use oxc::ast::ast::{ChainElement, ChainExpression, JSXElementName, Statement};

/// What an expression gives while the element is missing.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Known {
    /// `null` or `undefined`
    Nothing,
    False,
    True,
    Any,
}

/// Follows the code that an effect can run while the element of a ref is missing.
struct Absence<'l, 's, 'a> {
    setup: &'l LetSnapshots<'s, 'a>,
    /// Where the file may read state, in order.
    places: &'l [u32],
    reference: SymbolId,
    locals: BTreeMap<SymbolId, Known>,
    running: Vec<NodeId>,
    /// Where the effect first looks for the element.
    check: Option<Span>,
    /// Whether the code may read state.
    reads: bool,
}

impl<'a> LetSnapshots<'_, 'a> {
    pub(super) fn missing_elements(&self) -> Vec<LateRead> {
        let nodes = self.semantic.nodes();
        let mut attached = BTreeMap::<SymbolId, Vec<NodeId>>::new();
        for node in nodes.iter() {
            if let AstKind::IdentifierReference(id) = node.kind()
                && let Some(element) = self.attached_element(node.id())
                && let Some(symbol) = identifier_symbol(self.semantic.scoping(), id)
            {
                attached.entry(symbol).or_default().push(element);
            }
        }
        // A ref is no state, also when an effect writes state into its element.
        let refs: BTreeSet<_> = attached.keys().copied().collect();
        // Two elements can take turns, and other code can set the ref.
        attached.retain(|&symbol, elements| {
            let mut references = self.semantic.symbol_references(symbol);
            elements.len() == 1 && references.all(|r| self.only_looks(r.node_id()))
        });
        if attached.is_empty() {
            return Vec::new();
        }
        let places = self.read_places(&refs);
        let mut found = Vec::new();
        for node in nodes.iter() {
            let AstKind::CallExpression(call) = node.kind() else {
                continue;
            };
            let effect = source_span(call.span);
            let Some(home) = owner(self.semantic, node.id()).filter(|&home| {
                self.effect_calls.contains(&effect)
                    && self.owners.contains_key(&self.function_key(home))
            }) else {
                continue;
            };
            let callback = call.arguments.first().and_then(Argument::as_expression);
            let Some((callback, function)) =
                callback.and_then(|callback| Some((callback, callable(self.semantic, callback)?)))
            else {
                continue;
            };
            // Setup runs `createEffect` before it creates the elements.
            let mounted = self.macros.contains(&effect);
            for (&reference, elements) in &attached {
                if !self.declared_by(reference, home)
                    || mounted && !self.rendered_by_state(elements[0], home)
                {
                    continue;
                }
                let mut absence = Absence {
                    setup: self,
                    places: &places,
                    reference,
                    locals: BTreeMap::new(),
                    running: Vec::new(),
                    check: None,
                    reads: false,
                };
                absence.run(function);
                let Some(span) = absence.check.filter(|_| !absence.reads) else {
                    continue;
                };
                let mut state = self.state_read_by(callback, true);
                state.retain(|(symbol, _)| !refs.contains(symbol));
                if !state.is_empty() {
                    found.push(LateRead {
                        span,
                        names: self.state_names(state),
                        place: if mounted {
                            LatePlace::Element(reference)
                        } else {
                            LatePlace::Unmounted(reference)
                        },
                    });
                    break;
                }
            }
        }
        found
    }

    /// Where the file reads state, or a result of a hook, whose functions may read state.
    fn read_places(&self, refs: &BTreeSet<SymbolId>) -> Vec<u32> {
        let nodes = self.semantic.nodes();
        let mentions = |symbol| {
            self.semantic
                .symbol_references(symbol)
                .map(|reference| nodes.get_node(reference.node_id()).kind().span().start)
        };
        let looks: BTreeSet<_> = refs.iter().flat_map(|&symbol| mentions(symbol)).collect();
        let results = nodes.iter().filter_map(|node| match node.kind() {
            AstKind::VariableDeclarator(declarator)
                if matches!(
                    declarator.init.as_ref().map(Expression::get_inner_expression),
                    Some(Expression::CallExpression(call))
                        if self.containers.contains(&source_span(call.span))
                ) =>
            {
                Some(declarator.id.get_binding_identifiers())
            }
            _ => None,
        });
        let mut places: Vec<_> = results
            .flatten()
            .flat_map(|id| mentions(id.symbol_id()))
            .chain(self.read_positions())
            .filter(|place| !looks.contains(place))
            .collect();
        places.sort_unstable();
        places
    }

    /// The element of this file that the reference at `node` is attached to: `<input ref={field} />`.
    fn attached_element(&self, node: NodeId) -> Option<NodeId> {
        let nodes = self.semantic.nodes();
        let (_, container) = outer(self.semantic, node);
        let AstKind::JSXExpressionContainer(_) = container else {
            return None;
        };
        let attribute = nodes.parent_node(container.node_id());
        let AstKind::JSXAttribute(a) = attribute.kind() else {
            return None;
        };
        let AstKind::JSXOpeningElement(opening) = nodes.parent_kind(attribute.id()) else {
            return None;
        };
        (matches!(&a.name, JSXAttributeName::Identifier(name) if name.name == "ref")
            && matches!(opening.name, JSXElementName::Identifier(_)))
        .then(|| nodes.parent_id(opening.node_id()))
    }

    /// Whether the code at `node` attaches the ref or reads its element.
    fn only_looks(&self, node: NodeId) -> bool {
        match outer(self.semantic, node) {
            (value, AstKind::StaticMemberExpression(member)) => {
                member.object.node_id() == value
                    && member.property.name == "current"
                    && literal_members::assignment(self.semantic, member.node_id()).is_none()
            }
            _ => self.attached_element(node).is_some(),
        }
    }

    /// Whether state decides if `home` renders `element`.
    fn rendered_by_state(&self, element: NodeId, home: NodeId) -> bool {
        let nodes = self.semantic.nodes();
        let mut child = nodes.get_node(element).kind().span();
        for ancestor in nodes.ancestors(element) {
            if ancestor.id() == home {
                break;
            }
            let kind = ancestor.kind();
            let condition = match kind {
                AstKind::ConditionalExpression(choice) => Some(&choice.test),
                AstKind::LogicalExpression(logical) => Some(&logical.left),
                AstKind::IfStatement(branch) => Some(&branch.test),
                _ => None,
            };
            let statements = match kind {
                AstKind::FunctionBody(body) => body.statements.as_slice(),
                AstKind::BlockStatement(block) => block.body.as_slice(),
                _ => &[],
            };
            // `if (loading) return <Spinner />` before the element
            let exits = statements
                .iter()
                .take_while(|statement| statement.span().end <= child.start)
                .filter_map(|statement| match statement {
                    Statement::IfStatement(branch) if leaves(statement) => Some(&branch.test),
                    _ => None,
                });
            if condition
                .into_iter()
                .filter(|test| !test.span().contains_inclusive(child))
                .chain(exits)
                .any(|test| {
                    implicit_reads::lexical_reads(
                        self.semantic,
                        self.aliases,
                        &self.roots,
                        test,
                        true,
                    )
                    .into_iter()
                    .any(|symbol| self.can_change(symbol))
                })
            {
                return true;
            }
            child = kind.span();
        }
        false
    }
}

/// Whether one of the branches of `statement` returns.
fn leaves(statement: &Statement<'_>) -> bool {
    match statement {
        Statement::ReturnStatement(_) => true,
        Statement::BlockStatement(block) => block.body.iter().any(leaves),
        Statement::IfStatement(branch) => {
            leaves(&branch.consequent) || branch.alternate.as_ref().is_some_and(leaves)
        }
        _ => false,
    }
}

impl<'a> Absence<'_, '_, 'a> {
    fn run(&mut self, function: AstKind<'a>) -> Known {
        if self.running.contains(&function.node_id()) {
            return Known::Any;
        }
        self.running.push(function.node_id());
        let result = match function {
            AstKind::ArrowFunctionExpression(function) => match function.get_expression() {
                Some(value) => self.value(value),
                None => self.body(&function.body.statements),
            },
            AstKind::Function(function) => match &function.body {
                Some(body) => self.body(&body.statements),
                None => Known::Any,
            },
            _ => Known::Any,
        };
        self.running.pop();
        result
    }

    fn body(&mut self, statements: &'a [Statement<'a>]) -> Known {
        self.statements(statements);
        Known::Any
    }

    /// Whether the code after `statements` can run.
    fn statements(&mut self, statements: &'a [Statement<'a>]) -> bool {
        statements.iter().all(|statement| self.statement(statement))
    }

    fn statement(&mut self, statement: &'a Statement<'a>) -> bool {
        match statement {
            Statement::ExpressionStatement(statement) => {
                self.value(&statement.expression);
            }
            Statement::VariableDeclaration(declaration) => {
                for declarator in &declaration.declarations {
                    let BindingPattern::BindingIdentifier(id) = &declarator.id else {
                        self.scan(declarator.span);
                        continue;
                    };
                    if let Some(init) = &declarator.init {
                        let known = self.value(init);
                        self.name(id.symbol_id(), known);
                    }
                }
            }
            Statement::BlockStatement(block) => return self.statements(&block.body),
            Statement::IfStatement(branch) => {
                let known = self.value(&branch.test);
                let taken =
                    matches!(known, Known::True | Known::Any) && self.statement(&branch.consequent);
                let skipped = known != Known::True
                    && branch
                        .alternate
                        .as_ref()
                        .is_none_or(|alternate| self.statement(alternate));
                return taken || skipped;
            }
            Statement::ReturnStatement(statement) => {
                if let Some(value) = &statement.argument {
                    self.value(value);
                }
                return false;
            }
            Statement::FunctionDeclaration(_) | Statement::EmptyStatement(_) => {}
            _ => self.reads = true,
        }
        true
    }

    fn value(&mut self, expression: &'a Expression<'a>) -> Known {
        match expression.get_inner_expression() {
            Expression::NullLiteral(_) => Known::Nothing,
            Expression::ArrowFunctionExpression(_) | Expression::FunctionExpression(_) => {
                Known::True
            }
            Expression::Identifier(id) => {
                let symbol = identifier_symbol(self.setup.semantic.scoping(), id);
                let known = symbol.and_then(|symbol| self.locals.get(&symbol).copied());
                known.unwrap_or_else(|| self.scan(id.span))
            }
            Expression::StaticMemberExpression(member)
                if member.property.name == "current"
                    && matches!(member.object.get_inner_expression(), Expression::Identifier(id)
                        if identifier_symbol(self.setup.semantic.scoping(), id)
                            == Some(self.reference)) =>
            {
                self.check.get_or_insert(member.span);
                Known::Nothing
            }
            Expression::ChainExpression(chain) if self.stops(chain) => Known::Nothing,
            Expression::UnaryExpression(unary)
                if unary.operator == OxcUnaryOperator::LogicalNot =>
            {
                match self.value(&unary.argument) {
                    Known::Nothing | Known::False => Known::True,
                    Known::True => Known::False,
                    Known::Any => Known::Any,
                }
            }
            Expression::LogicalExpression(logical) => {
                let left = self.value(&logical.left);
                // Whether the left side decides that the right side runs.
                let right_runs = match (logical.operator, left) {
                    (_, Known::Any) => None,
                    (OxcLogicalOperator::And, _) => Some(left == Known::True),
                    (OxcLogicalOperator::Or, _) => Some(left != Known::True),
                    (OxcLogicalOperator::Coalesce, _) => Some(left == Known::Nothing),
                };
                if right_runs == Some(false) {
                    return left;
                }
                let right = self.value(&logical.right);
                match (logical.operator, right) {
                    _ if right_runs == Some(true) => right,
                    (OxcLogicalOperator::And, Known::Nothing | Known::False) => Known::False,
                    (OxcLogicalOperator::Or, Known::True) => Known::True,
                    _ => Known::Any,
                }
            }
            Expression::ConditionalExpression(choice) => match self.value(&choice.test) {
                Known::True => self.value(&choice.consequent),
                Known::Nothing | Known::False => self.value(&choice.alternate),
                Known::Any => {
                    self.value(&choice.consequent);
                    self.value(&choice.alternate);
                    Known::Any
                }
            },
            Expression::BinaryExpression(binary) if binary.operator.is_equality() => {
                let sides = [self.value(&binary.left), self.value(&binary.right)];
                if sides != [Known::Nothing; 2] {
                    return Known::Any;
                }
                match binary.operator {
                    OxcBinaryOperator::Equality | OxcBinaryOperator::StrictEquality => Known::True,
                    _ => Known::False,
                }
            }
            Expression::CallExpression(call) => {
                let function = callable(self.setup.semantic, &call.callee);
                let parameters = match function {
                    Some(AstKind::ArrowFunctionExpression(function)) => &function.params,
                    Some(AstKind::Function(function)) => &function.params,
                    _ => return self.scan(call.span),
                };
                self.scan(parameters.span);
                for (index, argument) in call.arguments.iter().enumerate() {
                    let known = match argument.as_expression() {
                        Some(value) => self.value(value),
                        None => self.scan(argument.span()),
                    };
                    if let Some(parameter) = parameters.items.get(index)
                        && let BindingPattern::BindingIdentifier(id) = &parameter.pattern
                    {
                        self.name(id.symbol_id(), known);
                    }
                }
                function.map_or(Known::Any, |function| self.run(function))
            }
            other => self.scan(other.span()),
        }
    }

    /// Whether `?.` skips the rest of the chain because its first value is missing.
    fn stops(&mut self, chain: &'a ChainExpression<'a>) -> bool {
        let (mut object, mut optional) = match &chain.expression {
            ChainElement::CallExpression(call) => (&call.callee, call.optional),
            ChainElement::TSNonNullExpression(value) => (&value.expression, false),
            ChainElement::StaticMemberExpression(member) => (&member.object, member.optional),
            ChainElement::ComputedMemberExpression(member) => (&member.object, member.optional),
            ChainElement::PrivateFieldExpression(member) => (&member.object, member.optional),
        };
        while !optional {
            (object, optional) = match object.get_inner_expression() {
                Expression::CallExpression(call) => (&call.callee, call.optional),
                Expression::StaticMemberExpression(member) => (&member.object, member.optional),
                Expression::ComputedMemberExpression(member) => (&member.object, member.optional),
                _ => return false,
            };
        }
        self.value(object) == Known::Nothing
    }

    /// Keep what a local holds, unless other code can assign it.
    fn name(&mut self, symbol: SymbolId, known: Known) {
        if !self.setup.semantic.scoping().symbol_is_mutated(symbol) {
            self.locals.insert(symbol, known);
        }
    }

    /// Code whose result does not matter.
    fn scan(&mut self, code: Span) -> Known {
        let next = self.places.partition_point(|&place| place < code.start);
        self.reads |= self.places.get(next).is_some_and(|&place| place < code.end);
        Known::Any
    }
}
