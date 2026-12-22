//! Setup code that runs a function of the same component or hook in a way that the read analysis
//! does not follow: members of class instances, iterators, tags, coercions, objects that a local
//! factory returned, and function variables that are assigned later.
//!
//! Such an expression cannot become a derived value, because nothing proves what it reads and how
//! often it may run. The analysis only decides whether it *may* read reactive state.
use super::*;
use oxc::ast::ast::{
    Class, ClassElement, IdentifierReference, MemberExpression, NewExpression, SpreadElement,
    TaggedTemplateExpression,
};
use oxc::ast_visit::walk;

/// What a value consists of when its members are not a literal of this file.
enum Origin<'r, 'a> {
    Instance(&'r NewExpression<'a>),
    Class(&'a Class<'a>),
    /// The result of a hook or another function.
    Call(&'r CallExpression<'a>),
}

/// Built-in collections store functions but do not run them.
const COLLECTIONS: [&str; 4] = ["Map", "Set", "WeakMap", "WeakSet"];
/// Methods that operators and templates call on an object.
const COERCIONS: [&str; 3] = ["toString", "valueOf", "toJSON"];

impl<'a> LetSnapshots<'_, 'a> {
    /// Whether evaluating `expr` may run a function that reads reactive state without a call that
    /// the read analysis follows.
    pub(super) fn opaque_read(&self, expr: &Expression<'a>) -> bool {
        let mut visitor = OpaqueReads {
            analysis: self,
            found: false,
        };
        visitor.visit_expression(expr);
        visitor.found
    }

    /// Whether the binding pattern of `declarator` selects a getter that `opaque_read` covers.
    pub(super) fn opaque_pattern(
        &self,
        declarator: &VariableDeclarator<'a>,
        init: &Expression<'a>,
    ) -> bool {
        !matches!(declarator.id, BindingPattern::BindingIdentifier(_))
            && declarator
                .id
                .get_binding_identifiers()
                .into_iter()
                .any(|id| {
                    literal_members::slot_path(&declarator.id, id.symbol_id()).is_some_and(|path| {
                        self.member_may_read(
                            init,
                            path.into_iter().rev().collect(),
                            PropertyKind::Get,
                        )
                    })
                })
    }

    /// Whether running the member `keys` of `source` may read reactive state. Keys are stored in
    /// reverse order. Members of object and array literals are followed elsewhere.
    fn member_may_read(
        &self,
        source: &Expression<'a>,
        mut keys: Vec<String>,
        kind: PropertyKind,
    ) -> bool {
        let base = literal_members::base(self.semantic, source, &mut keys, &mut BTreeMap::new());
        let origin = match base {
            Some(Expression::NewExpression(new)) => Origin::Instance(new),
            Some(Expression::ClassExpression(class)) => Origin::Class(self.class(class.node_id())),
            Some(Expression::CallExpression(call)) => Origin::Call(call),
            Some(Expression::Identifier(id)) => match self.local_class(id) {
                Some(class) => Origin::Class(class),
                None => return false,
            },
            _ => return false,
        };
        match origin {
            Origin::Instance(new) => match self.constructor(new) {
                Some(class) => keys
                    .last()
                    .is_some_and(|key| self.class_member_may_read(class, key, false)),
                None => {
                    !self.is_collection(new)
                        && !keys.is_empty()
                        && self.may_read(new.span)
                        && literal_members::callable(self.semantic, &new.callee).is_none()
                }
            },
            Origin::Class(class) => keys
                .last()
                .is_some_and(|key| self.class_member_may_read(class, key, true)),
            Origin::Call(call) => literal_members::results(self.semantic, &call.callee)
                .into_iter()
                .filter_map(|result| {
                    if keys.is_empty() {
                        return (kind == PropertyKind::Init).then_some(result);
                    }
                    literal_members::lookup(self.semantic, result, keys.clone(), kind, false)
                })
                .any(|function| {
                    implicit_reads::getter_reads(self.semantic, self.aliases, &self.roots, function)
                        .into_iter()
                        .any(|symbol| self.can_change(symbol))
                }),
        }
    }

    fn class_member_may_read(&self, class: &'a Class<'a>, key: &str, r#static: bool) -> bool {
        let mut inherited = true;
        for element in &class.body.body {
            let (name, is_static, span) = match element {
                ClassElement::MethodDefinition(m) => (m.key.static_name(), m.r#static, m.span),
                ClassElement::PropertyDefinition(p) => (p.key.static_name(), p.r#static, p.span),
                ClassElement::AccessorProperty(p) => (p.key.static_name(), p.r#static, p.span),
                _ => continue,
            };
            if is_static == r#static && name.as_deref().is_none_or(|name| name == key) {
                inherited = false;
                if self.may_read(span) {
                    return true;
                }
            }
        }
        inherited
            && class
                .super_class
                .as_ref()
                .is_some_and(|parent| self.may_read(parent.span()))
    }

    /// Whether `new` runs a constructor or field initializer that reads reactive state.
    fn construction_may_read(&self, new: &NewExpression<'a>) -> bool {
        let Some(class) = self.constructor(new) else {
            return literal_members::callable(self.semantic, &new.callee)
                .is_some_and(|function| self.may_read(function.span()));
        };
        class.body.body.iter().any(|element| match element {
            ClassElement::MethodDefinition(m) => m.kind.is_constructor() && self.may_read(m.span),
            ClassElement::PropertyDefinition(p) => {
                !p.r#static
                    && p.value.as_ref().is_some_and(|value| {
                        !matches!(
                            value.get_inner_expression(),
                            Expression::ArrowFunctionExpression(_)
                                | Expression::FunctionExpression(_)
                        ) && self.may_read(value.span())
                    })
            }
            _ => false,
        }) || class
            .super_class
            .as_ref()
            .is_some_and(|parent| self.may_read(parent.span()))
    }

    fn constructor(&self, new: &NewExpression<'a>) -> Option<&'a Class<'a>> {
        match literal_members::stored(self.semantic, &new.callee) {
            Expression::ClassExpression(class) => Some(self.class(class.node_id())),
            Expression::Identifier(id) => self.local_class(id),
            _ => None,
        }
    }

    fn local_class(&self, id: &IdentifierReference<'a>) -> Option<&'a Class<'a>> {
        let symbol = identifier_symbol(self.semantic.scoping(), id)?;
        match self.semantic.symbol_declaration(symbol).kind() {
            AstKind::Class(class) if !self.semantic.scoping().symbol_is_mutated(symbol) => {
                Some(class)
            }
            _ => None,
        }
    }

    fn class(&self, node: NodeId) -> &'a Class<'a> {
        let AstKind::Class(class) = self.semantic.nodes().get_node(node).kind() else {
            unreachable!("a class expression is a class node");
        };
        class
    }

    fn is_collection(&self, new: &NewExpression<'a>) -> bool {
        matches!(new.callee.get_inner_expression(), Expression::Identifier(id)
            if COLLECTIONS.contains(&id.name.as_str())
                && identifier_symbol(self.semantic.scoping(), id).is_none())
    }

    fn can_change(&self, symbol: SymbolId) -> bool {
        !self.settled.contains(&symbol) && self.is_source(symbol, &mut BTreeSet::new())
    }

    /// Whether the code or closures inside `span` read reactive state when they run.
    fn may_read(&self, span: Span) -> bool {
        let reads = self.live_reads.get_or_init(|| self.collect_live_reads());
        let first = reads.partition_point(|&position| position < span.start);
        reads
            .get(first)
            .is_some_and(|&position| position < span.end)
    }

    /// Positions of the reads of reactive sources, and of the locals whose functions read them.
    fn collect_live_reads(&self) -> Vec<u32> {
        let nodes = self.semantic.nodes();
        let sources = self
            .roots
            .iter()
            .copied()
            .filter(|symbol| self.can_change(*symbol));
        let mut pending: Vec<_> = sources.map(|symbol| (symbol, false)).collect();
        let mut seen: BTreeSet<_> = pending.iter().map(|(symbol, _)| *symbol).collect();
        let mut positions = Vec::new();
        while let Some((symbol, function)) = pending.pop() {
            for reference in self.semantic.symbol_references(symbol) {
                if !reference.is_read() {
                    continue;
                }
                let read = nodes.get_node(reference.node_id()).kind().span();
                let mut deferred = function;
                let mut holders = Vec::new();
                let mut live = true;
                for ancestor in nodes.ancestors(reference.node_id()) {
                    // Calls of a component or hook are followed through what it returns.
                    let span = ancestor.kind().span();
                    if self.owners.contains_key(&(span.start, span.end)) {
                        break;
                    }
                    match ancestor.kind() {
                        AstKind::Function(f) => {
                            deferred = true;
                            holders.extend(f.id.as_ref().map(BindingIdentifier::symbol_id));
                        }
                        AstKind::ArrowFunctionExpression(_) => deferred = true,
                        AstKind::Class(class) => {
                            deferred = true;
                            holders.extend(class.id.as_ref().map(BindingIdentifier::symbol_id));
                        }
                        AstKind::VariableDeclarator(declarator) if deferred => holders.extend(
                            declarator
                                .id
                                .get_binding_identifiers()
                                .into_iter()
                                .map(BindingIdentifier::symbol_id),
                        ),
                        AstKind::AssignmentExpression(assignment)
                            if deferred && assignment.right.span().contains_inclusive(read) =>
                        {
                            holders.extend(
                                direct_assignment_target_identifier(&assignment.left)
                                    .and_then(|id| identifier_symbol(self.semantic.scoping(), id)),
                            );
                        }
                        AstKind::CallExpression(call) if self.is_untrack(call) => {
                            live = false;
                            break;
                        }
                        _ => {}
                    }
                }
                if !live {
                    continue;
                }
                positions.push(read.start);
                pending.extend(
                    holders
                        .into_iter()
                        .filter(|holder| seen.insert(*holder))
                        .map(|holder| (holder, true)),
                );
            }
        }
        positions.sort_unstable();
        positions
    }

    /// Whether an operator or template runs a method of the object literal in `id`.
    fn coerces_reader(&self, id: &IdentifierReference<'a>) -> bool {
        let Some(symbol) = identifier_symbol(self.semantic.scoping(), id) else {
            return false;
        };
        let AstKind::VariableDeclarator(declarator) =
            self.semantic.symbol_declaration(symbol).kind()
        else {
            return false;
        };
        let Some(Expression::ObjectExpression(object)) = declarator
            .init
            .as_ref()
            .map(Expression::get_inner_expression)
        else {
            return false;
        };
        let operand = matches!(
            literal_members::outer(self.semantic, id.node_id()).1,
            AstKind::TemplateLiteral(_)
                | AstKind::BinaryExpression(_)
                | AstKind::UnaryExpression(_)
                | AstKind::SpreadElement(_)
                | AstKind::CallExpression(_)
        );
        operand
            && object.properties.iter().any(|property| {
                let OxcObjectPropertyKind::ObjectProperty(property) = property else {
                    return false;
                };
                (property.computed
                    || property
                        .key
                        .static_name()
                        .is_some_and(|name| COERCIONS.contains(&name.as_ref())))
                    && self.may_read(property.span)
            })
    }
}

struct OpaqueReads<'c, 's, 'a> {
    analysis: &'c LetSnapshots<'s, 'a>,
    found: bool,
}

