//! Setup writes that no reactive consumer can observe, but that have no literal slot to follow.
//!
//! `fields` tracks one known property of an object or array literal. This pass covers the writes
//! it cannot address: collection methods (`set.add(n)`), in-place updates and deletions
//! (`o.v++`, `delete o.v`), instances, and writes whose execution rather than value depends on
//! reactive state (`active && list.push('on')`).
//!
//! `const list = [...items]; list.sort()` rebuilds the list whenever `items` changes. A statement
//! that only edits such a derived container becomes a part of the derivation. Any other edit of
//! it is not repeated, and is reported.

use super::aliases::Reach;
use super::*;
use invocation::owner;
use literal_members::{global_method, outer, stored};
use oxc::ast::ast::{BreakStatement, ContinueStatement, NewExpression};

/// How a setup container is edited and read.
#[derive(Clone, Copy)]
enum Contents {
    /// A plain object: only its own keys matter.
    Object,
    Array,
    /// A standard container whose methods and accessors all expose the edited contents.
    Collection(fn(&str) -> bool),
    /// An instance or call result with unknown methods.
    Opaque,
    /// A value taken from a container, or a parameter.
    Unknown,
}

/// One expression that edits the contents of a local container.
pub(super) struct Edit<'a> {
    pub(super) site: NodeId,
    pub(super) receiver: &'a Expression<'a>,
    /// The properties written, when all of them are known.
    pub(super) keys: Option<Vec<String>>,
    pub(super) inputs: Vec<&'a Expression<'a>>,
    pub(super) method: Option<Method>,
}

pub(super) enum Method {
    /// `Object.assign(target, ...)` and similar standard writers.
    Global,
    Own(String),
}

/// A container created by the owner, under every immutable local that names it.
#[derive(Clone)]
pub(super) struct Container {
    names: BTreeSet<SymbolId>,
    contents: Contents,
    /// The literal that creates it, when its properties can be tracked separately.
    literal: Option<NodeId>,
    home: NodeId,
}

/// A part of setup that runs again when a reactive value it reads changes.
#[derive(Clone, Copy)]
pub(super) struct Replay {
    span: Span,
    /// The derived local that holds the result. JSX has no other consumer.
    derived: Option<SymbolId>,
}

/// Whether a method of this name edits some standard container.
pub(super) fn may_edit(method: &str) -> bool {
    // An empty name stands for a computed one.
    method.is_empty()
        || fict_hir::is_mutating_array_method(method)
        || matches!(method, "add" | "append" | "clear" | "delete")
        || method.starts_with("set")
}

fn constructed(name: &str) -> Contents {
    Contents::Collection(match name {
        "Set" | "WeakSet" => |m| matches!(m, "add" | "delete" | "clear"),
        "Map" | "WeakMap" => |m| matches!(m, "set" | "delete" | "clear"),
        "Date" | "DataView" => |m| m.starts_with("set"),
        "FormData" | "Headers" | "URL" | "URLSearchParams" => {
            |m| matches!(m, "append" | "delete" | "set" | "sort")
        }
        "Array" => return Contents::Array,
        "BigInt64Array" | "BigUint64Array" | "Float16Array" | "Float32Array" | "Float64Array"
        | "Int8Array" | "Int16Array" | "Int32Array" | "Uint8Array" | "Uint8ClampedArray"
        | "Uint16Array" | "Uint32Array" => {
            |m| matches!(m, "copyWithin" | "fill" | "reverse" | "set" | "sort")
        }
        _ => return Contents::Opaque,
    })
}

