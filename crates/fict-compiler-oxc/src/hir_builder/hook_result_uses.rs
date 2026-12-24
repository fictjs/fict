//! Whole hook results that reach code which cannot read their accessors.
//!
//! `return { count }` in a hook hands out the accessor of `count`. The compiler calls it wherever
//! it sees `counter.count`, also through other names of `counter`. Code that receives the object
//! as a value, such as a child component or a helper, is compiled without that knowledge. Its
//! `counter.count` is the accessor function instead of the count.
use super::*;
use invocation::owner;
use literal_members::outer;
use oxc::syntax::{node::NodeId, operator::LogicalOperator};

/// The locals among `readers` that hold a function. Such a function reads state when code calls
/// it, and the compiler never calls it on its own: `const total = () => count * 2`. `sources` are
/// the locals that are reactive by themselves.
pub(super) fn functions(
    semantic: &Semantic<'_>,
    readers: &BTreeSet<SymbolId>,
    sources: &BTreeSet<SymbolId>,
) -> BTreeSet<SymbolId> {
    readers
        .difference(sources)
        .copied()
        .filter(|&symbol| {
            let init = match semantic.symbol_declaration(symbol).kind() {
                AstKind::Function(_) => return true,
                AstKind::VariableDeclarator(declarator)
                    if declarator.id.is_binding_identifier() =>
                {
                    declarator.init.as_ref()
                }
                _ => None,
            };
            init.is_some_and(|init| {
                // `debounce(() => save(draft))` returns a function, or a value that setup computes
                // once. Neither is an accessor.
                let mut read = CallbackReferenceCollector {
                    scoping: semantic.scoping(),
                    symbols: BTreeSet::new(),
                    members: BTreeSet::new(),
                };
                read.visit_expression(init);
                let mut symbols =
                    (read.symbols.iter()).chain(read.members.iter().map(|(symbol, _)| symbol));
                literal_members::callable(semantic, init).is_some()
                    || !symbols.any(|symbol| readers.contains(symbol))
            })
        })
        .collect()
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Usage {
    /// The compiler resolves members of the object here.
    Followed,
    /// A hook returns the object, so its metadata describes the members.
    Returned,
    /// Nothing reads a member.
    Unread,
    /// The key of the member is only known at run time.
    Computed,
    /// Other code receives the object.
    Passed,
}

struct ResultUses<'s, 'a> {
    semantic: &'s Semantic<'a>,
    aliases: &'s StaticHookAliases,
    hooks: BTreeSet<(u32, u32)>,
    components: BTreeSet<(u32, u32)>,
}

impl ResultUses<'_, '_> {
    fn usage(&self, node: NodeId) -> Usage {
        let nodes = self.semantic.nodes();
        let (node, parent) = outer(self.semantic, node);
        let span = nodes.get_node(node).kind().span();
        let through = |parent: AstKind<'_>| match self.usage(parent.node_id()) {
            Usage::Followed | Usage::Computed => Usage::Passed,
            usage => usage,
        };
        match parent {
            AstKind::StaticMemberExpression(_) => Usage::Followed,
            AstKind::ComputedMemberExpression(member) if member.object.span() == span => {
                match member.expression.get_inner_expression() {
                    Expression::StringLiteral(_) | Expression::NumericLiteral(_) => Usage::Followed,
                    _ if self.is_dom_child(parent.node_id()) => Usage::Followed,
                    _ => Usage::Computed,
                }
            }
            AstKind::VariableDeclarator(declarator) => match &declarator.id {
                BindingPattern::BindingIdentifier(identifier)
                    if self
                        .semantic
                        .scoping()
                        .symbol_is_mutated(identifier.symbol_id()) =>
                {
                    Usage::Passed
                }
                _ => Usage::Followed,
            },
            AstKind::ReturnStatement(_) => self.returned(node),
            AstKind::ExpressionStatement(_)
                if owner(self.semantic, node).is_some_and(|function| {
                    matches!(nodes.get_node(function).kind(),
                        AstKind::ArrowFunctionExpression(arrow) if arrow.expression
                            && arrow.body.span == parent.span())
                }) =>
            {
                self.returned(node)
            }
            AstKind::ConditionalExpression(choice) if choice.test.span() != span => through(parent),
            AstKind::LogicalExpression(choice)
                if choice.operator != LogicalOperator::And || choice.right.span() == span =>
            {
                through(parent)
            }
            AstKind::SequenceExpression(sequence)
                if sequence
                    .expressions
                    .last()
                    .is_some_and(|last| last.span() == span) =>
            {
                through(parent)
            }
            AstKind::ArrayExpression(_)
            | AstKind::ObjectProperty(_)
            | AstKind::SpreadElement(_) => {
                let literal = match parent {
                    AstKind::ArrayExpression(_) => parent,
                    _ => nodes.parent_kind(parent.node_id()),
                };
                match literal {
                    AstKind::ArrayExpression(_) | AstKind::ObjectExpression(_) => through(literal),
                    _ => Usage::Passed,
                }
            }
            AstKind::CallExpression(call) if call.callee.span() != span => {
                if self.only_inspects(call) {
                    Usage::Unread
                } else {
                    Usage::Passed
                }
            }
            AstKind::NewExpression(call) if call.callee.span() != span => Usage::Passed,
            AstKind::AssignmentExpression(_)
            | AstKind::AssignmentPattern(_)
            | AstKind::PropertyDefinition(_)
            | AstKind::YieldExpression(_)
            | AstKind::ForOfStatement(_)
            | AstKind::JSXSpreadAttribute(_) => Usage::Passed,
            AstKind::JSXExpressionContainer(_)
                if matches!(
                    nodes.parent_kind(parent.node_id()),
                    AstKind::JSXAttribute(_)
                ) =>
            {
                Usage::Passed
            }
            _ => Usage::Unread,
        }
    }

    /// Child insertion unwraps accessors. An attribute must receive the value itself,
    /// since a function there may also be an event handler.
    fn is_dom_child(&self, node: NodeId) -> bool {
        let nodes = self.semantic.nodes();
        let (_, container) = outer(self.semantic, node);
        if !matches!(container, AstKind::JSXExpressionContainer(_)) {
            return false;
        }
        match nodes.parent_kind(container.node_id()) {
            AstKind::JSXElement(element) => matches!(
                element.opening_element.name,
                OxcJsxElementName::Identifier(_)
            ),
            AstKind::JSXFragment(_) => true,
            _ => false,
        }
    }

    fn returned(&self, node: NodeId) -> Usage {
        let Some(function) = owner(self.semantic, node) else {
            return Usage::Unread;
        };
        let span = self.semantic.nodes().get_node(function).kind().span();
        let span = (span.start, span.end);
        if self.hooks.contains(&span) {
            Usage::Returned
        } else if self.components.contains(&span) {
            Usage::Unread
        } else {
            Usage::Passed
        }
    }

    /// Built-ins that read the keys or the identity of an object, and debug output.
    fn only_inspects(&self, call: &CallExpression<'_>) -> bool {
        let scoping = self.semantic.scoping();
        is_safe_global_call(scoping, self.aliases, &call.callee)
            && static_alias_source_path(scoping, &call.callee).is_some_and(|path| {
                let StaticAliasRoot::UnresolvedGlobal(root) = &path.root else {
                    return false;
                };
                let method = path.properties.first().map_or("", String::as_str);
                matches!(
                    (root.as_str(), method),
                    ("console" | "Boolean", _)
                        | ("Object", "keys" | "getOwnPropertyNames")
                        | ("Array", "isArray")
                )
            })
    }
}

