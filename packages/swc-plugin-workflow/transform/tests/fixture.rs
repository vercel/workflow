// Built as `swc_workflow_swc116` by ../transform-swc-1.16; same API.
#[cfg(feature = "swc-116")]
extern crate swc_workflow_swc116 as swc_workflow;

use std::path::PathBuf;
use swc_core::ecma::{
    transforms::testing::{FixtureTestConfig, Tester, test_fixture},
    visit::visit_mut_pass,
};
use swc_ecma_parser::Syntax;
use swc_workflow::{StepTransform, TransformMode};

const SIDE_EFFECT_IMPORTS_SOURCE: &str = r#"
    import './setup';
    import { onlyInStep } from './step-dep';
    import { onlyInWorkflow } from './workflow-dep';
    import { used, unused } from './mixed';

    export async function task() { 'use step'; return onlyInStep(used); }
    export async function flow() { 'use workflow'; return onlyInWorkflow(used); }
    export class Point {
        static [Symbol.for('workflow-serialize')](value) { return value; }
        static [Symbol.for('workflow-deserialize')](value) { return value; }
    }
"#;

fn transform_side_effect_imports(mode: TransformMode, preserve: Option<bool>) -> String {
    Tester::run(|tester| {
        let mut transform = StepTransform::new(mode, "input.js".into(), None);
        if let Some(preserve) = preserve {
            transform.set_preserve_side_effect_imports(preserve);
        }
        let program = tester.apply_transform(
            visit_mut_pass(transform),
            "input.js",
            Default::default(),
            Some(true),
            SIDE_EFFECT_IMPORTS_SOURCE,
        )?;
        Ok(tester.print(&program, &tester.comments.clone()))
    })
}

#[test]
fn side_effect_import_option_preserves_only_original_empty_imports() {
    for mode in [TransformMode::Step, TransformMode::Workflow] {
        let default = transform_side_effect_imports(mode.clone(), None);
        let disabled = transform_side_effect_imports(mode.clone(), Some(false));
        let enabled = transform_side_effect_imports(mode.clone(), Some(true));
        assert_eq!(default, disabled, "{mode:?}");
        assert!(!default.contains("./setup"), "{mode:?}: {default}");
        assert!(enabled.contains("./setup"), "{mode:?}: {enabled}");
        assert!(!enabled.contains("unused"), "{mode:?}: {enabled}");
        assert!(enabled.contains("./mixed"), "{mode:?}: {enabled}");
        assert!(
            enabled.contains("workflow-class-registry"),
            "{mode:?}: {enabled}"
        );
        match mode {
            TransformMode::Step => {
                assert!(enabled.contains("./step-dep"));
                assert!(!enabled.contains("./workflow-dep"));
                assert!(enabled.contains("@workflow/core//registeredSteps"));
            }
            TransformMode::Workflow => {
                assert!(!enabled.contains("./step-dep"));
                assert!(enabled.contains("./workflow-dep"));
                assert!(enabled.contains("WORKFLOW_USE_STEP"));
            }
            TransformMode::Detect => unreachable!(),
        }
    }
    // Detect mode never runs DCE, regardless of the option.
    assert_eq!(
        transform_side_effect_imports(TransformMode::Detect, None),
        transform_side_effect_imports(TransformMode::Detect, Some(true))
    );
}

