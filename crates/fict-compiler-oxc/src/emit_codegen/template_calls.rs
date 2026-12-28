//! Prove DOM-only call sites while the source still has binding identities.
//! A template may also be called from foreign content or escape through a
//! VNode. Only remove its namespace fallback if every use is accounted for.
use super::*;
mod forwarded;
mod static_leaf;

type Location = (u32, u32);

#[derive(Default)]
pub(super) struct Plan {
    enabled: bool,
    text_children: BTreeSet<Location>,
    untrack: BTreeSet<BindingId>,
    pub(super) leaf_calls: BTreeSet<Location>,
    pub(super) strings: BTreeSet<Location>,
    pub(super) events: BTreeSet<Location>,
    pub(super) render_calls: BTreeMap<Location, u32>,
    pub(super) render_views: BTreeSet<Location>,
    pub(super) html_roots: BTreeSet<Location>,
    guarded_roots: BTreeSet<Location>,
    pub(super) exports: BTreeMap<String, u32>,
    runtime: Option<String>,
    methods: BTreeMap<&'static str, Method>,
}

fn template_root(
    function: &Function<'_>,
    clones: &BTreeMap<Location, CloneRewrite>,
) -> Option<Location> {
    html_template(function_result(function)?, clones)
}

fn function_result<'p, 'a>(function: &'p Function<'a>) -> Option<&'p Expression<'a>> {
    if function.r#async || function.generator {
        return None;
    }
    block_result(function.body.as_ref()?)
}

fn block_result<'p, 'a>(body: &'p FunctionBody<'a>) -> Option<&'p Expression<'a>> {
    let (last, prefix) = body.statements.split_last()?;
    // No earlier exit, try/finally override or control-flow lowering.
    if !prefix.iter().all(|s| {
        matches!(
            s,
            Statement::VariableDeclaration(_)
                | Statement::FunctionDeclaration(_)
                | Statement::ExpressionStatement(_)
                | Statement::EmptyStatement(_)
        )
    }) {
        return None;
    }
    let Statement::ReturnStatement(ret) = last else {
        return None;
    };
    ret.argument.as_ref()
}

fn expression_result<'p, 'a>(expr: &'p Expression<'a>) -> Option<&'p Expression<'a>> {
    match expr.get_inner_expression() {
        Expression::ArrowFunctionExpression(f) if !f.r#async => {
            if f.expression {
                f.get_expression()
            } else {
                block_result(&f.body)
            }
        }
        // A named expression also has an inner binding that could escape.
        Expression::FunctionExpression(f) if f.id.is_none() => function_result(f),
        _ => None,
    }
}

fn render_root<'p, 'a>(
    stmt: &'p Statement<'a>,
    ids: &SemanticIdentities,
) -> Option<(BindingId, &'p Expression<'a>)> {
    let declaration = match stmt {
        Statement::ExportNamedDeclaration(export) => export.declaration.as_ref()?,
        Statement::ExportDefaultDeclaration(export) => {
            let oxc::ast::ast::ExportDefaultDeclarationKind::FunctionDeclaration(f) =
                &export.declaration
            else {
                return None;
            };
            return Some((
                ids.binding_for_symbol(f.id.as_ref()?.symbol_id.get()?)?,
                function_result(f)?,
            ));
        }
        _ => stmt.as_declaration()?,
    };
    let (id, root) = match declaration {
        Declaration::FunctionDeclaration(f) => (f.id.as_ref()?, function_result(f)?),
        Declaration::VariableDeclaration(d) if d.kind == VariableDeclarationKind::Const => {
            let [item] = d.declarations.as_slice() else {
                return None;
            };
            let id = item.id.get_binding_identifier()?;
            (id, expression_result(item.init.as_ref()?)?)
        }
        _ => return None,
    };
    Some((ids.binding_for_symbol(id.symbol_id.get()?)?, root))
}