/// Follow only immutable names of a literal. A mutable key or a getter can
/// select a different kind of member the next time the expression runs.
fn constant_key<'a>(semantic: &Semantic<'a>, mut key: &'a Expression<'a>) -> Option<String> {
    let mut seen = BTreeSet::new();
    while let Expression::Identifier(id) = key.get_inner_expression() {
        let symbol = identifier_symbol(semantic.scoping(), id)?;
        let AstKind::VariableDeclarator(decl) = semantic.symbol_declaration(symbol).kind() else {
            return None;
        };
        if decl.kind != VariableDeclarationKind::Const
            || !decl.id.is_binding_identifier()
            || semantic.scoping().symbol_is_mutated(symbol)
            || !seen.insert(symbol)
        {
            return None;
        }
        key = decl.init.as_ref()?;
    }
    static_from_entries_key_name(key)
}

impl Builder<'_, '_> {
    pub(super) fn validate_hook_result_uses(
        &mut self,
        reactive: &ReactiveSymbolAnalysis,
        aliases: &StaticHookAliases,
    ) {
        if reactive.accessor_calls.is_empty() {
            return;
        }
        let spans = |kind: FunctionKind| {
            self.functions
                .iter()
                .filter(|function| function.kind == kind)
                .filter_map(|function| function.origin.primary_span)
                .map(|span| (span.start(), span.end()))
                .collect()
        };
        let uses = ResultUses {
            semantic: self.semantic,
            aliases,
            hooks: spans(FunctionKind::Hook),
            components: spans(FunctionKind::Component),
        };
        let nodes = self.semantic.nodes();
        let scoping = self.semantic.scoping();
        let mut found = BTreeMap::new();
        for node in nodes.iter() {
            let (span, name, shape) = match node.kind() {
                AstKind::CallExpression(call) => {
                    let Some(shape) = reactive
                        .accessor_calls
                        .get(&(call.span.start, call.span.end))
                    else {
                        continue;
                    };
                    let callee = call.callee.span();
                    let name = format!(
                        "{}(...)",
                        &self.source[callee.start as usize..callee.end as usize]
                    );
                    (call.span, name, shape)
                }
                AstKind::IdentifierReference(identifier) => {
                    let Some((symbol, shape)) =
                        identifier_symbol(scoping, identifier).and_then(|symbol| {
                            Some((symbol, reactive.hook_return_shapes.get(&symbol)?))
                        })
                    else {
                        continue;
                    };
                    (
                        identifier.span,
                        scoping.symbol_name(symbol).to_owned(),
                        shape,
                    )
                }
                _ => continue,
            };
            if shape.direct || shape.managed.is_empty() {
                continue;
            }
            let (receiver, parent) = outer(self.semantic, node.id());
            if let AstKind::ComputedMemberExpression(member) = parent
                && receiver == member.object.node_id()
                && let key = member.expression.get_inner_expression()
                && matches!(key, Expression::Identifier(_))
                && !dynamic_properties::is_write_target(self.semantic, member.node_id())
                && let Some(name) = constant_key(self.semantic, key)
            {
                self.hook_constant_keys
                    .insert(source_span(key.span()), name);
                continue;
            }
            let usage = uses.usage(node.id());
            if matches!(usage, Usage::Passed | Usage::Computed) {
                found.insert((span.start, span.end), (name, usage, &shape.managed));
            }
        }
        for ((start, end), (name, usage, members)) in found {
            let members: Vec<_> = members.iter().take(3).map(String::as_str).collect();
            let member = members[0];
            let example = if member.parse::<u32>().is_ok() {
                format!("{name}[{member}]")
            } else {
                format!("{name}.{member}")
            };
            let names = members.join("`, `");
            let (message, help) = if usage == Usage::Computed {
                (
                    format!(
                        "`{name}` holds accessors (`{names}`), and a computed key does not tell the compiler to call one; the expression can be an accessor function instead of the value"
                    ),
                    format!("read the member by name, for example `{example}`"),
                )
            } else {
                (
                    format!(
                        "`{name}` holds accessors (`{names}`) that only the compiler calls, where it can see the result of the hook; code that receives the whole object gets accessor functions instead of the values"
                    ),
                    format!(
                        "pass the members that the receiver needs, for example `{example}`, or let the hook return a $store, which can be passed on"
                    ),
                )
            };
            self.diagnostics.push(
                Diagnostic::new(
                    DiagnosticCode::new("FICT-H002").expect("diagnostic literal"),
                    if self.strict_guarantee {
                        DiagnosticSeverity::Error
                    } else {
                        DiagnosticSeverity::Warning
                    },
                    message,
                )
                .with_primary_span(source_span(Span::new(start, end)))
                .with_help(help)
                .with_guarantee_class(GuaranteeClass::Fallback),
            );
        }
    }
}
