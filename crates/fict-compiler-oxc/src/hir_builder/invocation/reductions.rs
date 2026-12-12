use super::*;

/// A reduction feeds its previous result to the next invocation, never
/// the last result. Preserve direction, sparse slots and the implicit seed.
pub(super) fn accumulators<'a>(
    callbacks: &Callbacks<'a>,
    semantic: &Semantic<'a>,
    params: &'a FormalParameters<'a>,
    bound: usize,
    node: NodeId,
    forwarded: Option<Spread<'a>>,
) -> Vec<Actual<'a>> {
    let nodes = semantic.nodes();
    let AstKind::CallExpression(call) = nodes.get_node(node).kind() else {
        return Vec::new();
    };
    let Some(member) = call.callee.get_member_expr() else {
        return Vec::new();
    };
    let Some(method @ ("reduce" | "reduceRight")) = member.static_property_name() else {
        return Vec::new();
    };
    let function = nodes.parent_kind(params.node_id());
    let param = params.items.get(bound);
    let default = param.and_then(|p| p.initializer.as_deref());
    let result =
        literal_members::return_expression(function).map(|r| literal_members::stored(semantic, r));
    if result.is_none() && default.is_none() {
        return Vec::new();
    }
    let source = |e: &Expression<'a>| input(semantic, literal_members::stored(semantic, e));
    let actuals = |e: &'a Expression<'a>| {
        source(e)
            .and_then(|key| callbacks.0.get(&key))
            .map(|b| b.values.values().flatten().copied().collect::<Vec<_>>())
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| vec![e])
    };
    let mut values = Vec::new();
    for array in actuals(member.object()) {
        let mut items = elements(
            callbacks,
            semantic,
            Some(array),
            Selection::Elements,
            forwarded,
        );
        if method == "reduceRight" {
            items.reverse();
        }
        let mut items = items.into_iter();
        let mut seeds = if let Some(seed) = call.arguments.get(1) {
            let mut seeds = seed.as_expression().map(actuals).unwrap_or_default();
            // A helper may be called with different lengths and initial values.
            // Keep sibling arguments of a direct call together.
            let same = |v: &&Expression<'_>| {
                nodes.parent_id(v.node_id()) == nodes.parent_id(array.node_id())
            };
            if matches!(
                nodes.parent_kind(array.node_id()),
                AstKind::CallExpression(_)
            ) && seeds.iter().any(same)
            {
                seeds.retain(same);
            }
            seeds
        } else {
            items.next().flatten().into_iter().collect()
        };
        if items.len() < 2 {
            continue;
        }
        let Some(result) = result else {
            // A callback that completes without returning supplies undefined.
            values.push(None);
            continue;
        };
        if let Some(Input::Local(id)) = source(result)
            && params
                .items
                .get(bound + 1)
                .and_then(|p| p.pattern.get_binding_identifier())
                .is_some_and(|b| b.symbol_id() == id)
        {
            items.next_back();
            values.extend(items);
            continue;
        }
        if let Some(default) = default
            && seeds.iter().any(|s| !definitely_defined(semantic, s, None))
        {
            seeds.push(default);
        }
        for mut value in seeds {
            let mut seen = BTreeSet::new();
            for _ in 1..items.len() {
                if !seen.insert(value.node_id()) {
                    break;
                }
                let next = next_accumulator(semantic, params, bound, result, value);
                values.push(next);
                let Some(next) = next else {
                    break;
                };
                value = next;
            }
        }
    }
    values
}

/// Project a returned accumulator value through a direct call, a selected
/// method, or a getter. The caller binds each result like the original seed.
fn next_accumulator<'a>(
    semantic: &Semantic<'a>,
    params: &FormalParameters<'a>,
    bound: usize,
    result: &'a Expression<'a>,
    value: &'a Expression<'a>,
) -> Actual<'a> {
    let param = params.items.get(bound);
    let path = |e: &Expression<'a>| {
        let source = literal_members::stored(semantic, e);
        if let Some(p) = param {
            let Input::Local(symbol) = input(semantic, source)? else {
                return None;
            };
            literal_members::binding_path(&p.pattern, symbol)
        } else {
            let rest = params
                .rest
                .as_ref()?
                .rest
                .argument
                .get_binding_identifier()?;
            let (receiver, key) = literal_members::invoked_slot(semantic, source)?;
            (input(semantic, receiver) == Some(Input::Local(rest.symbol_id()))
                && key == (bound - params.items.len()).to_string())
            .then(Vec::new)
        }
    };
    let (target, invoked) = if let Expression::CallExpression(call) = result {
        let mut target = literal_members::stored(semantic, &call.callee);
        if let Some(m) = target.get_member_expr()
            && matches!(m.static_property_name(), Some("call" | "apply"))
            && literal_members::callable(semantic, value).is_some()
        {
            target = m.object();
        } else if let Some(f) = literal_members::local_function(semantic, target)
            && let Some((p, _)) = synchronous(f)
            && let Some(Expression::CallExpression(inner)) = literal_members::return_expression(f)
            && let Some(Input::Local(id)) = input(semantic, &inner.callee)
            && let Some(i) = p.items.iter().position(|p| {
                p.pattern
                    .get_binding_identifier()
                    .is_some_and(|v| v.symbol_id() == id)
            })
            && let Some(e) = call.arguments.get(i).and_then(Argument::as_expression)
        {
            target = e;
        }
        (target, true)
    } else {
        (result, false)
    };
    let keys = path(target).or_else(|| {
        let (receiver, key) = literal_members::invoked_slot(semantic, target)?;
        let mut keys = path(receiver)?;
        keys.insert(0, key);
        Some(keys)
    });
    let Some(keys) = keys else {
        return Some(result);
    };
    let field = if keys.is_empty() {
        value
    } else {
        let get = |kind| literal_members::lookup(semantic, value, keys.clone(), kind, false);
        get(PropertyKind::Get)
            .and_then(|f| literal_members::returned(semantic, f))
            .or_else(|| get(PropertyKind::Init))?
    };
    if invoked {
        literal_members::returned(semantic, field)
    } else {
        Some(field)
    }
}
