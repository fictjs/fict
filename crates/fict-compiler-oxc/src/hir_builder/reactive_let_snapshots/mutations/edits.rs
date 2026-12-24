//! Finds the expressions that edit a container, and what kind of container an expression creates.
use super::*;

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
    pub(in super::super) fn global_constructor(&self, new: &NewExpression<'a>) -> Option<String> {
        let path = static_alias_source_path(self.semantic.scoping(), &new.callee)?;
        let resolved = self.aliases.resolve(&path);
        match resolved.root {
            StaticAliasRoot::UnresolvedGlobal(name) if resolved.properties.is_empty() => Some(name),
            _ => None,
        }
    }

    /// Whether `value` creates an array, a plain object or a standard collection.
    pub(in super::super) fn creates_container(&self, value: &Expression<'a>) -> bool {
        self.contents(value)
            .is_some_and(|contents| !matches!(contents, Contents::Opaque | Contents::Instance))
    }

    /// Whether `value` creates an array or a standard collection, whose methods are known.
    pub(in super::super) fn has_known_methods(&self, value: &Expression<'a>) -> bool {
        matches!(
            self.contents(value),
            Some(Contents::Array | Contents::Collection(_))
        )
    }

    /// The container kind of an expression that creates new storage each time it runs.
    pub(super) fn contents(&self, value: &Expression<'a>) -> Option<Contents> {
        match stored(self.semantic, value) {
            Expression::ObjectExpression(_) => Some(Contents::Object),
            Expression::ArrayExpression(_) => Some(Contents::Array),
            Expression::NewExpression(new) => Some(match self.global_constructor(new) {
                Some(name) => constructed(&name),
                None => match self.constructor(new) {
                    Some(class) if class.super_class.is_none() => Contents::Instance,
                    _ => Contents::Opaque,
                },
            }),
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
    pub(super) fn receiver_root(
        &self,
        mut value: &'a Expression<'a>,
    ) -> Option<(SymbolId, Option<String>)> {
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
    pub(in super::super) fn edit(&self, node: NodeId) -> Option<&Edit<'a>> {
        self.edits().get(&node)
    }

    pub(in super::super) fn edits(&self) -> &BTreeMap<NodeId, Edit<'a>> {
        self.edits.get_or_init(|| {
            let nodes = self.semantic.nodes().iter();
            nodes
                .filter_map(|node| Some((node.id(), self.find_edit(node.id())?)))
                .collect()
        })
    }

    /// Resolve immutable aliases of an intact built-in prototype method. A local
    /// function called `push` alone says nothing about what its receiver does.
    fn prototype_writer(&self, target: &Expression<'a>) -> Option<Method> {
        let scoping = self.semantic.scoping();
        let target = stored(self.semantic, target);
        let path = if let Some(member) = target.get_member_expr() {
            static_alias_source_path(scoping, member.object())?
                .with_property(literal_members::member_key(self.semantic, member)?)
        } else {
            static_alias_source_path(scoping, target)?
        };
        let resolved = self.aliases.resolve(&path);
        let (StaticAliasRoot::UnresolvedGlobal(global), [prototype, name]) =
            (resolved.root, resolved.properties.as_slice())
        else {
            return None;
        };
        if prototype != "prototype" || !self.aliases.path_is_intact(&path) {
            return None;
        }
        let changes = match constructed(&global) {
            Contents::Array => fict_hir::is_mutating_array_method(name),
            Contents::Collection(edits) => edits(name),
            _ => false,
        };
        changes.then(|| match global.as_str() {
            "Date" | "DataView" => Method::BuiltinSetter,
            _ => Method::Own(name.clone()),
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
                let global = global_method(self.semantic, self.aliases, c);
                if let Some((global, method)) = &global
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
                        keys: self.written_keys(c, method),
                        inputs: inputs(1),
                        method: Some(Method::Global),
                    });
                }
                // Reflect.apply(target, receiver, args) passes its receiver second.
                if matches!(&global, Some((g, m)) if g == "Reflect" && m == "apply")
                    && let Some(method) =
                        self.prototype_writer(c.arguments.first()?.as_expression()?)
                {
                    return Some(Edit {
                        site: node,
                        receiver: c.arguments.get(1)?.as_expression()?,
                        keys: None,
                        inputs: inputs(2),
                        method: Some(method),
                    });
                }
                let borrowed = |target: &Expression<'a>| {
                    self.prototype_writer(target).or_else(|| {
                        let name = target.get_member_expr()?.static_property_name()?;
                        may_edit(name).then(|| Method::Own(name.to_owned()))
                    })
                };
                // `const push = list.push.bind(list); push(n)`
                if let Expression::CallExpression(bound) = stored(self.semantic, &c.callee)
                    && let Some(bind) = bound.callee.get_member_expr()
                    && bind.static_property_name() == Some("bind")
                    && let Some(method) = borrowed(bind.object())
                {
                    return Some(Edit {
                        site: node,
                        receiver: bound.arguments.first()?.as_expression()?,
                        keys: None,
                        inputs: inputs(0),
                        method: Some(method),
                    });
                }
                let member = c.callee.get_member_expr()?;
                let method = literal_members::member_key(self.semantic, member).unwrap_or_default();
                // `Array.prototype.push.call(list, n)`
                if matches!(method.as_str(), "call" | "apply")
                    && let Some(method) = borrowed(member.object())
                {
                    return Some(Edit {
                        site: node,
                        receiver: c.arguments.first()?.as_expression()?,
                        keys: None,
                        inputs: inputs(1),
                        method: Some(method),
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
}
