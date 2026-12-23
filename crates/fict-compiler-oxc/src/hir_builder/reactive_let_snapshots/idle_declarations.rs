//! Derived declarations that start something although nothing in setup uses them.
//!
//! `const timer = setInterval(tick, delay)` is a derived value when `delay` is reactive. It runs
//! when something first reads `timer`. If only cleanup code does, the timer never starts.
//!
//! A value that an event handler reads is accepted, because it is computed there with the current
//! state, unless the initializer starts a timer or opens a connection.
use super::*;
use handed_readers::bound_function;
use invocation::owner;
use literal_members::{outer, possible_function};
use oxc::ast::ast::IdentifierReference;

/// Global functions that release what an initializer has started.
const RELEASING: [&str; 4] = [
    "cancelAnimationFrame",
    "cancelIdleCallback",
    "clearInterval",
    "clearTimeout",
];
/// Constructors of plain values, and objects whose methods only compute.
const VALUES: [&str; 24] = [
    "Array",
    "BigInt",
    "Boolean",
    "Date",
    "Error",
    "FormData",
    "Headers",
    "Intl",
    "JSON",
    "Map",
    "Math",
    "Number",
    "Object",
    "Promise",
    "Reflect",
    "RegExp",
    "Set",
    "String",
    "Symbol",
    "URL",
    "URLSearchParams",
    "WeakMap",
    "WeakRef",
    "WeakSet",
];
/// Other global functions that only compute.
const FUNCTIONS: [&str; 9] = [
    "decodeURI",
    "decodeURIComponent",
    "encodeURI",
    "encodeURIComponent",
    "isFinite",
    "isNaN",
    "parseFloat",
    "parseInt",
    "structuredClone",
];

/// What makes a derived value run its initializer.
#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Use {
    /// Setup, or code that may run during setup.
    Setup,
    Handler,
    Cleanup,
    /// Cleanup code that ends what the initializer started: `stop()`, `socket.close()`.
    Release,
}

/// A derived declaration that starts something which nothing in setup needs.
pub(super) struct IdleDeclaration {
    span: Span,
    name: String,
    /// Whether an event handler or cleanup code uses the value.
    used: bool,
}

impl IdleDeclaration {
    pub(super) fn diagnostic(&self) -> Diagnostic {
        let name = &self.name;
        let uses = if self.used {
            "only an event handler or cleanup code reads it"
        } else {
            "nothing reads it"
        };
        Diagnostic::new(
            DiagnosticCode::new("FICT-M003").expect("diagnostic literal"),
            DiagnosticSeverity::Warning,
            format!(
                "`{name}` reads reactive state, so it is a derived value that runs when it is first read. During setup {uses}, so what this call starts does not start."
            ),
        )
        .with_primary_span(source_span(self.span))
        .with_guarantee_class(GuaranteeClass::Fallback)
        .with_help("make the call in $effect and return the cleanup from it, or read the state with untrack(() => ...) to make the call once during setup")
    }
}