fn html_template(
    value: &Expression<'_>,
    clones: &BTreeMap<Location, CloneRewrite>,
) -> Option<Location> {
    let Expression::JSXElement(el) = value.get_inner_expression() else {
        return None;
    };
    let location = (el.span.start, el.span.end);
    let clone = clones.get(&location)?;
    let direct = !matches!(clone.insertion, JsxInsertion::Later | JsxInsertion::Caller);
    (clone.namespace == DomNamespace::Html && direct).then_some(location)
}

impl Plan {
    // Both branches of a polymorphic root retain their namespace semantics.
    // Within its template arm the node is just as fresh as in a closed root.
    pub(super) fn fresh_template(&self, span: Span) -> bool {
        let root = (span.start, span.end);
        self.html_roots.contains(&root) || self.guarded_roots.contains(&root)
    }

    // The keyed helper supplies the fixed namespace before calling an
    // isolated renderer. A custom map can invoke the callback elsewhere.
    pub(super) fn template_row(
        &mut self,
        callback: &ArrowFunctionExpression<'_>,
        value: &Expression<'_>,
        clones: &BTreeMap<Location, CloneRewrite>,
    ) -> bool {
        if self.enabled
            && !callback.r#async
            && (callback.expression
                || matches!(
                    callback.body.statements.as_slice(),
                    [Statement::ReturnStatement(_)]
                        | [
                            Statement::VariableDeclaration(_),
                            Statement::ReturnStatement(_)
                        ]
                ))
            && let Some(location) = html_template(value, clones)
        {
            self.html_roots.insert(location);
            return true;
        }
        false
    }
}

struct Renders<'s> {
    ids: &'s SemanticIdentities,
    components: &'s BTreeMap<Location, ComponentRewrite>,
    imports: BTreeSet<BindingId>,
    calls: BTreeMap<BindingId, Vec<(Location, Location)>>,
}
impl Renders<'_> {
    // Both standalone and forwarded components receive fresh props. Merged
    // sources and keyed invocations need the general props adapter.
    fn component(&self, element: &JSXElement<'_>) -> Option<BindingId> {
        let JSXElementName::IdentifierReference(id) = &element.opening_element.name else {
            return None;
        };
        if element.closing_element.is_some() {
            return None;
        }
        if element.opening_element.attributes.is_empty() {
            return self.ids.binding_for_reference(id);
        }
        let call = self
            .components
            .get(&(element.span.start, element.span.end))?;
        if call.merge_helper.is_some()
            || !call.children.is_empty()
            || !call.props.iter().all(|p| {
                matches!(p, ComponentProp::Named { name, .. }
                    if !matches!(name.as_str(), "key" | "ref" | "children" | "__proto__")
                    && !name.starts_with("__fict"))
            })
        {
            return None;
        }
        self.ids.binding_for_reference(id)
    }

    fn target(&self, call: &CallExpression<'_>) -> Option<(BindingId, Location)> {
        let Expression::Identifier(id) = &call.callee else {
            return None;
        };
        if call.optional || !self.imports.contains(&self.ids.binding_for_reference(id)?) {
            return None;
        }
        let [Argument::ArrowFunctionExpression(view), container] = call.arguments.as_slice() else {
            return None;
        };
        if matches!(container, Argument::SpreadElement(_))
            || view.r#async
            || !view.params.items.is_empty()
            || view.params.rest.is_some()
        {
            return None;
        }
        let Expression::JSXElement(element) = view.get_expression()?.get_inner_expression() else {
            return None;
        };
        Some((
            self.component(element)?,
            (element.span.start, element.span.end),
        ))
    }
}

impl<'a> Visit<'a> for Renders<'_> {
    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if let Some((target, view)) = self.target(call) {
            self.calls
                .entry(target)
                .or_default()
                .push(((call.span.start, call.span.end), view));
        }
        walk::walk_call_expression(self, call);
    }
}

