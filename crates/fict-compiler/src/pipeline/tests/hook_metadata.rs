use super::*;

#[test]
fn preserves_accessor_identity_in_published_hook_returns() {
    let mut input = request(
        r#"
            import { $state } from 'fict';
            export function useDirect() {
                const count = $state(0);
                return count;
            }
            export function useObject(flag) {
                const count = $state(0);
                const alternate = $state(1);
                return {
                    direct: count,
                    conditional: flag ? count : alternate,
                    value: count + 1,
                };
            }
            export function useArray() {
                const count = $state(0);
                return [count];
            }
            export function useDerived() {
                const count = $state(0);
                return count + 1;
            }
            export function useProjected() {
                const rows = $state([{ done: true }]);
                return rows[0].done;
            }
        "#,
        "hook-return-accessors.ts",
    );
    input.options.strict_guarantee = false;
    let result = compile(input);

    assert_eq!(
        result
            .diagnostics
            .iter()
            .filter(|d| d.code.as_str() == "FICT-H002")
            .count(),
        1
    );
    assert!(!result.has_errors(), "{:?}", result.diagnostics);
    assert_eq!(
        result.module_metadata.hooks.get("useDirect"),
        Some(&HookReturnInfo {
            direct_accessor: Some(ReactiveExportKind::Signal),
            ..HookReturnInfo::default()
        })
    );
    assert_eq!(
        result.module_metadata.hooks.get("useObject"),
        Some(&HookReturnInfo {
            object_props: BTreeMap::from([
                ("conditional".into(), ReactiveExportKind::Signal),
                ("direct".into(), ReactiveExportKind::Signal),
            ]),
            ..HookReturnInfo::default()
        })
    );
    assert_eq!(
        result.module_metadata.hooks.get("useArray"),
        Some(&HookReturnInfo {
            array_props: BTreeMap::from([("0".into(), ReactiveExportKind::Signal)]),
            ..HookReturnInfo::default()
        })
    );
    assert!(!result.module_metadata.hooks.contains_key("useDerived"));
    assert!(!result.module_metadata.hooks.contains_key("useProjected"));

    assert!(result.code.contains("return count;"), "{}", result.code);
    assert!(result.code.contains("direct: count"), "{}", result.code);
    assert!(
        result.code.contains("flag ? count : alternate"),
        "{}",
        result.code
    );
    assert!(
        result.code.contains("value: count() + 1"),
        "{}",
        result.code
    );
    assert!(result.code.contains("return [count];"), "{}", result.code);
    assert!(
        result.code.contains("return count() + 1;"),
        "{}",
        result.code
    );
    assert!(
        result.code.contains("return rows()[0].done;"),
        "{}",
        result.code
    );
}
