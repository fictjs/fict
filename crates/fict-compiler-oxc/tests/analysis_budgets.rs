use fict_compiler_oxc::{
    HirAnalysisBudgets, HirBuildOptions, OxcCompileOptions, OxcModuleKind, OxcSourceLanguage,
    build_hir,
};

fn options() -> OxcCompileOptions {
    OxcCompileOptions {
        language: OxcSourceLanguage::JavaScript,
        module_kind: OxcModuleKind::Module,
        typescript: Default::default(),
        sourcemap: false,
    }
}

#[test]
fn frontend_semantic_limits_stop_before_hir_construction() {
    for (budgets, setting) in [
        (
            HirAnalysisBudgets {
                max_frontend_nodes: 1,
                ..HirAnalysisBudgets::default()
            },
            "maxAstNodes",
        ),
        (
            HirAnalysisBudgets {
                max_frontend_scopes: 1,
                ..HirAnalysisBudgets::default()
            },
            "maxScopes",
        ),
        (
            HirAnalysisBudgets {
                max_frontend_symbols: 1,
                ..HirAnalysisBudgets::default()
            },
            "maxSymbols",
        ),
    ] {
        let output = build_hir(
            "export function App(first, second) { const value = first + second; return value; }",
            options(),
            &HirBuildOptions {
                analysis_budgets: budgets,
                ..HirBuildOptions::default()
            },
        );
        assert!(output.hir.is_none(), "{setting} must fail before HIR");
        assert!(
            output.frontend.is_none(),
            "limited frontend must be released"
        );
        assert_eq!(output.diagnostics[0].code.as_str(), "FICT-REQUEST");
        assert!(output.diagnostics[0].message.contains(setting));
    }
}

#[test]
fn static_hook_alias_analysis_fails_closed_when_its_budget_is_exhausted() {
    let output = build_hir(
        r#"
            import { $state } from 'fict';
            function App() {
                const count = $state(0);
                const values = [];
                const source = {
                    set first(value) { delete source.second; },
                    set second(value) { values.forEach = null; },
                };
                Reflect.set(source, 'first', 1);
                Reflect.set(source, 'second', 1);
                values.forEach(() => count);
                return count;
            }
        "#,
        options(),
        &HirBuildOptions {
            analysis_budgets: HirAnalysisBudgets {
                max_static_hook_alias_iterations: 1,
                ..HirAnalysisBudgets::default()
            },
            ..HirBuildOptions::default()
        },
    );

    assert!(output.hir.is_none(), "budget exhaustion must fail closed");
    assert!(
        output.diagnostics.iter().any(|diagnostic| {
            diagnostic.code.as_str() == "FICT-PASS-BUDGET"
                && diagnostic.message.contains("static hook alias analysis")
        }),
        "{:#?}",
        output.diagnostics
    );
}

#[test]
fn storage_origin_analysis_fails_closed_when_its_budget_is_exhausted() {
    let output = build_hir(
        r#"
            import { $state } from 'fict';
            function App(holder) {
                const count = $state(0);
                let callbacks = {};
                while (holder.more()) {
                    callbacks = holder.callbacks;
                }
                callbacks.run = () => count;
                return count;
            }
        "#,
        options(),
        &HirBuildOptions {
            analysis_budgets: HirAnalysisBudgets {
                max_storage_origin_block_visits: 1,
                ..HirAnalysisBudgets::default()
            },
            ..HirBuildOptions::default()
        },
    );

    assert!(output.hir.is_none(), "budget exhaustion must fail closed");
    assert!(
        output.diagnostics.iter().any(|diagnostic| {
            diagnostic.code.as_str() == "FICT-PASS-BUDGET"
                && diagnostic.message.contains("storage origin analysis")
        }),
        "{:#?}",
        output.diagnostics
    );
}

