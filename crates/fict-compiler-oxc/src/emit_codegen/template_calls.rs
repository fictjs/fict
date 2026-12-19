//! Prove DOM-only call sites while the source still has binding identities.
//! A template may also be called from foreign content or escape through a
//! VNode. Only remove its namespace fallback if every use is accounted for.
use super::*;
mod static_leaf;

type Location = (u32, u32);

#[derive(Default)]
pub(super) struct Plan {
    enabled: bool,
    pub(super) leaf_calls: BTreeSet<Location>,
    pub(super) texts: BTreeSet<Location>,
    pub(super) render_calls: BTreeSet<Location>,
    pub(super) html_roots: BTreeSet<Location>,
    pub(super) runtime: Option<String>,
}

fn template_root(
    function: &Function<'_>,
    clones: &BTreeMap<Location, CloneRewrite>,
) -> Option<Location> {
    if function.r#async || function.generator {
        return None;
    }
    let (last, prefix) = function.body.as_ref()?.statements.split_last()?;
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
    html_template(ret.argument.as_ref()?, clones)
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
    (clone.namespace == DomNamespace::Html && clone.before_insertion != Some(true))
        .then_some(location)
}

impl Plan {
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
    imports: BTreeSet<BindingId>,
    calls: BTreeMap<BindingId, Vec<Location>>,
}
impl Renders<'_> {
    fn target(&self, call: &CallExpression<'_>) -> Option<BindingId> {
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
        if element.closing_element.is_some() || !element.opening_element.attributes.is_empty() {
            return None;
        }
        let JSXElementName::IdentifierReference(component) = &element.opening_element.name else {
            return None;
        };
        self.ids.binding_for_reference(component)
    }
}

impl<'a> Visit<'a> for Renders<'_> {
    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if let Some(target) = self.target(call) {
            self.calls
                .entry(target)
                .or_default()
                .push((call.span.start, call.span.end));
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
) -> Plan {
    let mut plan = Plan::default();
    if clones.is_empty() || ids.has_reserved_name("eval") {
        return plan;
    }
    plan.enabled = true;
    let source = match emit.runtime_family {
        fict_emit::RuntimeFamily::Fict => "fict",
        fict_emit::RuntimeFamily::Runtime => "@fictjs/runtime",
    };
    let mut renders = Renders {
        ids,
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
                    && specifier.imported.name() == "render"
                    && let Some(binding) = specifier
                        .local
                        .symbol_id
                        .get()
                        .and_then(|id| ids.binding_for_symbol(id))
                {
                    renders.imports.insert(binding);
                }
            }
        }
    }
    if renders.imports.is_empty() {
        return plan;
    }
    renders.visit_program(program);
    let uses = ids.reference_counts();
    for stmt in &program.body {
        if let Statement::FunctionDeclaration(f) = stmt
            && let Some(binding) =
                f.id.as_ref()
                    .and_then(|id| id.symbol_id.get())
                    .and_then(|id| ids.binding_for_symbol(id))
            && let Some(calls) = renders.calls.get(&binding)
            && uses.get(&binding) == Some(&calls.len())
            && let Some(root) = template_root(f, clones)
        {
            plan.render_calls.extend(calls);
            plan.html_roots.insert(root);
        }
    }
    static_leaf::extend(&mut plan, &uses, program, ids, components, clones);
    plan
}

impl<'a> AstRewriter<'a, '_> {
    // The namespace lookup is optional. A v1 runtime without a template
    // capability must still link and run the original helper call.
    pub(super) fn template_method(
        &mut self,
        name: &'static str,
        fallback: Expression<'a>,
    ) -> Expression<'a> {
        let local = self.template_calls.runtime.get_or_insert_with(|| {
            let mut name = "__fictTemplates".to_owned();
            while self.semantic_identities.has_reserved_name(&name)
                || !self.generated_names.insert(name.clone())
            {
                name.push('_')
            }
            name
        });
        let builder = AstBuilder::new(self.allocator);
        let span = fallback.span();
        let property = |key: &'static str| {
            Expression::new_static_member_expression(
                span,
                Expression::new_identifier(span, self.allocator.alloc_str(local), &builder),
                IdentifierName::new(span, key, &builder),
                false,
                &builder,
            )
        };
        let available = Expression::new_binary_expression(
            span,
            property("__fictTemplateVersion"),
            OxcBinaryOperator::StrictEquality,
            Expression::new_numeric_literal(span, 1., None, NumberBase::Decimal, &builder),
            &builder,
        );
        Expression::new_conditional_expression(span, available, property(name), fallback, &builder)
    }
}
