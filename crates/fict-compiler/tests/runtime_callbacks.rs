use fict_compiler::{COMPILER_PROTOCOL_VERSION, CompileRequest, CompilerOptions, compile};
use fict_diagnostics::DiagnosticSeverity;

fn request(imports: &str, setup: &str, expression: &str) -> CompileRequest {
    module(format!(
        "import {{$state}} from 'fict'; {imports};
         export function Counter(props) {{
           let count = $state(1); {setup}
           const selected = {expression};
           return <button onClick={{() => count++}}>{{selected(1) ? 'yes' : 'no'}}</button>;
         }}"
    ))
}

fn module(code: String) -> CompileRequest {
    CompileRequest {
        protocol_version: COMPILER_PROTOCOL_VERSION,
        code,
        filename: "runtime-callbacks.tsx".into(),
        module_id: None,
        public_module_id: None,
        language: None,
        module_kind: None,
        input_source_map: None,
        options: CompilerOptions::default(),
        metadata: Vec::new(),
        integration_diagnostics: Vec::new(),
        limits: Default::default(),
    }
}

#[test]
fn selector_sources_follow_intact_runtime_imports_and_aliases() {
    for (imports, setup, expression) in [
        (
            "import {createSelector} from 'fict'",
            "",
            "createSelector(() => count)",
        ),
        (
            "import {createSelector as select} from 'fict'",
            "",
            "select(() => count)",
        ),
        (
            "import {createSelector} from 'fict'",
            "const select = createSelector;",
            "select(() => count)",
        ),
        (
            "import * as runtime from 'fict'",
            "",
            "runtime.createSelector(() => count)",
        ),
        (
            "import * as runtime from 'fict/advanced'",
            "const select = runtime.createSelector;",
            "select(() => count)",
        ),
        (
            "import {createSelector} from 'fict'",
            "const source = () => count;",
            "createSelector(source, (key, value) => key === value)",
        ),
        (
            "import {createSelector} from 'fict'",
            "",
            "createSelector(function () { return count })",
        ),
    ] {
        let result = compile(request(imports, setup, expression));
        assert!(
            !result.has_errors(),
            "{imports} {setup} {expression}: {:?}",
            result.diagnostics
        );
        assert!(
            !result.code.contains("const selected = __fictUseMemo"),
            "{}",
            result.code
        );
    }
}

#[test]
fn selector_contract_does_not_cover_unknown_or_deferred_callbacks() {
    for (imports, setup, expression, error) in [
        // Setup calls an unknown function once and uses its result.
        (
            "import {createSelector} from 'external'",
            "",
            "createSelector(() => count)",
            Some("FICT-R006"),
        ),
        // `props.select` makes the declaration a derived value, which follows `count` as well.
        (
            "import {createSelector} from 'fict'",
            "const select = props.select;",
            "select(() => count)",
            None,
        ),
        (
            "import {createSelector} from 'fict'",
            "let select = createSelector; select = props.select;",
            "select(() => count)",
            Some("FICT-R006"),
        ),
        (
            "import {createSelector} from 'fict'",
            "const api = {createSelector}; api.createSelector = props.select;",
            "api.createSelector(() => count)",
            Some("FICT-R006"),
        ),
        // The selector does not follow what its source reads after an `await`.
        (
            "import {createSelector} from 'fict'",
            "",
            "createSelector(async () => { await Promise.resolve(); return count })",
            Some("FICT-R005"),
        ),
        (
            "import {createSelector} from 'fict'",
            "",
            "createSelector(function* () { yield count })",
            None,
        ),
        (
            "import {createSelector} from 'fict'",
            "",
            "createSelector(() => { setTimeout(() => count); return count })",
            None,
        ),
        // It does not follow what only the comparison reads either.
        (
            "import {createSelector} from 'fict'",
            "",
            "createSelector(() => count, (key, value) => key === value + count)",
            None,
        ),
        (
            "import {createSelector} from 'fict'",
            "let limit = $state(1); props.reset(() => limit++);",
            "createSelector(() => count, (key, value) => key === value + limit)",
            Some("FICT-R005"),
        ),
    ] {
        let result = compile(request(imports, setup, expression));
        let errors: Vec<_> = result
            .diagnostics
            .iter()
            .filter(|diagnostic| diagnostic.severity == DiagnosticSeverity::Error)
            .map(|diagnostic| diagnostic.code.as_str())
            .collect();
        assert_eq!(
            errors.first().copied(),
            error,
            "{imports} {setup} {expression}: {:?}",
            result.diagnostics
        );
        assert!(errors.iter().all(|&code| Some(code) == error));
        assert_eq!(result.code.is_empty(), error.is_some());
        assert!(
            result
                .diagnostics
                .iter()
                .any(|diagnostic| matches!(diagnostic.code.as_str(), "FICT-R002" | "FICT-R005")),
            "{:?}",
            result.diagnostics
        );
    }
}

#[test]
fn external_runtime_names_do_not_prove_implicit_state_snapshots() {
    // A proven primitive is a copy for any callee. Any callee but a real runtime host may keep an
    // object, which is worth a hint.
    for host in ["createSelector", "createMemo", "createEffect", "render"] {
        let result = compile(request(
            &format!("import {{{host}}} from 'external'"),
            "let record = $state({ count });",
            &format!("{host}(record)"),
        ));
        assert!(!result.has_errors(), "{host}: {:?}", result.diagnostics);
        assert!(
            result.diagnostics.iter().any(|diagnostic| {
                diagnostic.code.as_str() == "FICT-S002"
                    && diagnostic.severity == DiagnosticSeverity::Info
            }),
            "{host}: {:?}",
            result.diagnostics
        );
    }
}

