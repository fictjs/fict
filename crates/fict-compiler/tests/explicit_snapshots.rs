use fict_compiler::{
    COMPILER_PROTOCOL_VERSION, CompileRequest, CompilerOptions, OptimizeLevel, compile,
};
use fict_diagnostics::{DiagnosticSeverity, GuaranteeClass};

fn request(code: &str) -> CompileRequest {
    CompileRequest {
        protocol_version: COMPILER_PROTOCOL_VERSION,
        code: code.into(),
        filename: "explicit-snapshot.tsx".into(),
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
fn strict_explicit_primitive_snapshots_compile_in_every_optimization_profile() {
    for (initial, update, snapshot) in [
        ("1", "count++", "untrack(() => externalFormat(count))"),
        (
            "'one'",
            "count = 'two'",
            "untrack(() => externalFormat(count))",
        ),
        (
            "false",
            "count = true",
            "untrack(() => externalFormat(count))",
        ),
        ("null", "count = 2", "untrack(() => externalFormat(count))"),
        ("1n", "count += 2n", "untrack(() => externalFormat(count))"),
        ("1", "count++", "externalFormat(untrack(() => count))"),
        (
            "1",
            "count++",
            "externalFormat(untrack(function () { return count }))",
        ),
    ] {
        for (optimize, optimize_level) in [
            (false, OptimizeLevel::Safe),
            (true, OptimizeLevel::Safe),
            (true, OptimizeLevel::Full),
        ] {
            let source = format!(
                "import {{ $state, untrack }} from 'fict';
                 import {{ externalFormat }} from 'external';
                 export function Counter() {{
                   let count = $state({initial});
                   const result = {snapshot};
                   {update};
                   return <div>{{result}}</div>;
                 }}"
            );
            let mut input = request(&source);
            input.options.optimize = optimize;
            input.options.optimize_level = optimize_level;
            let result = compile(input);
            assert!(!result.has_errors(), "{source}: {:?}", result.diagnostics);
            assert!(
                !result.code.contains("const result = __fictUseMemo"),
                "{}",
                result.code
            );
            assert!(result.code.contains("untrack("), "{}", result.code);
        }
    }
}

/// The value may not be a copy. The program compiles, and a hint says so.
fn assert_hint(source: &str, codes: &[&str]) {
    let result = compile(request(source));
    assert!(!result.has_errors(), "{source}: {:?}", result.diagnostics);
    assert!(!result.code.is_empty(), "{source}");
    let mut hints = result.diagnostics.iter();
    assert!(
        hints.any(|diagnostic| {
            codes.contains(&diagnostic.code.as_str())
                && diagnostic.severity == DiagnosticSeverity::Info
                && diagnostic.guarantee_class == GuaranteeClass::Advisory
        }),
        "{source}: {:?}",
        result.diagnostics,
    );
}

#[test]
fn primitive_snapshot_bindings_can_cross_unknown_value_boundaries() {
    let source = "import { $state, untrack as snapshot } from 'fict';
        import { consume } from 'external';
        export function Counter() {
          let count = $state(1);
          const captured = snapshot(() => count);
          const alias = captured;
          count++;
          consume(captured);
          consume(alias);
          return <div>{captured}</div>;
        }";
    let result = compile(request(source));
    assert!(result.diagnostics.is_empty(), "{:?}", result.diagnostics);
    assert!(result.code.contains("consume(captured)"), "{}", result.code);
    assert!(result.code.contains("consume(alias)"), "{}", result.code);
}

#[test]
fn untrack_does_not_prove_retained_callbacks_async_work_or_mutable_values() {
    for (initial, setup, expression, code) in [
        // A proven primitive argument is a copy; an object may be kept or mutated.
        ("{}", "", "consume(count)", "FICT-S002"),
        ("{}", "", "untrack(() => consume(count))", "FICT-S002"),
        (
            "1",
            "count = {};",
            "untrack(() => consume(count))",
            "FICT-S002",
        ),
        (
            "1",
            "count({});",
            "untrack(() => consume(count))",
            "FICT-S002",
        ),
        (
            "1",
            "[count] = input;",
            "untrack(() => consume(count))",
            "FICT-S002",
        ),
        (
            "1",
            "for (count of input) {}",
            "untrack(() => consume(count))",
            "FICT-S002",
        ),
        ("1", "", "untrack(() => consume(() => count))", "FICT-R005"),
        ("1", "", "consume(untrack(() => () => count))", "FICT-R005"),
        (
            "1",
            "",
            "untrack(() => Promise.resolve().then(() => count))",
            "FICT-R005",
        ),
        (
            "{}",
            "",
            "untrack(async () => { await ready(); consume(count) })",
            "FICT-S002",
        ),
    ] {
        let source = format!(
            "import {{ $state, untrack }} from 'fict';
             import {{ consume, ready, input }} from 'external';
             export function Counter() {{
               let count = $state({initial}); {setup} {expression}; return <div/>;
             }}"
        );
        assert_hint(&source, &[code]);
    }
}

#[test]
fn unrelated_or_shadowed_untrack_does_not_grant_snapshot_permissions() {
    // Fict's untrack returns a primitive snapshot `consume` may receive; an unrelated function
    // returns an unknown value. Hook state can be written by another module, so it is never
    // proven primitive.
    for source in [
        "import {$state} from 'fict'; import {untrack, consume} from 'external';
         export function Counter() { let count = $state(1);
           consume(untrack(() => count)); return <div/>; }",
        "import {$state, untrack} from 'fict'; import {consume} from 'external';
         export function Counter(untrack) { let count = $state(1);
           consume(untrack(() => count)); return <div/>; }",
        "import {$state, untrack} from 'fict'; import {consume} from 'external';
         export function useCounter() { let count = $state(1);
           untrack(() => consume(count)); return {count}; }",
    ] {
        assert_hint(source, &["FICT-S002", "FICT-R002"]);
    }
}