pub(super) fn analyze(
    program: &Program<'_>,
    ids: &SemanticIdentities,
    emit: &EmitProgram,
    components: &BTreeMap<Location, ComponentRewrite>,
    clones: &BTreeMap<Location, CloneRewrite>,
    text: jsx_derived_inline::TextProofs,
    links: &crate::OxcTemplateLinks,
) -> Plan {
    let mut plan = Plan::default();
    if (clones.is_empty() && links.imports.is_empty()) || ids.has_reserved_name("eval") {
        return plan;
    }
    plan.enabled = true;
    plan.text_children = text.children;
    let source = match emit.runtime_family {
        fict_emit::RuntimeFamily::Fict => "fict",
        fict_emit::RuntimeFamily::Runtime => "@fictjs/runtime",
    };
    let mut renders = Renders {
        ids,
        components,
        imports: BTreeSet::new(),
        calls: BTreeMap::new(),
    };
    for stmt in &program.body {
        if let Statement::ImportDeclaration(import) = stmt
            && import.source.value == source
            && import.import_kind != ImportOrExportKind::Type
            && let Some(specifiers) = &import.specifiers
        {
            for specifier in specifiers {
                if let ImportDeclarationSpecifier::ImportSpecifier(specifier) = specifier
                    && specifier.import_kind != ImportOrExportKind::Type
                    && let Some(binding) = specifier
                        .local
                        .symbol_id
                        .get()
                        .and_then(|id| ids.binding_for_symbol(id))
                {
                    match specifier.imported.name().as_str() {
                        "render" => {
                            renders.imports.insert(binding);
                        }
                        "untrack" => {
                            plan.untrack.insert(binding);
                        }
                        _ => {}
                    }
                }
            }
        }
    }
    if renders.imports.is_empty() && links.exports.is_empty() && !links.default_expression {
        return plan;
    }
    if !renders.imports.is_empty() {
        renders.visit_program(program);
    }
    let uses = ids.reference_counts();
    let writes = ids.written_bindings();
    let mut local = BTreeMap::new();
    let mut parents = BTreeMap::<_, Vec<_>>::new();
    let mut default_child = None;
    let mut proven: Vec<_> = links
        .imports
        .iter()
        .map(|(&id, &depth)| (id, depth, None))
        .collect();
    for stmt in &program.body {
        if links.default_expression
            && let Statement::ExportDefaultDeclaration(export) = stmt
        {
            let root = match &export.declaration {
                oxc::ast::ast::ExportDefaultDeclarationKind::FunctionDeclaration(f)
                    if f.id.is_none() =>
                {
                    function_result(f)
                }
                value => value.as_expression().and_then(expression_result),
            };
            if let Some(value) = root {
                if let Some(root) = html_template(value, clones) {
                    plan.exports.insert("default".to_owned(), 0);
                    plan.guarded_roots.insert(root);
                } else if let Expression::JSXElement(el) = value.get_inner_expression() {
                    default_child = renders.component(el);
                }
            }
            continue;
        }
        let Some((binding, result)) = render_root(stmt, ids) else {
            continue;
        };
        if writes.contains(&binding) {
            continue;
        }
        let closed = !links.exports.contains_key(&binding) && stmt.as_declaration().is_some();
        let root = html_template(result, clones);
        let Expression::JSXElement(el) = result.get_inner_expression() else {
            continue;
        };
        if closed && !renders.calls.is_empty() {
            local.insert(binding, (el.as_ref(), root));
        }
        if root.is_some() {
            proven.push((binding, 0, root));
        } else if let Some(child) = renders.component(el) {
            parents.entry(child).or_default().push(binding);
        }
    }
    // Each declaration has a single result. Walk back from verified templates
    // once per edge. Cycles without an endpoint never enter the worklist.
    while let Some((binding, depth, leaf)) = proven.pop() {
        if let Some(calls) = renders.calls.get(&binding) {
            plan.mount(calls, depth);
            plan.guarded_roots.extend(leaf);
        }
        // A published contract must end in this module. Imported proofs may
        // specialize a mount but cannot certify another module's exports.
        if let Some(root) = leaf {
            if let Some(names) = links.exports.get(&binding) {
                plan.exports
                    .extend(names.iter().cloned().map(|name| (name, depth)));
                plan.guarded_roots.insert(root);
            }
            if default_child == Some(binding) {
                plan.exports.insert("default".to_owned(), depth + 1);
                plan.guarded_roots.insert(root);
            }
        }
        if let Some(callers) = parents.remove(&binding)
            && let Some(next) = depth.checked_add(1)
        {
            proven.extend(callers.into_iter().map(|caller| (caller, next, leaf)));
        }
    }
    forwarded::extend(
        &mut plan,
        &renders,
        &uses,
        &local,
        &links.imports,
        emit,
        &text.bindings,
    );
    static_leaf::extend(&mut plan, &uses, program, ids, components, clones);
    plan
}