#[test]
fn snapshot_aliases_preserve_the_explicit_boundary_contract() {
    for (imports, setup, expression) in [
        (
            "import {untrack} from 'fict'",
            "const snapshot = untrack;",
            "snapshot(() => count)",
        ),
        (
            "import * as runtime from 'fict'",
            "",
            "runtime.untrack(() => count)",
        ),
        (
            "import * as runtime from 'fict'",
            "const snapshot = runtime.untrack;",
            "snapshot(() => count)",
        ),
    ] {
        let input = request(imports, setup, &format!("props.consume({expression})"));
        let result = compile(input);
        assert!(
            !result.has_errors(),
            "{expression}: {:?}",
            result.diagnostics
        );
    }
}

#[test]
fn synchronous_runtime_hosts_do_not_own_reactive_async_continuations() {
    for (host, error) in [
        ("untrack", None),
        ("startTransition", None),
        // Setup keeps the first promise.
        ("batch", Some("FICT-R006")),
        // The effect does not run again when `count` changes.
        ("createEffect", Some("FICT-R005")),
    ] {
        let result = compile(request(
            &format!("import {{{host}}} from 'fict'"),
            "",
            &format!("{host}(async () => {{ await Promise.resolve(); return count }})"),
        ));
        assert!(
            result
                .diagnostics
                .iter()
                .any(|diagnostic| diagnostic.code.as_str() == "FICT-R005"),
            "{host}: {:?}",
            result.diagnostics
        );
        let mut errors = result.diagnostics.iter();
        let found = errors.find(|diagnostic| diagnostic.severity == DiagnosticSeverity::Error);
        assert_eq!(found.map(|found| found.code.as_str()), error, "{host}");
        assert_eq!(result.code.is_empty(), error.is_some());
    }
    let result = compile(request(
        "import {untrack} from 'fict'",
        "const captured = untrack(() => count);",
        "Promise.resolve().then(async () => { await Promise.resolve(); return captured })",
    ));
    assert!(!result.has_errors(), "{:?}", result.diagnostics);

    for (expression, error) in [
        (
            "Promise.resolve().then(() => [captured, count])",
            Some("FICT-R006"),
        ),
        ("createSelector(() => count, record)", None),
    ] {
        let result = compile(request(
            "import {untrack, createSelector} from 'fict'",
            "const captured = untrack(() => count); let record = $state({ count });",
            expression,
        ));
        let mut errors = result.diagnostics.iter();
        let found = errors.find(|diagnostic| diagnostic.severity == DiagnosticSeverity::Error);
        assert_eq!(
            found.map(|found| found.code.as_str()),
            error,
            "{expression}: {:?}",
            result.diagnostics
        );
        assert!(!result.diagnostics.is_empty(), "{expression}");
    }
}

#[test]
fn effects_that_only_look_for_a_missing_element_are_reported() {
    let optional = "<div>{open && <p ref={box} />}</div>";
    let always = "<p ref={box} />";
    for (effect, view, reported) in [
        (
            "$effect(() => { if (!box.current) return; draw(box.current, count) })",
            optional,
            true,
        ),
        (
            "$effect(() => { box.current?.setAttribute('title', String(count)) })",
            optional,
            true,
        ),
        // A write into the element does not make the ref itself state.
        (
            "$effect(() => { if (box.current != null) box.current.title = `n${count}` })",
            optional,
            true,
        ),
        (
            "const paint = element => { if (element) draw(element, count) }; $effect(() => paint(box.current))",
            optional,
            true,
        ),
        // Setup runs this callback before any element exists.
        (
            "createEffect(() => { if (!box.current) return; draw(box.current, count) })",
            always,
            true,
        ),
        (
            "$effect(() => { if (!box.current) return; draw(box.current, count) })",
            always,
            false,
        ),
        (
            "$effect(() => { if (!open || !box.current) return; draw(box.current, count) })",
            optional,
            false,
        ),
        (
            "$effect(() => { const n = count; if (box.current) draw(box.current, n) })",
            optional,
            false,
        ),
        // A run without the element still reads state.
        (
            "$effect(() => { if (!box.current) { log(count); return } draw(box.current, count) })",
            optional,
            false,
        ),
        // Other code can set the ref.
        (
            "register(box); $effect(() => { if (box.current) draw(box.current, count) })",
            optional,
            false,
        ),
    ] {
        let source = format!(
            "import {{$state,$effect,createEffect,createRef}} from 'fict'; import {{draw,log,register}} from './canvas';
            export function App() {{ let count = $state(0); let open = $state(false); const box = createRef(); {effect};
            return <main onClick={{() => {{ count++; open = !open }}}}>{view}</main>; }}"
        );
        let result = compile(module(source));
        let errors: Vec<_> = result
            .diagnostics
            .iter()
            .filter(|diagnostic| diagnostic.severity == DiagnosticSeverity::Error)
            .collect();
        assert_eq!(errors.len(), usize::from(reported), "{effect}: {errors:?}");
        for error in errors {
            assert_eq!(error.code.as_str(), "FICT-R005");
            assert!(error.message.contains(" `count` "), "{}", error.message);
        }
    }
}