impl<'a> LetSnapshots<'_, 'a> {
    pub(super) fn global_constructor(&self, new: &NewExpression<'a>) -> Option<String> {
        let path = static_alias_source_path(self.semantic.scoping(), &new.callee)?;
        let resolved = self.aliases.resolve(&path);
        match resolved.root {
            StaticAliasRoot::UnresolvedGlobal(name) if resolved.properties.is_empty() => Some(name),
            _ => None,
        }
    }

    /// The container kind of an expression that creates new storage each time it runs.
    fn contents(&self, value: &Expression<'a>) -> Option<Contents> {
        match stored(self.semantic, value) {
            Expression::ObjectExpression(_) => Some(Contents::Object),
            Expression::ArrayExpression(_) => Some(Contents::Array),
            Expression::NewExpression(new) => Some(
                self.global_constructor(new)
                    .map_or(Contents::Opaque, |name| constructed(&name)),
            ),
            Expression::CallExpression(call) => {
                if let Some((global, method)) = global_method(self.semantic, self.aliases, call) {
                    return match (global.as_str(), method.as_str()) {
                        ("Array", "from" | "of") | ("Object", "keys" | "values" | "entries") => {
                            Some(Contents::Array)
                        }
                        ("Object", "create" | "fromEntries") => Some(Contents::Object),
                        ("Object", "assign") => {
                            self.contents(call.arguments.first()?.as_expression()?)
                        }
                        _ => Some(Contents::Opaque),
                    };
                }
                // What a hook or a reactive API returns is not plain storage.
                if self.containers.contains(&source_span(call.span)) {
                    return None;
                }
                if let Some(result) = literal_members::returned(self.semantic, &call.callee) {
                    let functions = matches!(stored(self.semantic, result), Expression::ObjectExpression(o)
                        if o.properties.iter().any(|p| matches!(p, OxcObjectPropertyKind::ObjectProperty(p)
                            if p.kind != PropertyKind::Init || p.value.is_function())));
                    // The methods of the object keep the locals of the call that created it.
                    return if functions {
                        Some(Contents::Opaque)
                    } else {
                        self.contents(result)
                    };
                }
                let Some(member) = call.callee.get_member_expr() else {
                    return Some(Contents::Opaque);
                };
                let method = member.static_property_name()?;
                Some(
                    if array_method_returns_fresh_container(method) || method == "split" {
                        Contents::Array
                    } else {
                        Contents::Opaque
                    },
                )
            }
            _ => None,
        }
    }

    /// The local a member chain starts from, and the first property it selects.
    fn receiver_root(&self, mut value: &'a Expression<'a>) -> Option<(SymbolId, Option<String>)> {
        let mut key = None;
        loop {
            value = value.get_inner_expression();
            if let Expression::Identifier(id) = value {
                return Some((identifier_symbol(self.semantic.scoping(), id)?, key));
            }
            let member = value.get_member_expr()?;
            key = literal_members::member_key(self.semantic, member);
            value = member.object();
        }
    }

    /// The container edit performed directly by `node`.
    pub(super) fn edit(&self, node: NodeId) -> Option<&Edit<'a>> {
        self.edits().get(&node)
    }

    pub(super) fn edits(&self) -> &BTreeMap<NodeId, Edit<'a>> {
        self.edits.get_or_init(|| {
            let nodes = self.semantic.nodes().iter();
            nodes
                .filter_map(|node| Some((node.id(), self.find_edit(node.id())?)))
                .collect()
        })
    }

    fn find_edit(&self, node: NodeId) -> Option<Edit<'a>> {
        let nodes = self.semantic.nodes();
        let written =
            |object, key: Option<String>, computed: Option<&'a Expression<'a>>, value| Edit {
                site: node,
                receiver: object,
                // A shorter `length` also removes elements.
                keys: key
                    .filter(|key| key != "length" || self.has_no_elements(object))
                    .map(|key| vec![key]),
                inputs: computed.into_iter().chain(value).collect(),
                method: None,
            };
        let member = |m: &'a MemberExpression<'a>, value: Option<&'a Expression<'a>>| {
            let computed = match m {
                MemberExpression::ComputedMemberExpression(m) => Some(&m.expression),
                _ => None,
            };
            let key = literal_members::member_key(self.semantic, m);
            written(m.object(), key, computed, value)
        };
        match nodes.get_node(node).kind() {
            AstKind::AssignmentExpression(a) => assignment_target_member(&a.left)
                // A setter runs code instead of replacing a stored value.
                .filter(|m| literal_members::access(self.semantic, m, PropertyKind::Set).is_none())
                .map(|m| member(m, Some(&a.right))),
            AstKind::UpdateExpression(u) => {
                simple_target_member(&u.argument).map(|m| member(m, None))
            }
            AstKind::UnaryExpression(u) if u.operator == OxcUnaryOperator::Delete => u
                .argument
                .get_inner_expression()
                .get_member_expr()
                .map(|m| member(m, None)),
            // `[o.value] = [n]` and `for (o.value of list)` write through a pattern.
            kind @ (AstKind::StaticMemberExpression(_) | AstKind::ComputedMemberExpression(_)) => {
                let source = self.pattern_source(node)?;
                let (object, key, computed) = match kind {
                    AstKind::StaticMemberExpression(m) => {
                        (&m.object, Some(m.property.name.to_string()), None)
                    }
                    AstKind::ComputedMemberExpression(m) => (
                        &m.object,
                        static_from_entries_key_name(stored(self.semantic, &m.expression)),
                        Some(&m.expression),
                    ),
                    _ => return None,
                };
                Some(written(object, key, computed, Some(source)))
            }
            AstKind::CallExpression(c) => {
                let inputs = |skip| {
                    c.arguments
                        .iter()
                        .skip(skip)
                        .filter_map(Argument::as_expression)
                        .collect::<Vec<_>>()
                };
                if let Some((global, method)) = global_method(self.semantic, self.aliases, c)
                    && matches!(
                        (global.as_str(), method.as_str()),
                        (
                            "Object",
                            "assign" | "defineProperty" | "defineProperties" | "setPrototypeOf"
                        ) | ("Reflect", "set" | "defineProperty" | "deleteProperty")
                    )
                {
                    return Some(Edit {
                        site: node,
                        receiver: c.arguments.first()?.as_expression()?,
                        keys: self.written_keys(c, &method),
                        inputs: inputs(1),
                        method: Some(Method::Global),
                    });
                }
                // `const push = list.push.bind(list); push(n)`
                if let Expression::CallExpression(bound) = stored(self.semantic, &c.callee)
                    && let Some(bind) = bound.callee.get_member_expr()
                    && bind.static_property_name() == Some("bind")
                    && let Some(method) = bind.object().get_member_expr()
                    && let Some(name) = method.static_property_name()
                    && may_edit(name)
                {
                    return Some(Edit {
                        site: node,
                        receiver: bound.arguments.first()?.as_expression()?,
                        keys: None,
                        inputs: inputs(0),
                        method: Some(Method::Own(name.to_owned())),
                    });
                }
                let member = c.callee.get_member_expr()?;
                let method = literal_members::member_key(self.semantic, member).unwrap_or_default();
                // `Array.prototype.push.call(list, n)`
                if matches!(method.as_str(), "call" | "apply")
                    && let Some(borrowed) = member.object().get_member_expr()
                    && let Some(name) = borrowed.static_property_name()
                    && may_edit(name)
                {
                    return Some(Edit {
                        site: node,
                        receiver: c.arguments.first()?.as_expression()?,
                        keys: None,
                        inputs: inputs(1),
                        method: Some(Method::Own(name.to_owned())),
                    });
                }
                Some(Edit {
                    site: node,
                    receiver: member.object(),
                    keys: None,
                    inputs: inputs(0),
                    method: Some(Method::Own(method)),
                })
            }
            _ => None,
        }
    }

    /// Whether `array` names an empty literal that only its own `length` can change.
    fn has_no_elements(&self, array: &Expression<'a>) -> bool {
        let Expression::ArrayExpression(literal) = stored(self.semantic, array) else {
            return false;
        };
        let symbol = array
            .get_identifier_reference()
            .and_then(|id| identifier_symbol(self.semantic.scoping(), id));
        literal.elements.is_empty()
            && symbol.is_some_and(|symbol| {
                self.semantic.symbol_references(symbol).all(|reference| {
                    let (value, parent) = outer(self.semantic, reference.node_id());
                    match parent {
                        AstKind::StaticMemberExpression(member) => {
                            member.object.node_id() == value && member.property.name == "length"
                        }
                        AstKind::SpreadElement(_) => true,
                        _ => false,
                    }
                })
            })
    }

    /// The properties that a standard writer such as `Object.assign` or `Reflect.set` changes.
    fn written_keys(&self, call: &'a CallExpression<'a>, method: &str) -> Option<Vec<String>> {
        let argument = |i: usize| call.arguments.get(i).and_then(Argument::as_expression);
        if matches!(method, "set" | "deleteProperty" | "defineProperty") {
            let key = stored(self.semantic, argument(1)?);
            return static_from_entries_key_name(key).map(|key| vec![key]);
        }
        let mut keys = Vec::new();
        for source in call.arguments.iter().skip(1) {
            let Expression::ObjectExpression(o) = stored(self.semantic, source.as_expression()?)
            else {
                return None;
            };
            for property in &o.properties {
                let OxcObjectPropertyKind::ObjectProperty(property) = property else {
                    return None;
                };
                keys.push(property.key.static_name()?.into_owned());
            }
        }
        Some(keys)
    }

    /// The value destructured into `target` when it is a member inside an assignment pattern.
    fn pattern_source(&self, target: NodeId) -> Option<&'a Expression<'a>> {
        let nodes = self.semantic.nodes();
        let mut current = target;
        let mut nested = false;
        loop {
            let parent = nodes.parent_node(current);
            let within = |span: Span| span.contains_inclusive(nodes.get_node(target).kind().span());
            match parent.kind() {
                kind if literal_members::transparent(kind) => {}
                AstKind::ArrayAssignmentTarget(_)
                | AstKind::ObjectAssignmentTarget(_)
                | AstKind::AssignmentTargetRest(_) => nested = true,
                AstKind::AssignmentTargetPropertyProperty(p) if within(p.binding.span()) => {
                    nested = true
                }
                AstKind::AssignmentTargetWithDefault(d) if within(d.binding.span()) => {
                    nested = true
                }
                AstKind::AssignmentExpression(a) => {
                    return (nested && within(a.left.span())).then_some(&a.right);
                }
                AstKind::ForOfStatement(s) => return within(s.left.span()).then_some(&s.right),
                AstKind::ForInStatement(s) => return within(s.left.span()).then_some(&s.right),
                _ => return None,
            }
            current = parent.id();
        }
    }

    /// Whether reactive state decides if, or how often, setup evaluates `node`. Storage declared
    /// at `declaration` is created again with any construct that also encloses it.
    fn varies(
        &self,
        node: NodeId,
        home: NodeId,
        declaration: Span,
        seen: &mut BTreeSet<NodeId>,
    ) -> bool {
        let nodes = self.semantic.nodes();
        let span = nodes.get_node(node).kind().span();
        let decides = |test: &'a Expression<'a>| {
            !test.span().contains_inclusive(span)
                && (self.reads_source(test, &mut BTreeSet::new())
                    || owner(self.semantic, node) != Some(home)
                        && !self.setup_sites(node, home, Some(test)).is_empty())
        };
        for ancestor in nodes.ancestors(node) {
            if ancestor.id() != node && ancestor.kind().span().contains_inclusive(declaration) {
                return false;
            }
            let varies = match ancestor.kind() {
                AstKind::Function(_) | AstKind::ArrowFunctionExpression(_) => {
                    if ancestor.id() == home || !seen.insert(ancestor.id()) {
                        return false;
                    }
                    return self
                        .calls_of(ancestor.id())
                        .into_iter()
                        .any(|(call, callback)| {
                            callback.is_some_and(|index| self.iterates_source(call, index))
                                || self.conditional(call.node_id(), home, declaration, seen)
                        });
                }
                AstKind::LogicalExpression(e) => decides(&e.left),
                AstKind::ConditionalExpression(e) => decides(&e.test),
                AstKind::IfStatement(s) => decides(&s.test),
                AstKind::SwitchStatement(s) => decides(&s.discriminant),
                AstKind::WhileStatement(s) => decides(&s.test),
                AstKind::DoWhileStatement(s) => decides(&s.test),
                AstKind::ForStatement(s) => s.test.as_ref().is_some_and(decides),
                AstKind::ForOfStatement(s) => decides(&s.right),
                AstKind::ForInStatement(s) => decides(&s.right),
                _ => false,
            };
            if varies {
                return true;
            }
        }
        false
    }

    /// Whether the number of callback runs can change. A literal without spreads always has the
    /// same length, even if its elements are reactive.
    fn iterates_source(&self, call: &'a CallExpression<'a>, callback: usize) -> bool {
        let source = if callback == 1 {
            call.arguments.first().and_then(Argument::as_expression)
        } else {
            call.callee.get_member_expr().map(MemberExpression::object)
        };
        source.is_some_and(|source| {
            !matches!(stored(self.semantic, source), Expression::ArrayExpression(a)
                if !a.elements.iter().any(|e| matches!(e, ArrayExpressionElement::SpreadElement(_))))
                && self.reads_source(source, &mut BTreeSet::new())
        })
    }

    /// Whether an earlier `break`, `continue` or `throw` under reactive control can skip `node`.
    /// An early `return` instead makes the rest of a component a replayed branch.
    fn skipped_by_jump(
        &self,
        node: NodeId,
        home: NodeId,
        declaration: Span,
        seen: &mut BTreeSet<NodeId>,
    ) -> bool {
        let nodes = self.semantic.nodes();
        let span = nodes.get_node(node).kind().span();
        let function = owner(self.semantic, node);
        self.jumps
            .get_or_init(|| {
                nodes
                    .iter()
                    .filter(|n| {
                        matches!(
                            n.kind(),
                            AstKind::BreakStatement(_)
                                | AstKind::ContinueStatement(_)
                                | AstKind::ThrowStatement(_)
                        )
                    })
                    .map(|n| n.id())
                    .collect()
            })
            .iter()
            .filter(|&&jump| {
                nodes.get_node(jump).kind().span().end <= span.start
                    && owner(self.semantic, jump) == function
            })
            .any(|&jump| {
                let kind = nodes.get_node(jump).kind();
                let left = nodes.ancestors(jump).find(|n| match (kind, n.kind()) {
                    (AstKind::BreakStatement(b), AstKind::LabeledStatement(l)) => b
                        .label
                        .as_ref()
                        .is_some_and(|label| label.name == l.label.name),
                    (AstKind::ContinueStatement(c), AstKind::LabeledStatement(l)) => c
                        .label
                        .as_ref()
                        .is_some_and(|label| label.name == l.label.name),
                    (AstKind::BreakStatement(b), AstKind::SwitchStatement(_)) => b.label.is_none(),
                    (AstKind::ThrowStatement(_), AstKind::TryStatement(_)) => true,
                    (AstKind::ThrowStatement(_), _) => false,
                    (
                        AstKind::BreakStatement(BreakStatement { label, .. })
                        | AstKind::ContinueStatement(ContinueStatement { label, .. }),
                        AstKind::ForStatement(_)
                        | AstKind::ForOfStatement(_)
                        | AstKind::ForInStatement(_)
                        | AstKind::WhileStatement(_)
                        | AstKind::DoWhileStatement(_),
                    ) => label.is_none(),
                    _ => false,
                });
                left.is_some_and(|left| left.kind().span().contains_inclusive(span))
                    && self.varies(jump, home, declaration, seen)
            })
    }

    fn conditional(
        &self,
        node: NodeId,
        home: NodeId,
        declaration: Span,
        seen: &mut BTreeSet<NodeId>,
    ) -> bool {
        self.varies(node, home, declaration, seen)
            || self.skipped_by_jump(node, home, declaration, seen)
    }

    /// Whether reactive state decides if, or how often, setup writes `symbol` at `node`.
    pub(super) fn conditional_write(&self, node: NodeId, home: NodeId, symbol: SymbolId) -> bool {
        let declaration = self.semantic.symbol_declaration(symbol).kind().span();
        self.conditional(node, home, declaration, &mut BTreeSet::new())
    }

    /// The part of setup that runs again with `node`, if any.
    fn replay(&self, node: NodeId, home: NodeId) -> Option<Replay> {
        let nodes = self.semantic.nodes();
        let mut replay = None;
        for ancestor in nodes.ancestors(node) {
            match ancestor.kind() {
                AstKind::Function(_) | AstKind::ArrowFunctionExpression(_) => {
                    if ancestor.id() == home {
                        break;
                    }
                    // Only a callback that runs during its call belongs to the outer expression.
                    let (value, parent) = outer(self.semantic, ancestor.id());
                    let synchronous = matches!(parent, AstKind::CallExpression(c)
                        if c.callee.node_id() == value
                            || implicit_reads::callback_index(self.semantic, self.aliases, c)
                                .and_then(|i| c.arguments.get(i))
                                .is_some_and(|a| a.node_id() == value));
                    if !synchronous {
                        return None;
                    }
                    replay = None;
                }
                AstKind::JSXExpressionContainer(c) => {
                    let handler = matches!(nodes.parent_kind(ancestor.id()), AstKind::JSXAttribute(a)
                        if matches!(&a.name, JSXAttributeName::Identifier(name)
                            if name.name == "ref" || name.name.starts_with("on")));
                    if !handler
                        && c.expression
                            .as_expression()
                            .is_some_and(|value| self.reads_source(value, &mut BTreeSet::new()))
                    {
                        replay = Some(Replay {
                            span: c.span,
                            derived: None,
                        });
                    }
                }
                AstKind::VariableDeclarator(d)
                    if d.init.as_ref().is_some_and(|init| {
                        // JSX creates nodes once. A write used as a value also runs in place.
                        !matches!(
                            init.get_inner_expression(),
                            Expression::JSXElement(_)
                                | Expression::JSXFragment(_)
                                | Expression::AssignmentExpression(_)
                                | Expression::UpdateExpression(_)
                                | Expression::AwaitExpression(_)
                                | Expression::YieldExpression(_)
                        ) && self.reads_source(init, &mut BTreeSet::new())
                    }) =>
                {
                    let derived =
                        d.id.get_binding_identifiers()
                            .iter()
                            .map(|id| id.symbol_id())
                            .find(|&symbol| {
                                !self.semantic.scoping().symbol_is_mutated(symbol)
                                    && self.is_source(symbol, &mut BTreeSet::new())
                            });
                    let ordered = self
                        .ordered
                        .get_or_init(|| implicit_reads::ordered_receiver_reads(self.semantic));
                    if derived.is_some() && !ordered.contains(&ancestor.id()) {
                        replay = Some(Replay {
                            span: d.span,
                            derived,
                        });
                    }
                }
                _ => {}
            }
        }
        replay
    }

    /// Every part of setup that runs `node` again, directly or through a local function.
    pub(super) fn replays(&self, node: NodeId, home: NodeId) -> Rc<[Replay]> {
        if let Some(known) = self.answers.replays.borrow().get(&(node, home)) {
            return known.clone();
        }
        let replays: Rc<[Replay]> = self.find_replays(node, home).into();
        let mut answers = self.answers.replays.borrow_mut();
        answers.insert((node, home), replays.clone());
        replays
    }

    fn find_replays(&self, node: NodeId, home: NodeId) -> Vec<Replay> {
        let mut pending = vec![node];
        let mut seen = BTreeSet::new();
        let mut replays = Vec::new();
        while let Some(node) = pending.pop() {
            if let Some(replay) = self.replay(node, home) {
                replays.push(replay);
            } else if let Some(function) = owner(self.semantic, node)
                && function != home
                && seen.insert(function)
            {
                let calls = self.calls_of(function);
                pending.extend(calls.into_iter().map(|(call, _)| call.node_id()));
            }
        }
        replays
    }

    /// Whether `edit` changes a container of this kind, or one inside it, rather than calling an
    /// unrelated method.
    fn changes(&self, edit: &Edit<'a>, contents: Contents, inside: bool) -> bool {
        let Some(Method::Own(method)) = &edit.method else {
            return true;
        };
        let contents = if inside {
            literal_members::value(self.semantic, edit.receiver)
                .and_then(|receiver| self.contents(receiver))
                .unwrap_or(Contents::Unknown)
        } else {
            contents
        };
        match contents {
            Contents::Object => false,
            Contents::Array => {
                fict_hir::is_mutating_array_method(method)
                    && (self.literal_id(edit.receiver).is_none()
                        || matches!(self.semantic.nodes().get_node(edit.site).kind(),
                            AstKind::CallExpression(c)
                                if c.callee.get_member_expr().and_then(MemberExpression::static_property_name)
                                    != Some(method.as_str())
                                    || self.array_method_intact(c)))
            }
            Contents::Collection(mutates) => mutates(method),
            Contents::Opaque | Contents::Unknown => {
                self.discarded(edit.site)
                    || fict_hir::is_mutating_array_method(method)
                    || matches!(
                        method.as_str(),
                        "" | "add" | "append" | "clear" | "delete" | "set"
                    )
            }
        }
    }

    /// The next unconditional write of the same property in setup, which ends this value's life.
    fn next_edit(&self, container: &Container, keys: Option<&[String]>, start: u32) -> u32 {
        let fields = self.fields.get_or_init(|| self.index());
        let (Some([key]), Some(root)) = (keys, container.literal) else {
            return u32::MAX;
        };
        fields
            .overwrites
            .get(&(root, key.clone()))
            .into_iter()
            .flatten()
            .copied()
            .filter(|&end| end > start)
            .min()
            .unwrap_or(u32::MAX)
    }

    /// Whether a use of a container can observe one of `keys`, or any change when unknown.
    fn observes(&self, node: NodeId, contents: Contents, keys: Option<&[String]>) -> bool {
        let nodes = self.semantic.nodes();
        let (value, parent) = outer(self.semantic, node);
        let selected = match parent {
            AstKind::StaticMemberExpression(m) if m.object.node_id() == value => {
                Some(Some(m.property.name.to_string()))
            }
            AstKind::ComputedMemberExpression(m) if m.object.node_id() == value => Some(
                static_from_entries_key_name(stored(self.semantic, &m.expression)),
            ),
            _ => None,
        };
        let called = matches!(nodes.parent_kind(parent.node_id()), AstKind::CallExpression(c)
            if c.callee.node_id() == parent.node_id());
        match (contents, selected) {
            // An opaque value can update in place, as a DOM element does.
            (Contents::Opaque, None) => matches!(
                parent,
                AstKind::SpreadElement(_) | AstKind::CallExpression(_) | AstKind::ForOfStatement(_)
            ),
            (Contents::Opaque, Some(Some(name))) => {
                called || keys.is_none_or(|keys| keys.contains(&name))
            }
            (Contents::Object, Some(Some(name))) => keys.is_none_or(|keys| keys.contains(&name)),
            // `{ ...list }` copies the elements, not the length.
            (Contents::Array, None) if keys.is_some_and(|keys| keys == ["length"]) => {
                !matches!(parent, AstKind::SpreadElement(_))
                    || !matches!(
                        nodes.parent_kind(parent.node_id()),
                        AstKind::ObjectExpression(_)
                    )
            }
            _ => true,
        }
    }

    /// Whether a reactive consumer reads the edited contents through any of their local names.
    /// `reader` describes a stored function, which reads its locals when it is called.
    fn reads_contents(
        &self,
        container: &Container,
        keys: Option<&[String]>,
        hook: bool,
        start: u32,
        reader: Option<Reader>,
        pending: &mut Transfers,
    ) -> bool {
        let nodes = self.semantic.nodes();
        let home = container.home;
        let end = self.next_edit(container, keys, start);
        for &symbol in &container.names {
            for reference in self
                .semantic
                .symbol_references(symbol)
                .filter(|r| r.is_read())
            {
                let node = reference.node_id();
                let position = nodes.get_node(node).kind().span().start;
                if owner(self.semantic, node) == Some(home) && !(start..end).contains(&position) {
                    continue;
                }
                if self.observes(node, container.contents, keys)
                    && !self.only_edits(node)
                    && self.is_consumer_read(node, home, hook, reader, (start, end), pending)
                {
                    return true;
                }
            }
        }
        false
    }

    pub(super) fn contents_consumer(
        &self,
        (symbol, keys): (SymbolId, Option<Vec<String>>),
        home: NodeId,
        hook: bool,
        start: u32,
        reader: Option<Reader>,
        pending: &mut Transfers,
    ) -> bool {
        self.container_for(symbol, home).is_some_and(|container| {
            self.reads_contents(&container, keys.as_deref(), hook, start, reader, pending)
        })
    }

    /// Edits of a container by the expressions whose values they store.
    fn edit_inputs(&self) -> &BTreeMap<NodeId, Vec<NodeId>> {
        self.edit_inputs.get_or_init(|| {
            let mut inputs = BTreeMap::<_, Vec<_>>::new();
            for edit in self.edits().values() {
                for input in &edit.inputs {
                    inputs.entry(input.node_id()).or_default().push(edit.site);
                }
            }
            inputs
        })
    }

    /// A value read by setup and stored in a container is read again with that container.
    pub(super) fn forward_edit(
        &self,
        value: NodeId,
        home: NodeId,
        reader: Option<Reader>,
        (start, end): (u32, u32),
        pending: &mut Transfers,
    ) {
        for &site in self.edit_inputs().get(&value).into_iter().flatten() {
            let Some(edit) = self.edit(site) else {
                continue;
            };
            let sites = self.setup_sites(site, home, None);
            for (container, reach) in self.edited(edit).iter() {
                // `forward_field` follows a value into one known slot, and any edit of a derived
                // container is reported on its own.
                if container.home != home
                    || reader.is_none() && self.writes_slot(edit, container)
                    || self.rebuilt(reach.symbol, home, site)
                {
                    continue;
                }
                // Without a known key nothing ends the search, so the first position covers the
                // later ones.
                let positions = if reach.keys.is_none() { 1 } else { usize::MAX };
                for &position in sites.range(start..=end).take(positions) {
                    pending.push((
                        Storage::Contents(reach.symbol, reach.keys.clone()),
                        position,
                        reader,
                    ));
                }
            }
        }
    }

    /// Storage outside of a component or hook has its own lifetime.
    pub(super) fn declared_by(&self, symbol: SymbolId, home: NodeId) -> bool {
        owner(self.semantic, self.semantic.symbol_declaration(symbol).id()) == Some(home)
    }

    /// Whether `edit` writes one known slot of the literal that `container` names.
    fn writes_slot(&self, edit: &Edit<'a>, container: &Container) -> bool {
        (edit.keys.is_some() || edit.method.is_some())
            && container.literal.is_some()
            && container
                .names
                .iter()
                .all(|&name| self.declared_by(name, container.home))
            && container.literal == self.literal_id(edit.receiver)
            && {
                let known = self.answers.slots.borrow().get(&edit.site).copied();
                known.unwrap_or_else(|| {
                    let kind = self.semantic.nodes().get_node(edit.site).kind();
                    let slot = self.updates(kind).is_some();
                    self.answers.slots.borrow_mut().insert(edit.site, slot);
                    slot
                })
            }
    }

    /// The locals declared with each stored expression, under every immutable alias.
    pub(super) fn holders(&self) -> &BTreeMap<NodeId, Vec<SymbolId>> {
        self.holders.get_or_init(|| {
            let mut holders = BTreeMap::<_, Vec<_>>::new();
            for node in self.semantic.nodes().iter() {
                if let AstKind::VariableDeclarator(d) = node.kind()
                    && let BindingPattern::BindingIdentifier(id) = &d.id
                    && let Some(init) = &d.init
                {
                    let created = stored(self.semantic, init).node_id();
                    holders.entry(created).or_default().push(id.symbol_id());
                }
            }
            holders
        })
    }

    /// The container that `symbol` holds for the setup of `home`.
    fn container_for(&self, symbol: SymbolId, home: NodeId) -> Option<Container> {
        self.container(symbol)
            .map(|container| Container { home, ..container })
            // A value taken from a container, or put into one.
            .or_else(|| {
                (!self.roots.contains(&symbol)).then(|| Container {
                    names: BTreeSet::from([symbol]),
                    contents: Contents::Unknown,
                    literal: None,
                    home,
                })
            })
    }

    /// The components and hooks that keep `symbol` while `write` changes it. A function that is
    /// neither creates new storage for each call. Only the closures it returns can write that
    /// storage later.
    pub(super) fn homes(&self, symbol: SymbolId, write: NodeId) -> BTreeSet<NodeId> {
        let declaration = self.semantic.symbol_declaration(symbol);
        let home = owner(self.semantic, declaration.id());
        if let Some(function) = home {
            if self.owners.contains_key(&self.function_key(function)) {
                return BTreeSet::from([function]);
            }
            let kept = owner(self.semantic, write) != home
                && self
                    .semantic
                    .nodes()
                    .ancestors(write)
                    .any(|ancestor| ancestor.id() == function);
            if !kept {
                return BTreeSet::new();
            }
        }
        self.running_owners(write, home)
    }

    /// The components and hooks whose setup may run `node` without a new call of `home`.
    fn running_owners(&self, node: NodeId, home: Option<NodeId>) -> BTreeSet<NodeId> {
        let mut pending = vec![node];
        let mut seen = BTreeSet::new();
        let mut found = BTreeSet::new();
        while let Some(function) = pending.pop().and_then(|node| owner(self.semantic, node)) {
            if self.owners.contains_key(&self.function_key(function)) {
                found.insert(function);
            } else if Some(function) != home && seen.insert(function) {
                let calls = self.calls_of(function);
                pending.extend(calls.into_iter().map(|(call, _)| call.node_id()));
                let projected = self.projected_arguments(function);
                pending.extend(projected.into_iter().map(|(site, _)| site));
            }
        }
        found
    }

    /// The container a local holds, following immutable aliases.
    fn container(&self, symbol: SymbolId) -> Option<Container> {
        let declaration = self.semantic.symbol_declaration(symbol);
        let home = owner(self.semantic, declaration.id()).unwrap_or(NodeId::ROOT);
        let d = match declaration.kind() {
            AstKind::VariableDeclarator(d) => d,
            // Static members.
            AstKind::Class(_) => {
                return Some(Container {
                    names: BTreeSet::from([symbol]),
                    contents: Contents::Opaque,
                    literal: None,
                    home,
                });
            }
            _ => return None,
        };
        let BindingPattern::BindingIdentifier(_) = &d.id else {
            return None;
        };
        let mut names = BTreeSet::from([symbol]);
        if self.state.contains(&symbol) {
            return None;
        }
        if self.semantic.scoping().symbol_is_mutated(symbol) {
            // `let set; set = new Set()` still names one container per assignment.
            let contents = d.init.as_ref().and_then(|v| self.contents(v)).or_else(|| {
                self.semantic
                    .symbol_references(symbol)
                    .filter(|r| r.is_write())
                    .filter_map(|r| literal_members::assignment(self.semantic, r.node_id()))
                    .find_map(|a| self.contents(&a.right))
            })?;
            return Some(Container {
                names,
                contents,
                literal: None,
                home,
            });
        }
        let value = d.init.as_ref()?;
        let contents = self.contents(value)?;
        let created = stored(self.semantic, value).node_id();
        names.extend(self.holders().get(&created).into_iter().flatten().copied());
        // An alias of state names what the state holds, not a container of its own.
        if names.iter().any(|name| self.state.contains(name)) {
            return None;
        }
        Some(Container {
            names,
            contents,
            literal: self.literal_id(value),
            home,
        })
    }

    /// Whether the container that `symbol` holds at `site` is built again when its reactive
    /// inputs change. A reassigned local is plain storage, unless it still holds a live value
    /// that a hook returned.
    fn rebuilt(&self, symbol: SymbolId, home: NodeId, site: NodeId) -> bool {
        if !self.is_source(symbol, &mut BTreeSet::new()) {
            return false;
        }
        if !self.semantic.scoping().symbol_is_mutated(symbol) {
            return true;
        }
        let AstKind::VariableDeclarator(d) = self.semantic.symbol_declaration(symbol).kind() else {
            return true;
        };
        let live = d.init.as_ref().is_some_and(|init| {
            matches!(init.get_inner_expression(), Expression::CallExpression(call)
                if self.containers.contains(&source_span(call.span)))
        });
        let start = self.semantic.nodes().get_node(site).kind().span().start;
        live && self
            .next_overwrite(symbol, home, d.span.end)
            .is_none_or(|end| end > start)
    }

    /// The last setup position that edits each local container.
    fn last_edits(&self) -> &BTreeMap<SymbolId, u32> {
        self.last_edits.get_or_init(|| {
            let mut last = BTreeMap::new();
            for edit in self.edits().values() {
                for (container, _) in self.edited(edit).iter() {
                    if let Some(&site) = self.setup_sites(edit.site, container.home, None).last() {
                        for &name in &container.names {
                            let end = last.entry(name).or_insert(site);
                            *end = site.max(*end);
                        }
                    }
                }
            }
            last
        })
    }

    /// Statements that only edit one derived container before anything reads it, by container.
    /// Lowering runs them inside the derivation.
    pub(super) fn derived_edits(
        &self,
        owners: &BTreeMap<(u32, u32), bool>,
        resource_inputs: &BTreeSet<SourceSpan>,
    ) -> BTreeMap<SymbolId, Vec<Span>> {
        let nodes = self.semantic.nodes();
        let mut derived = BTreeMap::new();
        if self.roots.is_empty() || owners.is_empty() {
            return derived;
        }
        for &symbol in self.last_edits().keys() {
            let declaration = self.semantic.symbol_declaration(symbol);
            let AstKind::VariableDeclarator(d) = declaration.kind() else {
                continue;
            };
            let Some(init) = &d.init else { continue };
            let Some(container) = self.container(symbol) else {
                continue;
            };
            // `const one = items.find(isFirst); one.done = true` changes an item that others hold.
            if matches!(container.contents, Contents::Opaque)
                && !matches!(stored(self.semantic, init), Expression::NewExpression(_))
            {
                continue;
            }
            let home = container.home;
            // Only a declaration directly in the owner body runs once for the statements after it.
            let statement = nodes.parent_node(declaration.id());
            let AstKind::FunctionBody(body) = nodes.parent_kind(statement.id()) else {
                continue;
            };
            if nodes.parent_id(body.node_id.get()) != home
                || !owners.contains_key(&self.function_key(home))
                || self.semantic.scoping().symbol_is_mutated(symbol)
                || !self.is_source(symbol, &mut BTreeSet::new())
                || resource_inputs.contains(&source_span(init.get_inner_expression().span()))
                || self.replay(init.node_id(), home).and_then(|r| r.derived) != Some(symbol)
            {
                continue;
            }
            let uses: BTreeSet<u32> = container
                .names
                .iter()
                .flat_map(|&name| self.semantic.symbol_references(name))
                .flat_map(|reference| {
                    let node = reference.node_id();
                    if owner(self.semantic, node) == Some(home) {
                        BTreeSet::from([nodes.get_node(node).kind().span().end])
                    } else {
                        self.setup_sites(node, home, None)
                    }
                })
                .collect();
            let used = |start: u32, end: u32| uses.range(start..).next().is_some_and(|&u| u <= end);
            if used(d.span.end + 1, statement.kind().span().end) {
                continue;
            }
            let mut edits = Vec::new();
            for next in &body.statements {
                let span = next.span();
                if span.start < d.span.end || !used(span.start, span.end) {
                    continue;
                }
                match next {
                    Statement::ExpressionStatement(edit)
                        if self.repeats(&edit.expression, symbol, &container) =>
                    {
                        edits.push(edit.expression.span());
                    }
                    _ => break,
                }
            }
            if !edits.is_empty() {
                derived.insert(symbol, edits);
            }
        }
        derived
    }

    /// Whether `node` belongs to a statement that runs with its derived container.
    pub(super) fn derived_edit(&self, node: NodeId) -> bool {
        let span = self.semantic.nodes().get_node(node).kind().span();
        let mut edits = self.derived_edits.values().flatten();
        edits.any(|edit| edit.contains_inclusive(span))
    }

    /// Whether `edit` can run again with a rebuilt container: it changes nothing else, and
    /// everything else it reads still has the same value when the derivation runs.
    fn repeats(&self, edit: &'a Expression<'a>, symbol: SymbolId, container: &Container) -> bool {
        let span = edit.span();
        let mut changes = false;
        for node in self.semantic.nodes().iter() {
            let kind = node.kind();
            if !span.contains_inclusive(kind.span()) {
                continue;
            }
            match kind {
                AstKind::AwaitExpression(_)
                | AstKind::YieldExpression(_)
                | AstKind::JSXElement(_)
                | AstKind::JSXFragment(_) => return false,
                AstKind::IdentifierReference(id) => {
                    if let Some(name) = identifier_symbol(self.semantic.scoping(), id)
                        && name != symbol
                        && !self.settled(name, symbol, span, container.home, &mut BTreeSet::new())
                    {
                        return false;
                    }
                }
                _ => {
                    let Some(edit) = self.edit(node.id()) else {
                        continue;
                    };
                    let Some((root, nested)) = self.receiver_root(edit.receiver) else {
                        continue;
                    };
                    if root == symbol {
                        let changed = self.changes(edit, container.contents, nested.is_some());
                        // `copy[0].done = true` changes an item that others hold too.
                        let created = || {
                            literal_members::value(self.semantic, edit.receiver).is_some_and(
                                |value| {
                                    let declaration = self.semantic.symbol_declaration(symbol);
                                    self.contents(value).is_some()
                                        && declaration
                                            .kind()
                                            .span()
                                            .contains_inclusive(value.span())
                                },
                            )
                        };
                        if changed && nested.is_some() && !created() {
                            return false;
                        }
                        changes |= changed;
                    } else if self
                        .container(root)
                        .is_some_and(|other| self.changes(edit, other.contents, nested.is_some()))
                    {
                        return false;
                    }
                }
            }
        }
        changes
    }

    /// Whether a name used in `span` still means the same when the derivation runs: a reactive
    /// value is tracked, and a plain local must keep its value until setup ends. A function also
    /// needs settled names, and it must not read the container that is being built.
    fn settled(
        &self,
        name: SymbolId,
        container: SymbolId,
        span: Span,
        home: NodeId,
        seen: &mut BTreeSet<SymbolId>,
    ) -> bool {
        let nodes = self.semantic.nodes();
        let declaration = self.semantic.symbol_declaration(name);
        let declared = declaration.kind().span();
        if name == container {
            return false;
        }
        // Module storage is read when the derivation runs, as in any other initializer.
        if span.contains_inclusive(declared)
            || !nodes
                .get_node(home)
                .kind()
                .span()
                .contains_inclusive(declared)
            || self.is_source(name, &mut BTreeSet::new())
            || !seen.insert(name)
        {
            return true;
        }
        if self.semantic.scoping().symbol_is_mutated(name)
            || self
                .last_edits()
                .get(&name)
                .is_some_and(|&last| last > span.start)
        {
            return false;
        }
        let function = match declaration.kind() {
            AstKind::Function(_) => declared,
            AstKind::VariableDeclarator(d) => match &d.init {
                Some(init) => match init.get_inner_expression() {
                    value @ (Expression::ArrowFunctionExpression(_)
                    | Expression::FunctionExpression(_)) => value.span(),
                    _ => return true,
                },
                None => return true,
            },
            _ => return true,
        };
        nodes.iter().all(|node| {
            let AstKind::IdentifierReference(id) = node.kind() else {
                return true;
            };
            !function.contains_inclusive(id.span)
                || identifier_symbol(self.semantic.scoping(), id)
                    .is_none_or(|inner| self.settled(inner, container, function, home, seen))
        })
    }

    /// The containers that `edit` changes, under every local that can observe it.
    fn edited(&self, edit: &Edit<'a>) -> Rc<[(Container, Reach)]> {
        if let Some(known) = self.answers.edited.borrow().get(&edit.site) {
            return known.clone();
        }
        let edited: Rc<[_]> = self.find_edited(edit).into();
        let mut answers = self.answers.edited.borrow_mut();
        answers.insert(edit.site, edited.clone());
        edited
    }

    fn find_edited(&self, edit: &Edit<'a>) -> Vec<(Container, Reach)> {
        if matches!(&edit.method, Some(Method::Own(method)) if !may_edit(method))
            && !self.discarded(edit.site)
        {
            return Vec::new();
        }
        let reached = self.reached(edit);
        // Without a container that this file creates, nothing proves that the edit changes one.
        if !reached
            .iter()
            .any(|reach| self.container(reach.symbol).is_some())
        {
            return Vec::new();
        }
        let mut edited = Vec::new();
        for reach in reached {
            if self.leaves_no_trace(reach.symbol, edit.site, Some(edit)) {
                continue;
            }
            for home in self.homes(reach.symbol, edit.site) {
                if !self.declared_by(reach.symbol, home)
                    && !self.replays(edit.site, home).is_empty()
                {
                    continue;
                }
                if let Some(container) = self.container_for(reach.symbol, home)
                    && self.changes(edit, container.contents, reach.inside)
                {
                    edited.push((container, reach.clone()));
                }
            }
        }
        edited
    }

    /// Whether a call is made only for its effects.
    fn discarded(&self, call: NodeId) -> bool {
        let AstKind::ExpressionStatement(statement) = outer(self.semantic, call).1 else {
            return false;
        };
        let nodes = self.semantic.nodes();
        !self.returned_by_arrow(statement.node_id.get())
            || owner(self.semantic, call).is_some_and(|callback| {
                matches!(outer(self.semantic, callback).1, AstKind::CallExpression(c)
                    if c.callee.get_member_expr().is_some_and(|m| m.static_property_name() == Some("forEach"))
                        && nodes.parent_id(callback) == c.node_id.get())
            })
    }

    /// Whether `reference` only names the receiver of an edit whose result nothing uses, as in
    /// `log.push(value);`.
    pub(super) fn only_edits(&self, reference: NodeId) -> bool {
        let (value, parent) = outer(self.semantic, reference);
        let (AstKind::StaticMemberExpression(_) | AstKind::ComputedMemberExpression(_)) = parent
        else {
            return false;
        };
        let (callee, call) = outer(self.semantic, parent.node_id());
        matches!(call, AstKind::CallExpression(c) if c.callee.node_id() == callee)
            && self.discarded(call.node_id())
            && self.edit(call.node_id()).is_some_and(|edit| {
                edit.receiver.node_id() == value
                    && matches!(&edit.method, Some(Method::Own(method)) if may_edit(method))
            })
    }

    /// The expression to report for an edit. `[a[i], a[j]] = [a[j], a[i]]` is one edit.
    fn edit_span(&self, site: NodeId) -> Span {
        let nodes = self.semantic.nodes();
        let kind = nodes.get_node(site).kind();
        if !matches!(
            kind,
            AstKind::StaticMemberExpression(_) | AstKind::ComputedMemberExpression(_)
        ) {
            return kind.span();
        }
        nodes
            .ancestors(site)
            .find_map(|n| match n.kind() {
                AstKind::AssignmentExpression(a) => Some(a.span),
                AstKind::ForOfStatement(s) => Some(s.left.span()),
                AstKind::ForInStatement(s) => Some(s.left.span()),
                _ => None,
            })
            .unwrap_or_else(|| kind.span())
    }

    pub(super) fn validate_mutations(
        &self,
        owners: &BTreeMap<(u32, u32), bool>,
        diagnostics: &mut Vec<Diagnostic>,
    ) {
        if self.roots.is_empty() || owners.is_empty() {
            return;
        }
        let mut reported: BTreeSet<_> = diagnostics.iter().filter_map(|d| d.primary_span).collect();
        for edit in self.edits().values() {
            if self.derived_edit(edit.site) {
                continue;
            }
            let site = source_span(self.edit_span(edit.site));
            for (container, reach) in self.edited(edit).iter() {
                let Some(&hook) = owners.get(&self.function_key(container.home)) else {
                    continue;
                };
                if reported.contains(&site) || !hook && self.in_region_control_flow(edit.site, hook)
                {
                    continue;
                }
                if let Some(diagnostic) =
                    self.stale_edit(edit, reach.symbol, container, reach.keys.as_deref(), hook)
                {
                    reported.insert(site);
                    diagnostics.push(diagnostic);
                }
            }
        }
    }

    /// Plain locals that setup writes again after a derived value read them. A declaration keeps
    /// the value of a local that it reads itself. The other writes are returned as unsafe sites.
    pub(super) fn later_writes(
        &self,
        owners: &BTreeMap<(u32, u32), bool>,
    ) -> (BTreeMap<SymbolId, Vec<SymbolId>>, BTreeSet<NodeId>) {
        let nodes = self.semantic.nodes();
        let mut kept = BTreeMap::<_, Vec<_>>::new();
        let mut stale = BTreeSet::new();
        if self.roots.is_empty() || owners.is_empty() {
            return (kept, stale);
        }
        for node in nodes.iter() {
            let AstKind::IdentifierReference(id) = node.kind() else {
                continue;
            };
            let Some((site, home, symbol)) = self.local_write(node.id(), id) else {
                continue;
            };
            let Some(&hook) = owners.get(&self.function_key(home)) else {
                continue;
            };
            if self.leaves_no_trace(symbol, site, None) {
                continue;
            }
            let last = self.setup_sites(site, home, None).into_iter().next_back();
            for (read, replay) in self
                .semantic
                .symbol_references(symbol)
                .filter(|reference| reference.is_read())
                .flat_map(|reference| {
                    let read = nodes.get_node(reference.node_id()).kind().span();
                    let replays = self.replays(reference.node_id(), home);
                    let replays = replays.to_vec();
                    replays.into_iter().map(move |replay| (read, replay))
                })
            {
                let later = last.is_some_and(|last| replay.span.end <= last)
                    || self.repeats_together(site, replay.span);
                if !later || self.declared_in(&replay, &BTreeSet::from([symbol])) {
                    continue;
                }
                if replay.span.contains_inclusive(read) && self.keeps(&replay, symbol, home) {
                    for id in self.derived_names(&replay) {
                        let names = kept.entry(id).or_default();
                        if !names.contains(&symbol) {
                            names.push(symbol);
                        }
                    }
                } else if self.consumed(&replay, home, hook) {
                    stale.insert(site);
                }
            }
        }
        (kept, stale)
    }

    /// Whether a derived declaration reads `symbol` itself, and only while it runs. A function
    /// declared elsewhere, or one that runs later, shares the local with setup.
    fn keeps(&self, replay: &Replay, symbol: SymbolId, home: NodeId) -> bool {
        let nodes = self.semantic.nodes();
        let mut reads = self
            .semantic
            .symbol_references(symbol)
            .filter(|reference| {
                let span = nodes.get_node(reference.node_id()).kind().span();
                replay.span.contains_inclusive(span)
            })
            .peekable();
        replay.derived.is_some()
            && reads.peek().is_some()
            && reads.all(|reference| {
                !reference.is_write()
                    && self
                        .replay(reference.node_id(), home)
                        .is_some_and(|inner| inner.derived.is_some())
            })
    }

    /// Every name bound by a derived declaration.
    fn derived_names(&self, replay: &Replay) -> Vec<SymbolId> {
        let declaration = replay
            .derived
            .map(|s| self.semantic.symbol_declaration(s).kind());
        let Some(AstKind::VariableDeclarator(d)) = declaration else {
            return Vec::new();
        };
        let names = d.id.get_binding_identifiers();
        names.iter().map(|id| id.symbol_id()).collect()
    }

    /// Whether a loop runs both the write at `node` and `declaration` more than once.
    fn repeats_together(&self, node: NodeId, declaration: Span) -> bool {
        self.semantic.nodes().ancestors(node).any(|n| {
            matches!(
                n.kind(),
                AstKind::ForStatement(_)
                    | AstKind::ForOfStatement(_)
                    | AstKind::ForInStatement(_)
                    | AstKind::WhileStatement(_)
                    | AstKind::DoWhileStatement(_)
            ) && n.kind().span().contains_inclusive(declaration)
        })
    }

    /// A derived value runs again after setup finished. A container that setup edits later, or
    /// storage that the derivation itself changes, no longer holds what the first run saw.
    /// Lowering keeps the value of a local that is only reassigned later.
    pub(super) fn validate_replays(
        &self,
        owners: &BTreeMap<(u32, u32), bool>,
        stale: &BTreeSet<NodeId>,
        diagnostics: &mut Vec<Diagnostic>,
    ) {
        if self.roots.is_empty() || owners.is_empty() {
            return;
        }
        let nodes = self.semantic.nodes();
        let mut reported: BTreeSet<_> = diagnostics.iter().filter_map(|d| d.primary_span).collect();
        for node in nodes.iter() {
            let mut found = stale.contains(&node.id()).then_some((node.id(), false));
            if let AstKind::IdentifierReference(id) = node.kind() {
                if let Some((site, home, symbol)) = self.local_write(node.id(), id)
                    && let Some(&hook) = owners.get(&self.function_key(home))
                    && !self.leaves_no_trace(symbol, site, None)
                    && self.accumulates(site, home, hook, &BTreeSet::from([symbol]))
                {
                    found = Some((site, true));
                }
            } else if let Some(edit) = self.edit(node.id())
                && !self.derived_edit(node.id())
            {
                for (container, reach) in self.edited(edit).iter() {
                    let (symbol, keys) = (reach.symbol, &reach.keys);
                    // Setup has no order to keep for storage outside of it.
                    if self.declared_by(symbol, container.home)
                        && let Some(&hook) = owners.get(&self.function_key(container.home))
                    {
                        // A derived container is rebuilt, so runs do not share its contents.
                        let shared = !self.rebuilt(symbol, container.home, edit.site);
                        if shared
                            && (self.accumulates(edit.site, container.home, hook, &container.names)
                                || self.shows_repeated_edit(
                                    edit.site,
                                    hook,
                                    container,
                                    keys.as_deref(),
                                ))
                        {
                            found = Some((edit.site, true));
                        } else if self.changes_after_read(
                            edit.site,
                            hook,
                            container,
                            keys.as_deref(),
                        ) {
                            found = Some((edit.site, false));
                        }
                    }
                }
            }
            if let Some((site, inside)) = found {
                let span = self.edit_span(site);
                if reported.insert(source_span(span)) {
                    diagnostics.push(replay_diagnostic(span, inside));
                }
            }
        }
    }

    pub(super) fn function_key(&self, function: NodeId) -> (u32, u32) {
        let span = self.semantic.nodes().get_node(function).kind().span();
        (span.start, span.end)
    }

    /// The expression that writes a plain local or parameter through `reference`, and its owner.
    fn local_write(
        &self,
        node: NodeId,
        reference: &IdentifierReference<'a>,
    ) -> Option<(NodeId, NodeId, SymbolId)> {
        let reference = self
            .semantic
            .scoping()
            .get_reference(reference.reference_id.get()?);
        let symbol = reference.symbol_id().filter(|_| reference.is_write())?;
        let declaration = self.semantic.symbol_declaration(symbol);
        if self.state.contains(&symbol)
            || !matches!(
                declaration.kind(),
                AstKind::VariableDeclarator(_) | AstKind::FormalParameter(_)
            )
        {
            return None;
        }
        let site = self.semantic.nodes().ancestors(node).find(|n| {
            matches!(
                n.kind(),
                AstKind::AssignmentExpression(_)
                    | AstKind::UpdateExpression(_)
                    | AstKind::ForOfStatement(_)
                    | AstKind::ForInStatement(_)
            )
        })?;
        Some((site.id(), owner(self.semantic, declaration.id())?, symbol))
    }

    fn consumed(&self, replay: &Replay, home: NodeId, hook: bool) -> bool {
        replay
            .derived
            .is_none_or(|symbol| self.has_consumer(symbol, home, hook, replay.span.end))
    }

    fn declared_in(&self, replay: &Replay, names: &BTreeSet<SymbolId>) -> bool {
        names.iter().any(|&symbol| {
            let declaration = self.semantic.symbol_declaration(symbol).kind().span();
            replay.span.contains_inclusive(declaration)
        })
    }

    /// The body of `x => expression` is a statement whose value is the result.
    fn returned_by_arrow(&self, statement: NodeId) -> bool {
        let nodes = self.semantic.nodes();
        matches!(nodes.parent_kind(statement), AstKind::FunctionBody(body)
            if matches!(nodes.parent_kind(body.node_id.get()),
                AstKind::ArrowFunctionExpression(f) if f.expression))
    }

    /// Whether a derivation reads what its own previous run wrote at `site`. A plain assignment
    /// does not read its target.
    fn accumulates(
        &self,
        site: NodeId,
        home: NodeId,
        hook: bool,
        names: &BTreeSet<SymbolId>,
    ) -> bool {
        let nodes = self.semantic.nodes();
        let write = nodes.get_node(site).kind().span();
        let writer = owner(self.semantic, site);
        // `count += 1;` alone does not make the result depend on the earlier runs.
        let discarded = |node: NodeId| {
            let mut current = node;
            loop {
                let (_, parent) = outer(self.semantic, current);
                match parent {
                    AstKind::ExpressionStatement(statement) => {
                        return !self.returned_by_arrow(statement.node_id.get());
                    }
                    AstKind::UpdateExpression(_) | AstKind::AssignmentExpression(_)
                        if parent.span().contains_inclusive(write) =>
                    {
                        current = parent.node_id();
                    }
                    _ => return false,
                }
            }
        };
        let reads: Vec<_> = names
            .iter()
            .flat_map(|&symbol| self.semantic.symbol_references(symbol))
            .filter(|reference| reference.is_read())
            .map(|reference| reference.node_id())
            .filter(|&node| !discarded(node) && !self.only_edits(node))
            .collect();
        if reads.is_empty() {
            return false;
        }
        self.replays(site, home).iter().any(|replay| {
            // A derivation can also run the write in a local function that it calls.
            let direct = replay.span.contains_inclusive(write);
            !self.declared_in(replay, names)
                && reads.iter().any(|&node| {
                    if direct {
                        let read = nodes.get_node(node).kind().span();
                        replay.span.contains_inclusive(read)
                    } else {
                        owner(self.semantic, node) == writer
                    }
                })
                && self.consumed(replay, home, hook)
        })
    }

    /// Whether a consumer outside of a derivation reads what each run of the derivation edits.
    fn shows_repeated_edit(
        &self,
        site: NodeId,
        hook: bool,
        container: &Container,
        keys: Option<&[String]>,
    ) -> bool {
        let home = container.home;
        self.replays(site, home).iter().any(|replay| {
            let mut pending = Vec::new();
            !self.declared_in(replay, &container.names)
                && self.consumed(replay, home, hook)
                && (self.reads_contents(container, keys, hook, replay.span.end, None, &mut pending)
                    || self.follow_transfers(home, hook, pending))
        })
    }

    fn changes_after_read(
        &self,
        site: NodeId,
        hook: bool,
        container: &Container,
        keys: Option<&[String]>,
    ) -> bool {
        let home = container.home;
        let Some(last) = self.setup_sites(site, home, None).into_iter().next_back() else {
            return false;
        };
        container
            .names
            .iter()
            .flat_map(|&symbol| self.semantic.symbol_references(symbol))
            .filter(|reference| {
                reference.is_read()
                    && self.observes(reference.node_id(), container.contents, keys)
                    && !self.only_edits(reference.node_id())
            })
            .flat_map(|reference| self.replays(reference.node_id(), home).to_vec())
            .any(|replay| {
                replay.span.end <= last
                    && !self.declared_in(&replay, &container.names)
                    && self.consumed(&replay, home, hook)
            })
    }

    fn stale_edit(
        &self,
        edit: &Edit<'a>,
        symbol: SymbolId,
        container: &Container,
        keys: Option<&[String]>,
        hook: bool,
    ) -> Option<Diagnostic> {
        let home = container.home;
        // `const rows = build(items)` edits the rows while it builds them, and does so again.
        let declaration = self.semantic.symbol_declaration(symbol).kind().span();
        let mut sites = self.setup_sites(edit.site, home, None);
        sites.retain(|&site| !(declaration.start..=declaration.end).contains(&site));
        if sites.is_empty() {
            return None;
        }
        let span = self.edit_span(edit.site);
        let derived = self.rebuilt(symbol, home, edit.site);
        // A value written to a known slot was already followed by `validate_fields`.
        let reactive = !self.writes_slot(edit, container)
            && edit
                .inputs
                .iter()
                .any(|value| !self.setup_sites(edit.site, home, Some(value)).is_empty());
        if !(derived || reactive || self.conditional_write(edit.site, home, symbol)) {
            return None;
        }
        let keys = keys.map(<[String]>::to_vec);
        let first = if keys.is_none() { 1 } else { usize::MAX };
        let pending = sites
            .into_iter()
            .take(first)
            .map(|start| (Storage::Contents(symbol, keys.clone()), start, None))
            .collect();
        self.follow_transfers(home, hook, pending)
            .then(|| edit_diagnostic(span, derived))
    }
}