const MODULE_SIDE_EFFECTS_SOURCE: &str = r#"
    globalThis.effects = [];
    Object.defineProperty(globalThis, 'traceGlobal', {
        configurable: true,
        get() { globalThis.effects.push('global getter'); return 1; }
    });
    traceGlobal;
    function initialize() { globalThis.effects.push('call'); return 1; }
    class Instrument { constructor() { globalThis.effects.push('new'); } }
    const Math = { abs() { globalThis.effects.push('shadowed Math'); return 1; } };
    const coercible = {
        [Symbol.toPrimitive]() { globalThis.effects.push('coercion'); return 2; }
    };
    const unusedLiteral = 42;
    const unusedFunction = function() { globalThis.effects.push('not called'); };
    const unusedArrow = () => globalThis.effects.push('not called');
    const mixedPure = 0, mixedEffect = initialize(), mixedTail = 1;
    const unusedNew = new Instrument();
    const unusedMember = { get value() { globalThis.effects.push('member'); return 1; } }.value;
    const unusedMath = Math.abs(-1);
    const unusedCoercion = coercible + 1;
    const { value: unusedGetter } = {
        get value() { globalThis.effects.push('destructure getter'); return 1; }
    };
    const [unusedIterator] = {
        *[Symbol.iterator]() { globalThis.effects.push('iterator'); yield 1; }
    };
    const unusedAwait = await Promise.resolve(globalThis.effects.push('await'));
    export async function task() { 'use step'; return 1; }
    export async function flow() { 'use workflow'; return 2; }
    export class Point {
        static [Symbol.for('workflow-serialize')](value) { return value; }
        static [Symbol.for('workflow-deserialize')](value) { return value; }
    }
"#;

fn transform_module_side_effects(mode: TransformMode, preserve: Option<bool>) -> String {
    Tester::run(|tester| {
        let mut transform = StepTransform::new(mode, "input.js".into(), None);
        if let Some(preserve) = preserve {
            transform.set_preserve_module_side_effects(preserve);
        }
        let program = tester.apply_transform(
            visit_mut_pass(transform),
            "input.js",
            Default::default(),
            Some(true),
            MODULE_SIDE_EFFECTS_SOURCE,
        )?;
        Ok(tester.print(&program, &tester.comments.clone()))
    })
}