struct Method {
    local: String,
    available: String,
}

impl Plan {
    fn mount(&mut self, calls: &[(Location, Location)], depth: u32) {
        for &(call, view) in calls {
            self.render_calls.insert(call, depth);
            self.render_views.insert(view);
        }
    }

    // Static namespace member reads of optional exports are a link error in
    // strict bundlers. Destructure only the requested helpers and probe each
    // one with `in`, so a v1 runtime can still take the original call.
    pub(super) fn append_imports(&self, source: &mut String, emit: &EmitProgram) {
        let Some(runtime) = self.runtime.as_ref() else {
            return;
        };
        let module = RuntimeHelper::Template
            .spec()
            .module_request(emit.runtime_family);
        source.push_str(&format!("import * as {runtime} from {module:?};\n"));
        for (name, Method { local, available }) in &self.methods {
            source.push_str(&format!("const {{ {name}: {local} }} = {runtime};\nconst {available} = {name:?} in {runtime};\n"));
        }
    }
}

impl<'a> AstRewriter<'a, '_> {
    // A direct return already has the correct exit point. Keep the block
    // scope of the generated locals, but skip building a function for it.
    // Only block_iife uses the entire proven JSX span for both call and
    // arrow. An authored call, namespace fallback or await must stay intact.
    pub(super) fn inline_template_return(&self, statements: &mut [Statement<'a>]) {
        let Some(last) = statements.last_mut() else {
            return;
        };
        let Statement::ReturnStatement(ret) = last else {
            return;
        };
        let return_span = ret.span;
        let Some(Expression::CallExpression(call)) = ret
            .argument
            .as_mut()
            .map(Expression::get_inner_expression_mut)
        else {
            return;
        };
        let span = call.span;
        let location = (span.start, span.end);
        if !self.template_calls.html_roots.contains(&location)
            || !self.matched_clones.contains(&location)
            || call.optional
            || !call.arguments.is_empty()
        {
            return;
        }
        let Expression::ArrowFunctionExpression(arrow) = &mut call.callee else {
            return;
        };
        if arrow.span != span || arrow.r#async || arrow.expression {
            return;
        }
        *last = Statement::new_block_statement(
            return_span,
            arrow.body.statements.take_in(&self.allocator),
            &AstBuilder::new(self.allocator),
        );
    }

    // After list lowering, `untrack(() => row)` reads as `untrack(() =>
    // row())`. The imported helper calls its argument synchronously with
    // no receiver or arguments. Pass the accessor directly to avoid keeping
    // it in the closure environment shared by row handlers.
    pub(super) fn forward_snapshot(&self, call: &mut CallExpression<'a>) {
        if self.template_calls.untrack.is_empty()
            || self.active_list_reads.is_empty()
            || call.optional
        {
            return;
        }
        let Expression::Identifier(callee) = &call.callee else {
            return;
        };
        if !self
            .semantic_identities
            .binding_for_reference(callee)
            .is_some_and(|b| self.template_calls.untrack.contains(&b))
        {
            return;
        }
        let [Argument::ArrowFunctionExpression(getter)] = call.arguments.as_slice() else {
            return;
        };
        if getter.r#async
            || !getter.params.items.is_empty()
            || getter.params.rest.is_some()
            || !getter.expression
        {
            return;
        }
        if let Some(Expression::CallExpression(read)) = getter.get_expression()
            && !read.optional
            && read.arguments.is_empty()
            && let Expression::Identifier(id) = &read.callee
            && self
                .active_list_reads
                .contains(&(id.span.start, id.span.end))
            && read.span == id.span
        {
            let builder = AstBuilder::new(self.allocator);
            call.arguments[0] =
                Argument::from(Expression::new_identifier(id.span, id.name, &builder));
        }
    }

    // Only the synchronous initializer can consume a snapshot. A getter
    // retained by a handler must see later values even inside untrack.
    pub(super) fn specialize_snapshot_item(
        &mut self,
        render: &mut Expression<'a>,
        reads: &[SourceSpan],
        needs_index: bool,
        callee: &mut Expression<'a>,
    ) -> bool {
        let [read] = reads else {
            return false;
        };
        let Expression::ArrowFunctionExpression(callback) = render else {
            return false;
        };
        let Some(Statement::VariableDeclaration(decl)) = callback.body.statements.first_mut()
        else {
            return false;
        };
        let Some(init) = decl.declarations.first_mut().and_then(|d| d.init.as_mut()) else {
            return false;
        };
        let Expression::CallExpression(call) = init else {
            return false;
        };
        let (Expression::Identifier(untrack), [Argument::Identifier(item)]) =
            (&call.callee, call.arguments.as_slice())
        else {
            return false;
        };
        if call.optional
            || read.start() != item.span.start
            || read.end() != item.span.end
            || !self
                .semantic_identities
                .binding_for_reference(untrack)
                .is_some_and(|b| self.template_calls.untrack.contains(&b))
        {
            return false;
        }
        // The captured value itself may be callable. Use the same namespace
        // probe to choose both the renderer ABI and the initializer. Runtimes
        // with only accessor support must still perform the untracked read.
        if !needs_index {
            let raw = self.local_ref(item.span, item.name.as_str());
            let fallback = callee.take_in(&self.allocator);
            *callee = self.template_method("__fictSnapshotList", fallback);
            let method = &self.template_calls.methods["__fictSnapshotList"];
            let span = init.span();
            *init = Expression::new_conditional_expression(
                span,
                self.local_ref(span, &method.available),
                raw,
                init.take_in(&self.allocator),
                &AstBuilder::new(self.allocator),
            );
        }
        true
    }

    pub(super) fn insertion_helpers(
        &mut self,
        location: Location,
        namespace: DomNamespace,
        has_marker: bool,
        insert: Expression<'a>,
        create: Expression<'a>,
    ) -> (Expression<'a>, Expression<'a>) {
        if self.template_calls.leaf_calls.contains(&location) {
            return (
                self.template_method("__fictInsertTemplate", insert),
                self.template_method("__fictCreateTemplate", create),
            );
        }
        let name = if self.template_calls.strings.contains(&location) {
            "__fictInsertTemplate"
        } else if has_marker
            && namespace == DomNamespace::Html
            && self.template_calls.text_children.contains(&location)
        {
            "__fictInsertScalar"
        } else {
            return (insert, create);
        };
        // Legacy insert needs its materializer even for primitive text:
        // the callback also selects strict hydration of the server range.
        let callee = self.template_method(name, insert);
        let span = create.span();
        let fallback = Expression::new_conditional_expression(
            span,
            self.local_ref(span, &self.template_calls.methods[name].available),
            self.void_zero(span),
            create,
            &AstBuilder::new(self.allocator),
        );
        (callee, fallback)
    }

    // Keep the complete v1 call, including the original closure and argument
    // count. Only the selected runtime should construct a reader.
    pub(super) fn template_call(
        &mut self,
        name: &'static str,
        args: ArenaVec<'a, Argument<'a>>,
        fallback: Expression<'a>,
    ) -> Expression<'a> {
        let span = fallback.span();
        let Expression::ConditionalExpression(mut choice) = self.template_method(name, fallback)
        else {
            unreachable!()
        };
        choice.consequent = Expression::new_call_expression(
            span,
            choice.consequent.take_in(&self.allocator),
            NONE,
            args,
            false,
            &AstBuilder::new(self.allocator),
        );
        Expression::ConditionalExpression(choice)
    }

    // Only option-free, delegated events reach this point. A function literal
    // on a fresh template needs neither a getter nor a native listener index.
    pub(super) fn template_event(
        &mut self,
        mut fallback: Expression<'a>,
        location: Location,
        function_like: bool,
    ) -> Expression<'a> {
        let Expression::CallExpression(call) = &mut fallback else {
            return fallback;
        };
        if function_like {
            // Leave row calls intact for the subsequent snapshot-reader pass.
            // Replacing the callee here would allocate a closure per row.
            if self.list_render_depth == 0 && self.template_calls.fresh_template(call.span) {
                call.callee = self
                    .template_method("__fictDelegateEvent", call.callee.take_in(&self.allocator));
            }
            return fallback;
        }
        // A closed prop read already has a compiler-generated getter.
        if !self.template_calls.events.contains(&location) {
            return fallback;
        }
        let [
            element,
            event,
            Argument::CallExpression(marker),
            Argument::BooleanLiteral(delegated),
        ] = call.arguments.as_slice()
        else {
            return fallback;
        };
        let [getter @ Argument::ArrowFunctionExpression(_)] = marker.arguments.as_slice() else {
            return fallback;
        };
        if !delegated.value
            || !matches!(&marker.callee, Expression::Identifier(id)
            if Some(id.name.as_str()) == self.active_vnode_reactive_local.as_deref())
        {
            return fallback;
        }
        let args = ArenaVec::from_array_in(
            [
                element.clone_in(self.allocator),
                event.clone_in(self.allocator),
                getter.clone_in(self.allocator),
            ],
            &self.allocator,
        );
        self.template_call("__fictTemplateEvent", args, fallback)
    }

    pub(super) fn template_method(
        &mut self,
        name: &'static str,
        fallback: Expression<'a>,
    ) -> Expression<'a> {
        let mut reserve = |mut local: String| {
            while self.semantic_identities.has_reserved_name(&local)
                || !self.generated_names.insert(local.clone())
            {
                local.push('_')
            }
            local
        };
        self.template_calls
            .runtime
            .get_or_insert_with(|| reserve("__fictTemplates".to_owned()));
        let method = self
            .template_calls
            .methods
            .entry(name)
            .or_insert_with(|| Method {
                local: reserve(name.to_owned()),
                available: reserve(format!("{name}Available")),
            });
        let builder = AstBuilder::new(self.allocator);
        let span = fallback.span();
        let reference =
            |name: &str| Expression::new_identifier(span, self.allocator.alloc_str(name), &builder);
        Expression::new_conditional_expression(
            span,
            reference(&method.available),
            reference(&method.local),
            fallback,
            &builder,
        )
    }
}

