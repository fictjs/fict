use std::collections::BTreeSet;

use crate::{BindingId, FunctionId, HirFile, JavaScriptString, Origin, TemplateId, ValueId};

/// JSX tag identity after semantic binding resolution.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JsxElementName {
    /// Host element name such as `div` or `svg:path`.
    Intrinsic(String),
    /// Component referenced by a semantic binding.
    Component(BindingId),
    /// Member component whose root is a semantic binding.
    Member {
        /// Root component or namespace binding.
        root: BindingId,
        /// Static member path in source order.
        properties: Vec<String>,
    },
    /// Computed element type evaluated by HIR.
    Dynamic(ValueId),
}

/// Value of a named JSX attribute.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JsxAttributeValue {
    /// Attribute with no explicit value, equivalent to `true`.
    ImplicitTrue,
    /// Static JSX text after entity decoding.
    Text(JavaScriptString),
    /// Dynamic HIR value and whether its source is a function expression.
    Expression {
        /// Evaluated HIR value.
        value: ValueId,
        /// Whether the authored expression directly defines a function.
        function_like: bool,
        /// Whether the expression contains source short-fragment syntax.
        contains_fragment: bool,
    },
    /// Nested JSX node used as an attribute value.
    Node(Box<JsxNode>),
}

/// Named or spread JSX attribute in source order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JsxAttribute {
    /// A named attribute.
    Named {
        /// Attribute name, including any namespace prefix.
        name: String,
        /// Attribute value.
        value: JsxAttributeValue,
        /// Source provenance.
        origin: Origin,
    },
    /// A spread attribute such as `{...props}`.
    Spread {
        /// Spread input value.
        value: ValueId,
        /// Preserve this spread as a lazy component-prop source. On a native element, the spread
        /// is read again and can lose a property that an earlier attribute also sets.
        getter: bool,
        /// Only the keys of the native spread are fixed. Its values may still change.
        stable_props: bool,
        /// Source provenance.
        origin: Origin,
    },
}

/// Structural class of a JSX expression container.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JsxExpressionKind {
    /// Ordinary expression container.
    Value,
    /// Ternary conditional expression.
    Conditional,
    /// Logical-AND conditional expression.
    LogicalAnd,
}

/// Receiver identity for a structurally recognized `Array.prototype.map` JSX child.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum JsxListReceiver {
    /// An inline array literal is unconditionally an Array receiver.
    ArrayLiteral,
    /// A binding-backed receiver. Projected receivers are member paths such as `store.items`.
    Binding {
        /// Semantically resolved root binding.
        root: BindingId,
        /// Whether the map receiver projects from the root binding.
        projected: bool,
        /// Whether frontend syntax proves the binding is an immutable Array value.
        known_array: bool,
    },
    /// A reading call of an unreassigned signal getter. Its value is unproven, so the runtime
    /// keeps keyed rows only for a plain Array and otherwise dispatches to the value's `map`.
    SignalCall {
        /// Semantically resolved getter binding.
        root: BindingId,
    },
}

/// Binding-aware source plan for a direct keyed JSX map callback.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsxListExpression {
    /// Source range of the expression before `.map(...)`.
    pub items: Origin,
    /// Whether the authored map member short-circuits on a nullish receiver.
    pub optional: bool,
    /// Receiver proof used by EmitIR to decide whether Array map specialization is sound.
    pub receiver: JsxListReceiver,
    /// HIR function that owns the inline render callback.
    pub callback: FunctionId,
    /// Source range of the returned JSX key expression, or no explicit key.
    pub key: Option<Origin>,
    /// Source range evaluated by the runtime key function; absent selects the index fallback.
    pub key_source: Option<Origin>,
    /// Callback-local const initializer replaced by the runtime key, when key aliases are used.
    pub key_alias_initializer: Option<Origin>,
    /// The leading callback-local const depends on the current row or index.
    pub reactive_row_local: Option<BindingId>,
    /// The initializer aliases an item or index accessor and needs no derived memo.
    pub row_local_is_accessor: bool,
    /// Exact semantic reads of the row or a derived callback local.
    pub item_references: Vec<Origin>,
    /// Exact semantic references to the callback index parameter.
    pub index_references: Vec<Origin>,
    /// Whether the authored callback declares an index parameter.
    pub needs_index: bool,
}