impl<'a> OpaqueReads<'_, '_, 'a> {
    /// Whether the call runs a generator, a function variable that is assigned later, or a
    /// function taken out of a collection.
    fn runs_reader(&self, call: &CallExpression<'a>) -> bool {
        let analysis = self.analysis;
        let semantic = analysis.semantic;
        if let Expression::Identifier(id) = call.callee.get_inner_expression()
            && let Some(symbol) = identifier_symbol(semantic.scoping(), id)
        {
            let declaration = semantic.symbol_declaration(symbol).kind();
            if semantic.scoping().symbol_is_mutated(symbol) {
                return analysis.may_read(id.span)
                    && !matches!(declaration, AstKind::FormalParameter(_));
            }
            if let AstKind::Function(function) = declaration {
                return function.generator && analysis.may_read(function.span);
            }
        }
        match literal_members::stored(semantic, &call.callee) {
            Expression::FunctionExpression(function) => {
                function.generator && analysis.may_read(function.span)
            }
            Expression::CallExpression(selected) => {
                let Some(member) = selected.callee.get_member_expr() else {
                    return false;
                };
                matches!(
                    literal_members::stored(semantic, member.object()),
                    Expression::NewExpression(new)
                        if analysis.is_collection(new) && analysis.may_read(new.span)
                )
            }
            _ => {
                static_alias_source_path(semantic.scoping(), &call.callee).is_some_and(|path| {
                    matches!(&path.root, StaticAliasRoot::UnresolvedGlobal(root) if root == "JSON")
                        && path.properties == ["stringify"]
                }) && call
                    .arguments
                    .get(1)
                    .is_some_and(|replacer| analysis.may_read(replacer.span()))
            }
        }
    }
}

