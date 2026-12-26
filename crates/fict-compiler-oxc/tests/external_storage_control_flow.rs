use fict_compiler_oxc::{
    HirBuildOptions, OxcCompileOptions, OxcModuleKind, OxcSourceLanguage, build_hir,
};

fn options() -> OxcCompileOptions {
    OxcCompileOptions {
        language: OxcSourceLanguage::JavaScript,
        module_kind: OxcModuleKind::Module,
        typescript: Default::default(),
        sourcemap: false,
    }
}

fn guarantee_codes(source: &str) -> Vec<String> {
    build_hir(source, options(), &HirBuildOptions::default())
        .diagnostics
        .into_iter()
        .map(|diagnostic| diagnostic.code.as_str().to_owned())
        .filter(|code| matches!(code.as_str(), "FICT-R002" | "FICT-R005"))
        .collect()
}

#[test]
fn rebinding_an_alias_does_not_store_into_its_previous_value() {
    for (body, escapes) in [
        ("let cur = holder; cur = local;", false),
        ("let cur = holder.child; cur = local;", false),
        ("let cur = holder.child; cur = { data: local };", false),
        (
            "let cur = holder.child; cur = cur.child; cur = cur.child; cur = local;",
            false,
        ),
        (
            "function step() { let cur = holder.child; cur = local; } step();",
            false,
        ),
        ("let cur = holder.child; cur.data = local;", true),
        ("let cur = holder.child; cur[holder.key] = local;", true),
        (
            "let cur = holder.child; const old = cur; cur = {}; old.data = local;",
            true,
        ),
    ] {
        assert_callback_storage(body, escapes);
    }
}

#[test]
fn replacing_a_slot_only_exposes_the_value_if_its_receiver_escapes() {
    for (body, escapes) in [
        (
            "const box = { item: holder.child }; box.item = local;",
            false,
        ),
        ("const box = [holder.child]; box[0] = local;", false),
        (
            "const box = {}; box.item = holder.child; box.item = local;",
            false,
        ),
        (
            "const box = { item: holder.child }; const copy = box; copy.item = local;",
            false,
        ),
        (
            "const box = { item: holder.child }; Reflect.set(box, 'item', local);",
            false,
        ),
        (
            "const box = { item: holder.child }; box.item.data = local;",
            true,
        ),
        ("const box = [holder.child]; box[0].data = local;", true),
        (
            "const box = { item: holder.child }; box.item[holder.key] = local;",
            true,
        ),
        (
            "const box = { item: holder.child }; Reflect.set(box.item, 'data', local);",
            true,
        ),
        (
            "const box = { item: holder.child }; const old = box.item; box.item = {}; old.data = local;",
            true,
        ),
    ] {
        assert_callback_storage(body, escapes);
    }
}

#[test]
fn an_extracted_value_survives_replacement_of_the_shallow_copy() {
    for (body, escapes) in [
        (
            "let copy = { ...holder }; const next = copy.child; copy = {}; next.data = local;",
            true,
        ),
        (
            "const copy = { ...holder }; const next = copy.child; copy.child = {}; next.data = local;",
            true,
        ),
        (
            "let copy = [ ...holder ]; const [next] = copy; copy = []; next.data = local;",
            true,
        ),
        (
            "let { ignored, ...copy } = holder; const { child: next } = copy; copy = {}; next.data = local;",
            true,
        ),
        (
            "let copy = { ...holder }; copy.child = {}; const next = copy.child; copy = {}; next.data = local;",
            false,
        ),
        (
            "let copy = { ...holder, child: {} }; const next = copy.child; copy = {}; next.data = local;",
            false,
        ),
        (
            "let copy = { ...{ child: {} } }; const next = copy.child; copy = {}; next.data = local;",
            false,
        ),
    ] {
        assert_callback_storage(body, escapes);
    }
}