/// JSX child in authored order.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JsxChild {
    /// Static JSX text after entity decoding.
    Text {
        /// Text value.
        value: JavaScriptString,
        /// Source provenance.
        origin: Origin,
    },
    /// Dynamic expression container.
    Expression {
        /// Evaluated HIR value.
        value: ValueId,
        /// Structural expression classification used by fine-grained lowering.
        kind: JsxExpressionKind,
        /// Whether the expression contains source short-fragment syntax.
        contains_fragment: bool,
        /// Whether the authored expression directly defines a function.
        function_like: bool,
        /// Safe structural map candidate, retained independently from later receiver proofs.
        list: Option<JsxListExpression>,
        /// JSX roots retained outside nested functions for downstream passes such as Preview.
        embedded_nodes: Vec<JsxNode>,
        /// Source provenance.
        origin: Origin,
    },
    /// Nested element or fragment.
    Node(Box<JsxNode>),
    /// JSX spread child.
    Spread {
        /// Iterable or child collection value.
        value: ValueId,
        /// Source provenance.
        origin: Origin,
    },
}

/// JSX element with binding-aware name, attributes, and children.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsxElement {
    /// Element type.
    pub name: JsxElementName,
    /// Attributes in authored order.
    pub attributes: Vec<JsxAttribute>,
    /// Children in authored order.
    pub children: Vec<JsxChild>,
    /// Source provenance for the complete element.
    pub origin: Origin,
}

impl JsxElement {
    /// Whether this element's attributes or children contain source short-fragment syntax.
    #[must_use]
    pub fn contains_fragment(&self) -> bool {
        self.attributes.iter().any(|attribute| match attribute {
            JsxAttribute::Named {
                value: JsxAttributeValue::Node(node),
                ..
            } => node.contains_fragment(),
            JsxAttribute::Named {
                value:
                    JsxAttributeValue::Expression {
                        contains_fragment: true,
                        ..
                    },
                ..
            } => true,
            JsxAttribute::Named { .. } | JsxAttribute::Spread { .. } => false,
        }) || self.children.iter().any(|child| {
            matches!(child, JsxChild::Node(node) if node.contains_fragment())
                || matches!(
                    child,
                    JsxChild::Expression {
                        contains_fragment: true,
                        ..
                    }
                )
        })
    }
}

/// JSX tree node.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum JsxNode {
    /// Named host or component element.
    Element(JsxElement),
    /// Source fragment syntax.
    Fragment {
        /// Fragment children in authored order.
        children: Vec<JsxChild>,
        /// Source provenance for the fragment.
        origin: Origin,
    },
}

impl JsxNode {
    /// Visit the value operands of this template, including nested attributes and
    /// embedded nodes. List expressions also carry their callback and receiver plan.
    pub fn visit_values(&self, mut visit: impl FnMut(ValueId, Option<&JsxListExpression>)) {
        enum Item<'a> {
            Node(&'a JsxNode),
            Child(&'a JsxChild),
        }
        let mut stack = vec![Item::Node(self)];
        while let Some(item) = stack.pop() {
            match item {
                Item::Node(JsxNode::Element(element)) => {
                    if let JsxElementName::Dynamic(value) = element.name {
                        visit(value, None);
                    }
                    for attribute in &element.attributes {
                        match attribute {
                            JsxAttribute::Named { value, .. } => match value {
                                JsxAttributeValue::Expression { value, .. } => visit(*value, None),
                                JsxAttributeValue::Node(node) => stack.push(Item::Node(node)),
                                JsxAttributeValue::ImplicitTrue | JsxAttributeValue::Text(_) => {}
                            },
                            JsxAttribute::Spread { value, .. } => visit(*value, None),
                        }
                    }
                    for child in element.children.iter().rev() {
                        stack.push(Item::Child(child));
                    }
                }
                Item::Node(JsxNode::Fragment { children, .. }) => {
                    for child in children.iter().rev() {
                        stack.push(Item::Child(child));
                    }
                }
                Item::Child(JsxChild::Expression {
                    value,
                    list,
                    embedded_nodes,
                    ..
                }) => {
                    visit(*value, list.as_ref());
                    stack.extend(embedded_nodes.iter().map(Item::Node));
                }
                Item::Child(JsxChild::Spread { value, .. }) => visit(*value, None),
                Item::Child(JsxChild::Node(node)) => stack.push(Item::Node(node)),
                Item::Child(JsxChild::Text { .. }) => {}
            }
        }
    }

    /// Value operands in dependency and optimizer traversal order.
    #[must_use]
    pub fn value_inputs(&self) -> Vec<ValueId> {
        let mut values = Vec::new();
        self.visit_values(|value, _| values.push(value));
        values
    }

    /// Return this node's source provenance.
    #[must_use]
    pub const fn origin(&self) -> Origin {
        match self {
            Self::Element(element) => element.origin,
            Self::Fragment { origin, .. } => *origin,
        }
    }

    /// Whether this tree contains source short-fragment syntax and therefore needs the runtime
    /// `Fragment` identity when emitted as a VNode.
    #[must_use]
    pub fn contains_fragment(&self) -> bool {
        match self {
            Self::Fragment { .. } => true,
            Self::Element(element) => element.contains_fragment(),
        }
    }
}

/// The time between the evaluation of a JSX value and its insertion.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum JsxInsertion {
    /// The scope that evaluates the value inserts it.
    #[default]
    Direct,
    /// Setup keeps the value for a later insertion.
    Later,
    /// Setup reads the value as a DOM element.
    Element,
    /// Only the caller of the function knows.
    Caller,
}