#[test]
fn storage_origin_analysis_does_not_multiply_the_branches_of_a_component() {
    // Every branch used to double the number of states.
    let statements = |count: usize, statement: &dyn Fn(usize) -> String| {
        (0..count).map(statement).collect::<Vec<_>>().join("\n")
    };
    // Nothing reads the labels again before the return.
    let labels = statements(60, &|i| {
        format!("let label{i} = ''; if (holder.on{i}) {{ label{i} = 'on'; holder.log(label{i}); }}")
    });
    // Later branches test all of these, which keeps the states apart until the block merges them.
    let targets = statements(20, &|i| {
        format!("let target{i} = null; if (holder.on{i}) target{i} = {{}};")
    });
    let writes = statements(20, &|i| {
        format!("if (target{i}) target{i}.run = () => count;")
    });
    let source = format!(
        r#"
            import {{ $state }} from 'fict';
            function App(holder) {{
                const count = $state(0);
                {labels}
                {targets}
                {writes}
                let shared = {{}};
                if (holder.shared) shared = holder.shared;
                shared.run = () => count;
                return count;
            }}
        "#
    );
    let output = build_hir(
        &source,
        options(),
        &HirBuildOptions {
            analysis_budgets: HirAnalysisBudgets {
                max_storage_origin_block_visits: 20_000,
                ..HirAnalysisBudgets::default()
            },
            ..HirBuildOptions::default()
        },
    );

    assert!(
        output
            .diagnostics
            .iter()
            .all(|diagnostic| diagnostic.code.as_str() != "FICT-PASS-BUDGET"),
        "{:#?}",
        output.diagnostics
    );
    let escapes: Vec<_> = output
        .diagnostics
        .iter()
        .filter(|diagnostic| diagnostic.code.as_str() == "FICT-R005")
        .filter_map(|diagnostic| diagnostic.primary_span)
        .map(|span| &source[span.start() as usize..span.end() as usize])
        .collect();
    assert_eq!(escapes, ["() => count"], "{:#?}", output.diagnostics);
}

#[test]
fn origins_of_objects_do_not_visit_every_function_that_calls_lead_to() {
    // The value in the `Map` is unknown, which already answers where each `next` comes from.
    let functions: String = (0..60)
        .map(|i| {
            let (key, following) = (i % 4, (i + 1) % 60);
            format!(
                "function edit{i}(node) {{
                    const next = find{i}(node.k{key});
                    next.seen = true;
                    edit{following}(next);
                    edit{following}(node.k{key});
                    return next;
                }}
                function find{i}(node) {{
                    return nodes.get(node.id) ?? node.k{key} ?? edit{following}(node);
                }}"
            )
        })
        .collect();
    let source =
        format!("const nodes = new Map(); {functions} export const start = node => edit0(node);");
    let started = std::time::Instant::now();
    let output = build_hir(&source, options(), &HirBuildOptions::default());
    assert!(output.hir.is_some(), "{:?}", output.diagnostics);
    // This takes a fraction of a second. It took 24 seconds when every query went on.
    let elapsed = started.elapsed();
    assert!(elapsed.as_secs() < 5, "took {elapsed:?}");
}

#[test]
fn recursive_results_bound_the_search_even_when_each_call_adds_a_property() {
    let started = std::time::Instant::now();
    for body in [
        "if (depth) return descend(node, depth - 1).child; return node;",
        "return depth ? descend(node, depth - 1).child : node;",
        "if (depth) return step(node, depth - 1).child; return node;",
        "if (!depth) return node; return descend(node, depth - 1).child;",
    ] {
        let source = format!(
            "function descend(node, depth) {{ {body} }}
             function step(node, depth) {{ return descend(node, depth); }}
             export function App() {{
                const tree = {{name: 'root', child: {{name: 'leaf'}}}};
                return <p>{{descend(tree, 1).name.toUpperCase()}}</p>;
             }}"
        );
        let output = build_hir(
            &source,
            OxcCompileOptions {
                language: OxcSourceLanguage::JavaScriptJsx,
                ..options()
            },
            &HirBuildOptions::default(),
        );
        assert!(output.hir.is_some(), "{body}: {:?}", output.diagnostics);
    }
    let elapsed = started.elapsed();
    assert!(elapsed.as_secs() < 5, "took {elapsed:?}");
}