impl<'a> LetSnapshots<'_, 'a> {
    pub(super) fn idle_declarations(
        &self,
        owners: &BTreeMap<(u32, u32), bool>,
        effects: impl Fn(&Expression<'a>) -> bool,
    ) -> Vec<IdleDeclaration> {
        let mut found = Vec::new();
        for node in self.semantic.nodes().iter() {
            let AstKind::VariableDeclarator(declarator) = node.kind() else {
                continue;
            };
            let Some(init) = &declarator.init else {
                continue;
            };
            let Some(home) = owner(self.semantic, node.id())
                .filter(|&home| owners.contains_key(&self.function_key(home)))
            else {
                continue;
            };
            if !self.is_derived(declarator, init, home)
                || !self.evaluated_calls(init).any(|call| self.may_act(call))
            {
                continue;
            }
            let names = declarator.id.get_binding_identifiers();
            let mut uses = BTreeSet::new();
            for name in &names {
                uses.extend(self.uses(name.symbol_id(), home, &mut BTreeSet::new()));
            }
            let starts = if uses.contains(&Use::Setup) {
                false
            } else if uses.contains(&Use::Release) {
                true
            } else if uses.is_empty() {
                effects(init) || self.runs_unknown_code(init)
            } else {
                self.opens(init)
            };
            if starts && let Some(name) = names.first() {
                found.push(IdleDeclaration {
                    span: declarator.span,
                    name: name.name.to_string(),
                    used: !uses.is_empty(),
                });
            }
        }
        found
    }

    /// Whether the declaration becomes a derived value because its initializer reads reactive
    /// state outside of nested functions.
    fn is_derived(
        &self,
        declarator: &VariableDeclarator<'a>,
        init: &'a Expression<'a>,
        home: NodeId,
    ) -> bool {
        let names = declarator.id.get_binding_identifiers();
        let direct = |id: &IdentifierReference<'a>| {
            owner(self.semantic, id.node_id.get()) == Some(home)
                && identifier_symbol(self.semantic.scoping(), id)
                    .is_some_and(|symbol| self.is_source(symbol, &mut BTreeSet::new()))
        };
        !names.is_empty()
            && names
                .iter()
                .all(|name| !self.semantic.scoping().symbol_is_mutated(name.symbol_id()))
            && match init.get_inner_expression() {
                Expression::JSXElement(_)
                | Expression::JSXFragment(_)
                | Expression::AssignmentExpression(_)
                | Expression::UpdateExpression(_)
                | Expression::AwaitExpression(_)
                | Expression::YieldExpression(_) => false,
                // Hooks and macros run once.
                Expression::CallExpression(call) => {
                    let span = source_span(call.span);
                    !self.containers.contains(&span) && !self.macros.contains(&span)
                }
                _ => true,
            }
            && self
                .inside(init.node_id())
                .any(|inner| matches!(inner.kind(), AstKind::IdentifierReference(id) if direct(id)))
    }

    /// The calls and constructions that evaluating `value` runs itself.
    fn evaluated_calls(&self, value: &Expression<'a>) -> impl Iterator<Item = AstKind<'a>> {
        let node = value.node_id();
        let home = owner(self.semantic, node);
        self.inside(node)
            .filter(move |inner| owner(self.semantic, inner.id()) == home)
            .map(oxc::semantic::AstNode::kind)
            .filter(|kind| matches!(kind, AstKind::CallExpression(_) | AstKind::NewExpression(_)))
    }

    /// Whether the call can have an effect: it runs a function that is not a known built-in read.
    fn may_act(&self, call: AstKind<'a>) -> bool {
        match call {
            AstKind::NewExpression(new) => self
                .global_constructor(new)
                .is_none_or(|name| !VALUES.contains(&name.as_str())),
            AstKind::CallExpression(call) => {
                let callee = call.callee.get_inner_expression();
                // `count()` reads an accessor, and `save.bind(null, id)` creates a function.
                if bound_function(call).is_some()
                    || matches!(callee, Expression::Identifier(id)
                        if identifier_symbol(self.semantic.scoping(), id)
                            .is_some_and(|symbol| self.is_source(symbol, &mut BTreeSet::new())))
                {
                    return false;
                }
                let global = match callee {
                    Expression::Identifier(id)
                        if identifier_symbol(self.semantic.scoping(), id).is_none() =>
                    {
                        Some(id.name.to_string())
                    }
                    _ => literal_members::global_method(self.semantic, self.aliases, call)
                        .map(|(object, _)| object),
                };
                let method = callee
                    .get_member_expr()
                    .and_then(MemberExpression::static_property_name);
                !method.is_some_and(fict_hir::is_builtin_read_method)
                    && !global.is_some_and(|name| {
                        VALUES.contains(&name.as_str()) || FUNCTIONS.contains(&name.as_str())
                    })
            }
            _ => false,
        }
    }

    /// Whether the initializer runs a function that this file does not define.
    fn runs_unknown_code(&self, value: &Expression<'a>) -> bool {
        self.evaluated_calls(value).any(|call| {
            let callee = match call {
                AstKind::NewExpression(new) => &new.callee,
                AstKind::CallExpression(call) => &call.callee,
                _ => return false,
            };
            self.may_act(call)
                && possible_function(self.semantic, callee).is_none()
                && self.class_named_by(callee).is_none()
        })
    }

    /// Whether the initializer, or a function of this file that it runs, starts a timer or opens a
    /// connection.
    fn opens(&self, value: &Expression<'a>) -> bool {
        let mut pending: Vec<_> = self.evaluated_calls(value).collect();
        let mut seen = BTreeSet::new();
        while let Some(call) = pending.pop() {
            let function = match call {
                AstKind::NewExpression(new) => {
                    let name = self.global_constructor(new);
                    if name.is_some_and(|name| {
                        memo_side_effects::EFFECTFUL_CONSTRUCTORS.contains(&name.as_str())
                    }) {
                        return true;
                    }
                    None
                }
                AstKind::CallExpression(call) => {
                    if self.starts_timer(call) {
                        return true;
                    }
                    possible_function(self.semantic, &call.callee)
                }
                _ => None,
            };
            if let Some(function) = function
                && seen.insert(function.node_id())
            {
                pending.extend(
                    self.inside(function.node_id())
                        .filter(|inner| {
                            owner(self.semantic, inner.id()) == Some(function.node_id())
                        })
                        .map(oxc::semantic::AstNode::kind),
                );
            }
        }
        false
    }

    /// The code that reads `symbol`, by when it runs.
    fn uses(&self, symbol: SymbolId, home: NodeId, seen: &mut BTreeSet<NodeId>) -> BTreeSet<Use> {
        let mut uses = BTreeSet::new();
        for reference in self.semantic.symbol_references(symbol) {
            let node = reference.node_id();
            // `onDestroy(stop)` and `onClick={stop}`
            let direct = self.runs_value(node);
            let when = if direct == BTreeSet::from([Use::Setup]) {
                self.runs_code(node, home, seen)
            } else if direct.contains(&Use::Cleanup) {
                BTreeSet::from([Use::Release])
            } else {
                direct
            };
            if when.contains(&Use::Cleanup) && self.releases(node) {
                uses.insert(Use::Release);
            }
            uses.extend(when);
        }
        uses
    }

    /// Whether code at `reference` ends what the value stands for.
    fn releases(&self, reference: NodeId) -> bool {
        let (value, parent) = outer(self.semantic, reference);
        match parent {
            AstKind::CallExpression(call) => {
                call.callee.node_id() == value
                    || matches!(call.callee.get_inner_expression(), Expression::Identifier(id)
                        if RELEASING.contains(&id.name.as_str())
                            && identifier_symbol(self.semantic.scoping(), id).is_none())
            }
            AstKind::StaticMemberExpression(member) => {
                matches!(outer(self.semantic, member.node_id()), (callee, AstKind::CallExpression(call))
                    if call.callee.node_id() == callee
                        && !fict_hir::is_builtin_read_method(&member.property.name))
            }
            _ => false,
        }
    }

    /// When the code at `node` runs.
    fn runs_code(&self, node: NodeId, home: NodeId, seen: &mut BTreeSet<NodeId>) -> BTreeSet<Use> {
        if let Some(function) = owner(self.semantic, node).filter(|&function| function != home) {
            return self.runs_function(function, home, seen);
        }
        // `const label = total + '!'` runs when something reads `label`.
        let declaration = self
            .semantic
            .nodes()
            .ancestor_kinds(node)
            .take_while(|kind| !kind.is_function_like())
            .find_map(|kind| match kind {
                AstKind::VariableDeclarator(declarator) => Some(declarator),
                _ => None,
            })
            .filter(|declarator| {
                let init = declarator.init.as_ref();
                init.is_some_and(|init| self.is_derived(declarator, init, home))
            });
        let Some(declarator) = declaration else {
            return BTreeSet::from([Use::Setup]);
        };
        if !seen.insert(declarator.node_id()) {
            return BTreeSet::new();
        }
        let names = declarator.id.get_binding_identifiers();
        names
            .into_iter()
            .flat_map(|name| self.uses(name.symbol_id(), home, seen))
            .collect()
    }

    fn runs_function(
        &self,
        function: NodeId,
        home: NodeId,
        seen: &mut BTreeSet<NodeId>,
    ) -> BTreeSet<Use> {
        // A recursive call adds nothing.
        if !seen.insert(function) {
            return BTreeSet::new();
        }
        let kind = self.semantic.nodes().get_node(function).kind();
        let name = match (kind, outer(self.semantic, function).1) {
            (AstKind::Function(f), _) if f.is_declaration() => f.id.as_ref(),
            (_, AstKind::VariableDeclarator(d)) => d.id.get_binding_identifier(),
            _ => return self.runs_value(function),
        };
        let Some(name) = name else {
            return BTreeSet::from([Use::Setup]);
        };
        let mut uses = BTreeSet::new();
        for reference in self.semantic.symbol_references(name.symbol_id()) {
            let node = reference.node_id();
            uses.extend(match outer(self.semantic, node) {
                (callee, AstKind::CallExpression(call)) if call.callee.node_id() == callee => {
                    self.runs_code(node, home, seen)
                }
                _ => self.runs_value(node),
            });
        }
        uses
    }

    /// When the function that `node` evaluates to runs.
    fn runs_value(&self, node: NodeId) -> BTreeSet<Use> {
        let nodes = self.semantic.nodes();
        let (value, parent) = outer(self.semantic, node);
        let when = match parent {
            AstKind::CallExpression(call) if call.callee.node_id() != value => {
                let host =
                    self.imports
                        .resolve(self.semantic.scoping(), self.aliases, &call.callee);
                matches!(host, Some((_, name)) if matches!(name.as_str(), "onCleanup" | "onDestroy"))
                    .then_some(Use::Cleanup)
            }
            AstKind::JSXExpressionContainer(container) => {
                matches!(nodes.parent_kind(container.node_id.get()), AstKind::JSXAttribute(a)
                    if matches!(&a.name, JSXAttributeName::Identifier(name)
                        if name.name.starts_with("on")))
                .then_some(Use::Handler)
            }
            _ if self.is_returned_cleanup(node) => Some(Use::Cleanup),
            _ => None,
        };
        BTreeSet::from([when.unwrap_or(Use::Setup)])
    }

    /// Whether the callback of an effect or of `onMount` returns the function at `value` as its
    /// cleanup: `$effect(() => () => stop())`.
    pub(super) fn is_returned_cleanup(&self, value: NodeId) -> bool {
        let (_, parent) = outer(self.semantic, value);
        let returned = match parent {
            AstKind::ReturnStatement(_) => true,
            AstKind::ExpressionStatement(s) => self.returned_by_arrow(s.node_id.get()),
            _ => false,
        };
        returned
            && owner(self.semantic, parent.node_id())
                .is_some_and(|callback| self.takes_cleanup(callback))
    }

    /// Whether the runtime runs `callback` and later the function that it returns.
    fn takes_cleanup(&self, callback: NodeId) -> bool {
        let (value, parent) = outer(self.semantic, callback);
        let AstKind::CallExpression(call) = parent else {
            return false;
        };
        let first = call.arguments.first().map(GetSpan::span);
        first == Some(self.semantic.nodes().get_node(value).kind().span())
            && (self.effect_calls.contains(&source_span(call.span))
                || self
                    .imports
                    .resolve(self.semantic.scoping(), self.aliases, &call.callee)
                    .is_some_and(|(_, name)| {
                        matches!(
                            name.as_str(),
                            "createEffect" | "createRenderEffect" | "onMount"
                        )
                    }))
    }
}