/// JSX template owned by one function.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JsxTemplate {
    /// Request-local template identity.
    pub id: TemplateId,
    /// Function whose value arena is referenced by dynamic slots.
    pub owner: FunctionId,
    /// Template root.
    pub root: JsxNode,
    /// Whether the complete source expression contains short-fragment syntax, including inside
    /// embedded child/attribute expressions represented by adapter-owned values.
    pub contains_fragment: bool,
    /// When the consumer inserts the value.
    pub insertion: JsxInsertion,
    /// Source provenance for the complete template.
    pub origin: Origin,
}

impl HirFile {
    /// Collect item, index and live local bindings read inside JSX list callbacks.
    #[must_use]
    pub fn jsx_list_live_bindings(&self) -> BTreeSet<BindingId> {
        let mut bindings = BTreeSet::new();
        for template in &self.templates {
            template.root.visit_values(|_, list| {
                if let Some(list) = list
                    && let Some(function) = self.functions.get(list.callback.as_usize())
                {
                    bindings.extend(list.reactive_row_local);
                    bindings.extend(
                        function
                            .parameters
                            .iter()
                            .take(2)
                            .filter_map(|parameter| parameter.binding),
                    );
                }
            });
        }
        bindings
    }
}

#[cfg(test)]
mod tests {
    use fict_diagnostics::SourceSpan;

    use crate::{BindingId, Origin, ValueId};

    use super::{JsxAttribute, JsxAttributeValue, JsxElement, JsxElementName, JsxNode};

    #[test]
    fn component_tags_use_binding_identity() {
        let origin = Origin::source(SourceSpan::new(0, 7).expect("valid span"));
        let node = JsxNode::Element(JsxElement {
            name: JsxElementName::Component(BindingId::new(4)),
            attributes: vec![JsxAttribute::Named {
                name: "value".into(),
                value: JsxAttributeValue::Expression {
                    value: ValueId::new(2),
                    function_like: false,
                    contains_fragment: false,
                },
                origin,
            }],
            children: Vec::new(),
            origin,
        });

        let JsxNode::Element(element) = node else {
            panic!("expected element")
        };
        assert_eq!(element.name, JsxElementName::Component(BindingId::new(4)));
    }

    #[test]
    fn detects_fragments_nested_in_attributes_and_children() {
        let origin = Origin::source(SourceSpan::new(0, 7).expect("valid span"));
        let fragment = || JsxNode::Fragment {
            children: Vec::new(),
            origin,
        };
        let node = JsxNode::Element(JsxElement {
            name: JsxElementName::Intrinsic("div".into()),
            attributes: vec![JsxAttribute::Named {
                name: "content".into(),
                value: JsxAttributeValue::Node(Box::new(fragment())),
                origin,
            }],
            children: Vec::new(),
            origin,
        });

        assert!(node.contains_fragment());
    }
}