impl<'a> Visit<'a> for OpaqueReads<'_, '_, 'a> {
    fn visit_call_expression(&mut self, call: &CallExpression<'a>) {
        if self.analysis.is_untrack(call) {
            return;
        }
        self.found |= self
            .analysis
            .member_may_read(&call.callee, Vec::new(), PropertyKind::Init)
            || self.runs_reader(call);
        walk::walk_call_expression(self, call);
    }

    fn visit_new_expression(&mut self, new: &NewExpression<'a>) {
        self.found |= self.analysis.construction_may_read(new);
        walk::walk_new_expression(self, new);
    }

    fn visit_tagged_template_expression(&mut self, template: &TaggedTemplateExpression<'a>) {
        self.found |= literal_members::callable(self.analysis.semantic, &template.tag)
            .is_some_and(|tag| self.analysis.may_read(tag.span()));
        walk::walk_tagged_template_expression(self, template);
    }

    fn visit_member_expression(&mut self, member: &MemberExpression<'a>) {
        if let Some(key) = literal_members::member_key(self.analysis.semantic, member) {
            self.found |=
                self.analysis
                    .member_may_read(member.object(), vec![key], PropertyKind::Get);
        }
        walk::walk_member_expression(self, member);
    }

    fn visit_spread_element(&mut self, spread: &SpreadElement<'a>) {
        self.found |= self.analysis.member_may_read(
            &spread.argument,
            vec!["Symbol.iterator".to_owned()],
            PropertyKind::Init,
        );
        walk::walk_spread_element(self, spread);
    }

    fn visit_identifier_reference(&mut self, id: &IdentifierReference<'a>) {
        self.found |= self.analysis.coerces_reader(id);
    }

    // A nested function reads state when it runs.
    fn visit_function(&mut self, _: &Function<'a>, _: ScopeFlags) {}
    fn visit_arrow_function_expression(&mut self, _: &ArrowFunctionExpression<'a>) {}
    fn visit_class(&mut self, _: &Class<'a>) {}
}
