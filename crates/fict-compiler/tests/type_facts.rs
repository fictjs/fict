//! Facts that the bundler takes from the TypeScript project of the application.
use fict_compiler::{
    AnalyzeDiagnosticSeverity, AnalyzeOptions, AnalyzeRequest, COMPILER_PROTOCOL_VERSION,
    CompileRequest, CompilerOptions, analyze, compile,
};
use fict_diagnostics::DiagnosticSeverity;

const FILE: &str = "type-facts.tsx";

/// The byte span of `text`, which occurs once in `source`.
fn span(source: &str, text: &str) -> [u32; 2] {
    let start = source.find(text).expect("text in source");
    assert_eq!(source.rfind(text), Some(start), "{text}");
    [start, start + text.len()].map(|offset| u32::try_from(offset).expect("offset"))
}

/// The findings of a build and of the editor, which must agree.
fn findings(source: &str, options: CompilerOptions) -> Vec<(String, bool)> {
    let compiled = compile(CompileRequest {
        protocol_version: COMPILER_PROTOCOL_VERSION,
        code: source.into(),
        filename: FILE.into(),
        module_id: None,
        public_module_id: None,
        language: None,
        module_kind: None,
        input_source_map: None,
        options: options.clone(),
        metadata: Vec::new(),
        integration_diagnostics: Vec::new(),
        limits: Default::default(),
    });
    assert_eq!(compiled.code.is_empty(), compiled.has_errors());
    let analyzed = analyze(AnalyzeRequest {
        protocol_version: COMPILER_PROTOCOL_VERSION,
        code: source.into(),
        filename: FILE.into(),
        module_id: None,
        language: None,
        module_kind: None,
        options: AnalyzeOptions {
            compiler_options: options,
            ..AnalyzeOptions::default()
        },
        metadata: Vec::new(),
        integration_diagnostics: Vec::new(),
        limits: Default::default(),
    });
    let found: Vec<_> = compiled
        .diagnostics
        .iter()
        .map(|found| {
            let error = found.severity == DiagnosticSeverity::Error;
            (found.code.as_str().to_owned(), error)
        })
        .collect();
    let in_editor: Vec<_> = analyzed
        .diagnostics
        .iter()
        .map(|found| {
            let error = found.severity == AnalyzeDiagnosticSeverity::Error;
            (found.code.clone(), error)
        })
        .collect();
    assert_eq!(found, in_editor);
    found
}

#[test]
fn a_primitive_receiver_has_no_method_that_changes_state() {
    // `shout` is no built-in name, so only its type tells that the call changes nothing.
    let source = "import { $state } from 'fict'; import { next } from './other';
        export function View() { let text = $state('');
          return <p onClick={() => { text = next(); }}>{text.shout()}</p>; }";
    let call = span(source, "text.shout");
    let receiver = [call[0], call[0] + 4];
    let unknown = [("FICT-M".to_owned(), true)];
    assert_eq!(findings(source, CompilerOptions::default()), unknown);
    let options = CompilerOptions {
        primitive_value_spans: vec![receiver],
        ..CompilerOptions::default()
    };
    assert_eq!(findings(source, options), []);
    // A span of anything else proves nothing.
    let options = CompilerOptions {
        primitive_value_spans: vec![span(source, "next()")],
        ..CompilerOptions::default()
    };
    assert_eq!(findings(source, options), unknown);
}

#[test]
fn a_primitive_argument_is_a_copy() {
    let source = "import { $state } from 'fict'; import { format, next } from './other';
        export function View() { let price = $state(next());
          return <p onClick={() => { price = next(); }}>{format(price)}</p>; }";
    let argument = span(source, "(price)");
    let unknown = [("FICT-S002".to_owned(), false)];
    assert_eq!(findings(source, CompilerOptions::default()), unknown);
    let options = CompilerOptions {
        primitive_value_spans: vec![[argument[0] + 1, argument[1] - 1]],
        ..CompilerOptions::default()
    };
    assert_eq!(findings(source, options), []);
}

#[test]
fn an_array_receiver_calls_its_callback_at_once() {
    let source = "import { labels } from './other';
        export function View(props) { return <p>{labels.map(label => props.prefix + label)}</p>; }";
    let call = span(source, "labels.map");
    let unknown = ["FICT-R002", "FICT-R005"].map(|code| (code.to_owned(), false));
    let mut found = findings(source, CompilerOptions::default());
    found.sort();
    assert_eq!(found, unknown);
    let options = CompilerOptions {
        array_receiver_spans: vec![[call[0], call[0] + 6]],
        ..CompilerOptions::default()
    };
    assert_eq!(findings(source, options), []);
}