#[test]
fn module_side_effect_option_preserves_initialization_and_registrations() {
    use std::process::Command;

    for mode in [TransformMode::Step, TransformMode::Workflow] {
        let default = transform_module_side_effects(mode.clone(), None);
        let disabled = transform_module_side_effects(mode.clone(), Some(false));
        let enabled = transform_module_side_effects(mode.clone(), Some(true));
        assert_eq!(default, disabled, "{mode:?}");
        assert!(!default.contains("mixedEffect"), "{mode:?}: {default}");
        assert!(!default.contains("traceGlobal;"), "{mode:?}: {default}");
        assert!(enabled.contains("traceGlobal;"), "{mode:?}: {enabled}");
        for name in ["unusedLiteral", "unusedFunction", "unusedArrow"] {
            assert!(!enabled.contains(name), "{mode:?}: {enabled}");
        }
        for name in [
            "mixedPure",
            "mixedEffect",
            "mixedTail",
            "unusedNew",
            "unusedMember",
            "unusedMath",
            "unusedCoercion",
            "unusedGetter",
            "unusedIterator",
            "unusedAwait",
        ] {
            assert!(enabled.contains(name), "{mode:?}: {enabled}");
        }
        assert!(
            enabled.contains("workflow-class-registry"),
            "{mode:?}: {enabled}"
        );
        match mode {
            TransformMode::Step => assert!(enabled.contains("@workflow/core//registeredSteps")),
            TransformMode::Workflow => assert!(enabled.contains("WORKFLOW_USE_STEP")),
            TransformMode::Detect => unreachable!(),
        }
        let source = format!(
            r#"
            import assert from 'node:assert/strict';
            globalThis[Symbol.for('WORKFLOW_USE_STEP')] = () => () => {{}};
            globalThis.__private_workflows = new Map();
            {enabled}
            assert.deepEqual(globalThis.effects, [
                'global getter', 'call', 'new', 'member', 'shadowed Math',
                'coercion', 'destructure getter', 'iterator', 'await'
            ]);
            assert.equal(globalThis[Symbol.for('workflow-class-registry')].get(Point.classId), Point);
        "#
        );
        let output = Command::new("node")
            .args(["--input-type=module", "--eval", &source])
            .output()
            .expect("Node.js is required for runtime tests");
        assert!(
            output.status.success(),
            "{mode:?}: {}\n{source}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    assert_eq!(
        transform_module_side_effects(TransformMode::Detect, None),
        transform_module_side_effects(TransformMode::Detect, Some(true))
    );
}

#[test]
fn module_side_effect_option_keeps_only_needed_imports() {
    let source = r#"
        import './setup';
        import type { TypeOnly } from './type-only';
        import { instrument } from './instrument';
        import { missing } from './missing-workflow-only';
        const installed = instrument();
        const unusedWrapped = ((42 as number) satisfies number);
        const unusedCallback = () => missing();
        export async function task(): Promise<number> { 'use step'; return 1; }
        export async function flow(): Promise<TypeOnly> { 'use workflow'; return missing(); }
    "#;
    for mode in [TransformMode::Step, TransformMode::Workflow] {
        for preserve_imports in [false, true] {
            let code = Tester::run(|tester| {
                let mut transform = StepTransform::new(mode.clone(), "input.ts".into(), None);
                transform.set_preserve_module_side_effects(true);
                transform.set_preserve_side_effect_imports(preserve_imports);
                let program = tester.apply_transform(
                    visit_mut_pass(transform),
                    "input.ts",
                    Syntax::Typescript(Default::default()),
                    Some(true),
                    source,
                )?;
                Ok(tester.print(&program, &tester.comments.clone()))
            });
            assert!(code.contains("./instrument"), "{mode:?}: {code}");
            assert_eq!(
                code.contains("./setup"),
                preserve_imports,
                "{mode:?}: {code}"
            );
            assert!(!code.contains("./type-only"), "{mode:?}: {code}");
            assert!(!code.contains("unusedWrapped"), "{mode:?}: {code}");
            assert!(!code.contains("unusedCallback"), "{mode:?}: {code}");
            assert_eq!(
                code.contains("./missing-workflow-only"),
                mode == TransformMode::Workflow,
                "{mode:?}: {code}"
            );
        }
    }
}

fn syntax_for(input: &PathBuf) -> Syntax {
    match input.extension().and_then(|e| e.to_str()) {
        Some("ts") | Some("tsx") => Syntax::Typescript(Default::default()),
        _ => Default::default(),
    }
}

#[testing::fixture("../transform/tests/fixture/**/input.js")]
#[testing::fixture("../transform/tests/fixture/**/input.ts")]
fn step_mode(input: PathBuf) {
    let step_output = input.parent().unwrap().join("output-step.js");
    test_fixture(
        syntax_for(&input),
        &|_| {
            visit_mut_pass(StepTransform::new(
                TransformMode::Step,
                input.file_name().unwrap().to_string_lossy().to_string(),
                None,
            ))
        },
        &input,
        &step_output,
        FixtureTestConfig {
            module: Some(true),
            ..Default::default()
        },
    );
}

#[testing::fixture("../transform/tests/fixture/**/input.js")]
#[testing::fixture("../transform/tests/fixture/**/input.ts")]
fn workflow_mode(input: PathBuf) {
    let workflow_output = input.parent().unwrap().join("output-workflow.js");
    test_fixture(
        syntax_for(&input),
        &|_| {
            visit_mut_pass(StepTransform::new(
                TransformMode::Workflow,
                input.file_name().unwrap().to_string_lossy().to_string(),
                None,
            ))
        },
        &input,
        &workflow_output,
        FixtureTestConfig {
            module: Some(true),
            ..Default::default()
        },
    );
}

#[testing::fixture("../transform/tests/fixture/object-property-step/input.js")]
#[testing::fixture("../transform/tests/fixture/nested-step-block-scope-collision/input.js")]
fn detect_mode_object_property_step(input: PathBuf) {
    let detect_output = input.parent().unwrap().join("output-detect.js");
    test_fixture(
        syntax_for(&input),
        &|_| {
            visit_mut_pass(StepTransform::new(
                TransformMode::Detect,
                input.file_name().unwrap().to_string_lossy().to_string(),
                None,
            ))
        },
        &input,
        &detect_output,
        FixtureTestConfig {
            module: Some(true),
            ..Default::default()
        },
    );
}