fn edit_diagnostic(site: Span, derived: bool) -> Diagnostic {
    let message = if derived {
        "This edit changes a derived container during setup. The container is rebuilt when its reactive inputs change, and the edit is not repeated."
    } else {
        "This edit of a plain local container depends on reactive state but runs once during setup. Consumers of the container cannot observe later changes."
    };
    Diagnostic::new(
        DiagnosticCode::new("FICT-R006").expect("diagnostic literal"),
        DiagnosticSeverity::Warning,
        message,
    )
    .with_primary_span(source_span(site))
    .with_guarantee_class(GuaranteeClass::Fallback)
    .with_help("build the finished container in one derived `const` (for example with spread, map, filter or toSorted, or in a function that returns it), or use untrack(() => ...) for an intentional snapshot")
}

fn replay_diagnostic(site: Span, inside: bool) -> Diagnostic {
    let message = if inside {
        "A derived value changes a local declared outside it. Every recomputation starts from the previous result instead of the initial value."
    } else {
        "This changes a value that a derived value already read. A derived value runs when it is first used and again when its inputs change, so it sees the change."
    };
    Diagnostic::new(
        DiagnosticCode::new("FICT-R006").expect("diagnostic literal"),
        DiagnosticSeverity::Warning,
        message,
    )
    .with_primary_span(source_span(site))
    .with_guarantee_class(GuaranteeClass::Fallback)
    .with_help(if inside {
        "declare the accumulator inside the derivation, for example in reduce or in a function that returns the result"
    } else {
        "make every change before the derived value reads it, or give the derived value its own copy"
    })
}