#[test]
fn recursive_calls_can_forward_their_own_receiver_and_arguments() {
    for body in [
        "if (depth) descend.call(this.child, depth - 1); this.name.toUpperCase();",
        "if (depth) descend(arguments[0].child, depth - 1); arguments[0].name.toUpperCase();",
        "if (depth) descend(arguments[0], depth - 1); arguments[0].name.toUpperCase();",
    ] {
        let source = format!("export function descend(node, depth) {{ {body} }}");
        let output = build_hir(&source, options(), &HirBuildOptions::default());
        assert!(output.hir.is_some(), "{body}: {:?}", output.diagnostics);
    }
}

#[test]
fn recursive_object_identities_preserve_ordinary_cursor_traversal() {
    let source = r#"
        export function visitParents(node, visit) {
            const seen = new Set();
            let cursor = node;
            while (cursor && !seen.has(cursor)) {
                seen.add(cursor);
                visit(cursor.label);
                cursor = cursor.parent;
            }
        }
    "#;
    let output = build_hir(source, options(), &HirBuildOptions::default());
    assert!(output.hir.is_some(), "{:?}", output.diagnostics);
}

#[test]
fn explicitly_deep_member_paths_keep_their_full_precision() {
    let fields = ".child".repeat(48);
    let source = format!(
        "export function read(tree) {{ const branch = tree{fields}; return branch.value; }}"
    );
    let output = build_hir(&source, options(), &HirBuildOptions::default());
    let hir = output
        .hir
        .unwrap_or_else(|| panic!("{:?}", output.diagnostics));
    assert!(hir.functions.iter().flat_map(|function| &function.blocks)
        .flat_map(|block| &block.instructions).any(|instruction| {
            matches!(&instruction.kind, fict_hir::HirInstructionKind::Read { place }
                if place.projections.len() == 48 && place.projections.iter().all(|projection|
                    matches!(projection, fict_hir::Projection::StaticProperty { name, optional: false } if name == "child")))
        }), "the emitted read must retain all 48 authored projections");
}

#[test]
fn recursive_calls_only_expose_arguments_they_forward() {
    for (effect, check) in [
        ("n.data.forEach = null", "values.forEach(() => count);"),
        ("unknown(n.data)", "values.forEach(() => count);"),
        ("sink.kept = n.data", "values.run = () => count;"),
    ] {
        for (branch, escapes) in [
            (
                "const leaf = { data: values }; walk({ left: { right: leaf } });",
                true,
            ),
            (
                "const tree = { left: { other: values } }; walk(tree);",
                false,
            ),
            (
                "function size(x) { return x.length; } size(values); walk(sink);",
                false,
            ),
        ] {
            let source = format!(
                r#"
                import {{ $state }} from 'fict';
                function App(sink) {{
                    const count = $state(0);
                    const values = [];
                    function walk(n) {{
                        if (n) {{ {effect}; walk(n.left); walk(n.right); }}
                    }}
                    {branch}
                    {check}
                    return count;
                }}
            "#
            );
            let output = build_hir(&source, options(), &HirBuildOptions::default());
            assert!(output.hir.is_some(), "{source}: {:?}", output.diagnostics);
            let captured = output.diagnostics.iter().any(|diagnostic| {
                diagnostic.code.as_str() == "FICT-R005"
                    && diagnostic
                        .primary_span
                        .is_some_and(|span| span.start() as usize >= source.rfind(check).unwrap())
            });
            assert_eq!(captured, escapes, "{source}: {:?}", output.diagnostics);
        }
    }
}
