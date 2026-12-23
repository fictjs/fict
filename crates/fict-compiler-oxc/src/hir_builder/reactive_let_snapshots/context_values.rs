//! Values that setup takes out of a context.
//!
//! `const cart = useContext(Cart); const total = cart.total();` runs a function of the value once.
//! A Provider renders its children again when it gets another value. State that only a function or
//! getter of the value reads does not change the value, so setup keeps a one-time snapshot.
use super::*;
use hook_results::alternatives;
use literal_members::{
    base, binding_path, callable, lookup, origin, results_of, stored, uses_this,
};
use oxc::ast::ast::{JSXAttributeValue, JSXElementName, JSXOpeningElement};

/// The expression or import that creates a context, and the keys that select it there.
pub(super) type Context = (NodeId, Vec<String>);

/// The values that the Providers of this file give to each context.
pub(super) type ContextValues<'a> = BTreeMap<Context, Vec<&'a Expression<'a>>>;

/// A member of a context, by its keys in reverse order, and whether the read runs its getter.
pub(super) type ContextMember = (Context, Vec<String>, bool);

impl<'a> LetSnapshots<'_, 'a> {
    /// Whether `call` is `useContext(...)`, and running the member `keys` of a value that this
    /// file gives to that context may read state which does not change the value. Keys are stored
    /// in reverse order.
    pub(super) fn provided_member_may_read(
        &self,
        call: &CallExpression<'a>,
        keys: &[String],
        kind: PropertyKind,
    ) -> bool {
        let scoping = self.semantic.scoping();
        let context = call.arguments.first().and_then(Argument::as_expression);
        let Some(context) = context
            .filter(|_| {
                self.imports
                    .is_context_read(scoping, self.aliases, &call.callee)
            })
            .and_then(|context| self.context(context, Vec::new()))
        else {
            return false;
        };
        let member = (context, keys.to_vec(), kind == PropertyKind::Get);
        let answers = &self.answers().context_members;
        if let Some(&known) = answers.borrow().get(&member) {
            return known;
        }
        // A Provider that passes the value of another one on adds nothing to it.
        answers.borrow_mut().insert(member.clone(), false);
        let reads = self.provided_values(&member.0).into_iter().any(|value| {
            let (values, inputs) = self.created_values(value);
            values.into_iter().flat_map(alternatives).any(|value| {
                self.member_may_read_state(value, keys, kind, &inputs) == Some(true)
                    || self.primitive_may_read(value, keys, kind)
            })
        });
        answers.borrow_mut().insert(member, reads);
        reads
    }

    fn context(&self, context: &Expression<'a>, mut keys: Vec<String>) -> Option<Context> {
        let source = base(self.semantic, context, &mut keys, &mut BTreeMap::new())?;
        let node = match source {
            Expression::Identifier(id) => {
                let symbol = identifier_symbol(self.semantic.scoping(), id)?;
                self.semantic.symbol_declaration(symbol).id()
            }
            source => source.node_id(),
        };
        Some((node, keys))
    }

    /// The context `C` of an element `<C.Provider>`, or of another name for that component.
    fn context_of_provider(&self, name: &JSXElementName<'a>) -> Option<Context> {
        let (root, mut keys) = match raw_jsx_name(self.semantic.scoping(), name) {
            RawJsxName::Component(root) => (root, Vec::new()),
            RawJsxName::Member { root, properties } => (root, properties),
            _ => return None,
        };
        keys.reverse();
        let declaration = self.semantic.symbol_declaration(root);
        let (node, mut keys) = match declaration.kind() {
            AstKind::VariableDeclarator(declarator) => {
                keys.extend(binding_path(&declarator.id, root)?.into_iter().rev());
                self.context(declarator.init.as_ref()?, keys)?
            }
            _ => (declaration.id(), keys),
        };
        (keys.first()? == "Provider").then(|| (node, keys.split_off(1)))
    }

    /// The values that Providers give to `context`, and its default value.
    fn provided_values(&self, context: &Context) -> Vec<&'a Expression<'a>> {
        let nodes = self.semantic.nodes();
        let provided = self.contexts.get_or_init(|| {
            let mut values = ContextValues::new();
            for node in nodes.iter() {
                if let AstKind::JSXOpeningElement(element) = node.kind()
                    && let Some(context) = self.context_of_provider(&element.name)
                    && let Some(value) = provided_value(element)
                {
                    values.entry(context).or_default().push(value);
                }
            }
            values
        });
        let default = match nodes.kind(context.0) {
            AstKind::CallExpression(create) => create.arguments.first(),
            _ => None,
        };
        let provided = provided.get(context).map_or(&[][..], Vec::as_slice);
        provided
            .iter()
            .copied()
            .chain(default.and_then(Argument::as_expression))
            .collect()
    }

    /// What `value` can be, and the state that the component or memo reads to create it. Every
    /// change of that state changes the value, too.
    fn created_values(
        &self,
        value: &'a Expression<'a>,
    ) -> (Vec<&'a Expression<'a>>, BTreeSet<SymbolId>) {
        if let Expression::CallExpression(memo) = stored(self.semantic, value)
            && self.tracked_calls.contains(&source_span(memo.span))
            && let Some(callback) = memo.arguments.first().and_then(Argument::as_expression)
            && let Some(callback) = callable(self.semantic, callback)
        {
            let inputs =
                implicit_reads::body_reads(self.semantic, self.aliases, &self.roots, callback);
            return (results_of(callback), inputs);
        }
        let source = base(self.semantic, value, &mut Vec::new(), &mut BTreeMap::new());
        (vec![value], self.reads(source.unwrap_or(value)))
    }

    fn reads(&self, value: &Expression<'a>) -> BTreeSet<SymbolId> {
        implicit_reads::lexical_reads(self.semantic, self.aliases, &self.roots, value, true)
    }

    /// Whether every change of `symbol` comes with a change of one of the `inputs`.
    pub(super) fn changes_with(
        &self,
        symbol: SymbolId,
        inputs: &mut BTreeSet<SymbolId>,
        open: &mut BTreeSet<SymbolId>,
    ) -> bool {
        if inputs.is_empty() || inputs.contains(&symbol) {
            return !inputs.is_empty();
        }
        let AstKind::VariableDeclarator(declarator) =
            self.semantic.symbol_declaration(symbol).kind()
        else {
            return false;
        };
        let Some(init) = declarator
            .init
            .as_ref()
            .filter(|_| !self.state.contains(&symbol) && open.insert(symbol))
        else {
            return false;
        };
        let reads = self.reads(init);
        let follows = !reads.is_empty()
            && reads
                .into_iter()
                .all(|read| self.changes_with(read, inputs, open));
        if follows {
            inputs.insert(symbol);
        }
        follows
    }

    /// Whether the member comes from a `$store`, or is an accessor such as `createSignal(0)`.
    /// Methods of a store only read it when they run.
    pub(super) fn primitive_may_read(
        &self,
        value: &'a Expression<'a>,
        keys: &[String],
        kind: PropertyKind,
    ) -> bool {
        let mut keys = keys.to_vec();
        let Some(Expression::CallExpression(create)) = origin(self.semantic, value, &mut keys)
        else {
            return false;
        };
        let scoping = self.semantic.scoping();
        let Some((_, name)) = self
            .imports
            .resolve(scoping, self.aliases, &create.callee)
            .filter(|(source, _)| is_fict_runtime_source(source))
        else {
            return false;
        };
        match name.as_str() {
            "createSignal" | "signal" | "createMemo" | "createAsyncMemo" | "useContextAccessor" => {
                keys.is_empty() && kind == PropertyKind::Init
            }
            "$store" if !keys.is_empty() => {
                let state = create.arguments.first().and_then(Argument::as_expression);
                let method = state
                    .and_then(|state| lookup(self.semantic, state, keys, PropertyKind::Init, false))
                    .and_then(|slot| callable(self.semantic, slot));
                match method {
                    Some(method) => kind == PropertyKind::Init && uses_this(method),
                    None => kind == PropertyKind::Get,
                }
            }
            _ => false,
        }
    }
}

fn provided_value<'a>(element: &'a JSXOpeningElement<'a>) -> Option<&'a Expression<'a>> {
    element.attributes.iter().find_map(|attribute| {
        let attribute = attribute.as_attribute()?;
        let JSXAttributeName::Identifier(name) = &attribute.name else {
            return None;
        };
        match &attribute.value {
            Some(JSXAttributeValue::ExpressionContainer(value)) if name.name == "value" => {
                value.expression.as_expression()
            }
            _ => None,
        }
    })
}