#[test]
fn a_cursor_write_follows_the_old_container_through_changing_aliases() {
    for (body, escapes) in [
        (
            "let cur = holder; const next = cur.child; cur = next; cur.data = local;",
            true,
        ),
        (
            "let a = holder; const b = a.left; const c = b.right; a = c; a.data = local;",
            true,
        ),
        (
            "let cur = { ...holder }; const next = cur.child; cur = next; cur.data = local;",
            true,
        ),
        (
            "const copy = { ...holder }; let cur = holder; const next = cur.child; cur = next; cur.data = local;",
            true,
        ),
        (
            "let cur = holder; const next = cur.child; cur = next; cur.data = {};",
            false,
        ),
        (
            "let cur = { child: {} }; const next = cur.child; cur = next; cur.data = local;",
            false,
        ),
        (
            "const copy = { ...holder }; let cur = { child: {} }; cur = cur.child; cur.data = local;",
            false,
        ),
    ] {
        assert_callback_storage(body, escapes);
    }
}

#[test]
fn a_self_assignment_reads_the_child_before_clearing_its_container() {
    for (body, escapes) in [
        (
            "let cur = { ...holder }; cur = cur; cur.child.data = local;",
            true,
        ),
        (
            "let cur = { ...holder }; cur = cur.child; cur.data = local;",
            true,
        ),
        (
            "let cur = [...holder]; cur = cur[0]; cur.data = local;",
            true,
        ),
        (
            "let { ignored, ...cur } = holder; cur = cur.child; cur.data = local;",
            true,
        ),
        (
            "let cur = { ...holder, child: {} }; cur = cur.child; cur.data = local;",
            false,
        ),
        (
            "let cur = { ...{ child: {} } }; cur = cur.child; cur.data = local;",
            false,
        ),
    ] {
        assert_callback_storage(body, escapes);
    }
}

#[test]
fn storing_a_local_container_respects_definite_parameter_replacement() {
    for (body, escapes) in [
        ("holder = {}; holder.data = local;", false),
        ("holder = []; holder[0] = local;", false),
        (
            "const old = holder; holder = {}; holder.data = local;",
            false,
        ),
        ("const old = holder; holder = {}; old.data = local;", true),
        ("if (flag) holder = {}; holder.data = local;", true),
        (
            "const old = holder; holder = {}; holder = old; holder.data = local;",
            true,
        ),
        ("holder = { ...holder }; holder.child.data = local;", true),
    ] {
        assert_callback_storage(body, escapes);
    }
}

fn assert_callback_storage(body: &str, escapes: bool) {
    let source = format!(
        r#"
                import {{ $state }} from 'fict';
                function App(holder) {{
                    const count = $state(0);
                    const local = [];
                    {body}
                    local.run = () => count;
                    return count;
                }}
            "#
    );
    let output = build_hir(&source, options(), &HirBuildOptions::default());
    if !escapes {
        assert!(output.hir.is_some(), "{body}: {:?}", output.diagnostics);
    }
    let captured = output.diagnostics.iter().any(|diagnostic| {
        diagnostic.code.as_str() == "FICT-R005"
            && diagnostic.primary_span.is_some_and(|span| {
                &source[span.start() as usize..span.end() as usize] == "() => count"
            })
    });
    assert_eq!(captured, escapes, "{body}: {:?}", output.diagnostics);
}