// Unknown children still receive the namespace-aware materializer.
pub(super) fn insertion_create_callback<'a>(
    allocator: &'a Allocator,
    helper: &str,
    namespace: DomNamespace,
    parent: &str,
    span: Span,
) -> Expression<'a> {
    let builder = AstBuilder::new(allocator);
    if namespace == DomNamespace::Html {
        return Expression::new_identifier(span, allocator.alloc_str(helper), &builder);
    }
    let parameter = allocator.alloc_str("__fict_child");
    let callee = Expression::new_identifier(span, allocator.alloc_str(helper), &builder);
    let child = Expression::new_identifier(span, parameter, &builder);
    let mut arguments = ArenaVec::new_in(&allocator);
    arguments.push(Argument::from(child));
    if namespace == DomNamespace::Parent {
        arguments.push(Argument::from(Expression::new_identifier(
            span,
            allocator.alloc_str(parent),
            &builder,
        )));
    } else {
        let namespace = match namespace {
            DomNamespace::Svg => "svg",
            DomNamespace::MathMl => "mathml",
            DomNamespace::MathMlTextIntegration => "mathmlTextIntegration",
            DomNamespace::MathMlAnnotationXml => "mathmlAnnotationXml",
            DomNamespace::Html | DomNamespace::Parent => unreachable!(),
        };
        arguments.push(Argument::from(Expression::new_string_literal(
            span, namespace, None, &builder,
        )));
    }
    let body = Expression::new_call_expression(span, callee, NONE, arguments, false, &builder);
    expression_arrow(allocator, parameter, body, span)
}