#[test]
fn external_storage_follows_javascript_control_flow() {
    let cases = [
        (
            "classic for executes its body before its update",
            r#"
                import { $state } from 'fict';
                function App(holder) {
                    const count = $state(0);
                    const run = () => count;
                    let callbacks = {};
                    for (
                        let once = true;
                        once;
                        callbacks = holder.callbacks, once = false
                    ) {
                        callbacks = {};
                    }
                    callbacks.run = run;
                    return count;
                }
            "#,
            true,
        ),
        (
            "a loop backedge reaches a later iteration",
            r#"
                import { $state } from 'fict';
                function App(holder) {
                    const count = $state(0);
                    const run = () => count;
                    let callbacks = {};
                    const next = holder.callbacks;
                    while (holder.more()) {
                        callbacks.run = run;
                        callbacks = next;
                    }
                    return count;
                }
            "#,
            true,
        ),
        (
            "continue executes a classic for update",
            r#"
                import { $state } from 'fict';
                function App(holder) {
                    const count = $state(0);
                    const run = () => count;
                    let callbacks = holder.callbacks;
                    for (let once = true; once; callbacks = {}, once = false) {
                        continue;
                    }
                    callbacks.run = run;
                    return count;
                }
            "#,
            false,
        ),
        (
            "finally transforms a pending break state",
            r#"
                import { $state } from 'fict';
                function App(holder) {
                    const count = $state(0);
                    const run = () => count;
                    let callbacks = {};
                    outer: while (true) {
                        try {
                            callbacks = holder.callbacks;
                            break outer;
                        } finally {
                            callbacks = {};
                        }
                    }
                    callbacks.run = run;
                    return count;
                }
            "#,
            false,
        ),
        (
            "an assignment after break is unreachable",
            r#"
                import { $state } from 'fict';
                function App(holder) {
                    const count = $state(0);
                    const run = () => count;
                    let callbacks = {};
                    while (true) {
                        break;
                        callbacks = holder.callbacks;
                    }
                    callbacks.run = run;
                    return count;
                }
            "#,
            false,
        ),
        (
            "switch break prevents state from leaking into another case",
            r#"
                import { $state } from 'fict';
                function App(holder) {
                    const count = $state(0);
                    const run = () => count;
                    let callbacks = {};
                    switch (holder.kind) {
                        case 0:
                            callbacks = holder.callbacks;
                            break;
                        case 1:
                            callbacks.run = run;
                            break;
                    }
                    return count;
                }
            "#,
            false,
        ),
        (
            "switch fallthrough carries state into the next case",
            r#"
                import { $state } from 'fict';
                function App(holder) {
                    const count = $state(0);
                    const run = () => count;
                    let callbacks = {};
                    switch (holder.kind) {
                        case 0:
                            callbacks = holder.callbacks;
                        case 1:
                            callbacks.run = run;
                    }
                    return count;
                }
            "#,
            true,
        ),
        (
            "an optional call preserves the skipped argument path",
            r#"
                import { $state } from 'fict';
                function App(holder) {
                    const count = $state(0);
                    const run = () => count;
                    let callbacks = holder.callbacks;
                    holder.install?.(callbacks = {});
                    callbacks.run = run;
                    return count;
                }
            "#,
            true,
        ),
    ];

    let mut mismatches = Vec::new();
    for (name, source, expected_r005) in cases {
        let codes = guarantee_codes(source);
        let actual_r005 = codes.iter().any(|code| code == "FICT-R005");
        let unexpected_escape = !expected_r005 && !codes.is_empty();
        if actual_r005 != expected_r005 || unexpected_escape {
            mismatches.push(format!(
                "{name}: expected R005={expected_r005}, got {actual_r005}; diagnostics={codes:?}"
            ));
        }
    }

    assert!(mismatches.is_empty(), "{}", mismatches.join("\n"));
}

#[test]
fn projected_pattern_storage_follows_javascript_control_flow() {
    let prefix = "import { $state } from 'fict'; function App(holder) { const count = $state(0); const run = () => count; let callbacks = {};";
    let suffix = "return count; }";
    let cases = [
        (
            "for order",
            "for (let once = true; once; callbacks = holder.callbacks, once = false) { callbacks = {}; } ({ run: callbacks.run } = { run });",
            true,
        ),
        (
            "switch fallthrough",
            "switch (holder.kind) { case 0: callbacks = holder.callbacks; case 1: ({ run: callbacks.run } = { run }); }",
            true,
        ),
        (
            "labeled break",
            "outer: while (true) { inner: while (true) { callbacks = holder.callbacks; break inner; } callbacks = {}; break outer; } ({ run: callbacks.run } = { run });",
            false,
        ),
        (
            "finally",
            "outer: while (true) { try { callbacks = holder.callbacks; break outer; } finally { callbacks = {}; } } ({ run: callbacks.run } = { run });",
            false,
        ),
        (
            "continue update",
            "callbacks = holder.callbacks; for (let once = true; once; callbacks = {}, once = false) { continue; } ({ run: callbacks.run } = { run });",
            false,
        ),
        (
            "unreachable",
            "while (true) { break; ({ run: holder.callbacks.run } = { run }); }",
            false,
        ),
    ];
    let mismatches = cases
        .into_iter()
        .filter_map(|(name, body, expected)| {
            let codes = guarantee_codes(&format!("{prefix}{body}{suffix}"));
            let actual = codes.iter().any(|code| code == "FICT-R005");
            (actual != expected || (!expected && !codes.is_empty())).then(|| {
                format!("{name}: expected R005={expected}, got {actual}; diagnostics={codes:?}")
            })
        })
        .collect::<Vec<_>>();
    assert!(mismatches.is_empty(), "{}", mismatches.join("\n"));
}
