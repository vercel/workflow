#![allow(clippy::not_unsafe_ptr_arg_deref)]

use serde::Deserialize;
use std::path::Path;
use swc_core::{
    ecma::{ast::*, visit::*},
    plugin::{plugin_transform, proxies::TransformPluginProgramMetadata},
};
use swc_workflow::{StepTransform, TransformMode};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct WasmConfig {
    mode: TransformMode,
    /// The module specifier to use for ID generation.
    ///
    /// This should be the canonical import specifier for this file, for example:
    /// - "point@0.0.1" for a class from the `point` npm package
    /// - "@myorg/shared@1.2.3" for a scoped package
    ///
    /// If not provided, the plugin will use "./{relative_path}" format (e.g., "./src/models/Point").
    ///
    /// This enables stable IDs across different export conditions in package.json,
    /// where the same package specifier may resolve to different files depending on
    /// the condition (e.g., "workflow" vs "default").
    module_specifier: Option<String>,
    /// Preserve side-effect-only imports during step/workflow DCE when enabled.
    #[serde(default)]
    preserve_side_effect_imports: bool,
    /// Preserve potentially effectful module variable initialization during DCE.
    #[serde(default)]
    preserve_module_side_effects: bool,
}

#[plugin_transform]
pub fn process_transform(
    mut program: Program,
    metadata: TransformPluginProgramMetadata,
) -> Program {
    let plugin_config: WasmConfig = serde_json::from_str(
        &metadata
            .get_transform_plugin_config()
            .expect("failed to get plugin config for workflow transform"),
    )
    .expect("Should provide plugin config");

    let filename = metadata
        .get_context(&swc_core::plugin::metadata::TransformPluginMetadataContextKind::Filename)
        .unwrap_or_else(|| "unknown".to_string());

    // Try to get cwd and make the path relative
    let cwd =
        metadata.get_context(&swc_core::plugin::metadata::TransformPluginMetadataContextKind::Cwd);

    let relative_filename = if let Some(cwd) = cwd {
        let cwd_path = Path::new(&cwd);
        let file_path = Path::new(&filename);

        // Try to strip the cwd prefix to make it relative
        if let Ok(relative) = file_path.strip_prefix(cwd_path) {
            relative.to_string_lossy().to_string()
        } else {
            // Find common ancestor path
            let cwd_components: Vec<_> = cwd_path.components().collect();
            let file_components: Vec<_> = file_path.components().collect();

            // Find the longest common prefix
            let common_len = cwd_components
                .iter()
                .zip(file_components.iter())
                .take_while(|(a, b)| a == b)
                .count();

            if common_len > 0 {
                // Build relative path from the common ancestor
                let remaining_file: Vec<_> = file_components.into_iter().skip(common_len).collect();
                let relative_path = remaining_file.into_iter().collect::<std::path::PathBuf>();
                relative_path.to_string_lossy().to_string()
            } else {
                filename
            }
        }
    } else {
        filename
    };

    // Normalize path separators to forward slashes for consistent workflow IDs across platforms
    let normalized_filename = relative_filename.replace('\\', "/");

    let mut visitor = StepTransform::new(
        plugin_config.mode,
        normalized_filename,
        plugin_config.module_specifier,
    );
    visitor.set_preserve_side_effect_imports(plugin_config.preserve_side_effect_imports);
    visitor.set_preserve_module_side_effects(plugin_config.preserve_module_side_effects);
    program.visit_mut_with(&mut visitor);
    program
}

#[cfg(test)]
mod tests {
    use super::WasmConfig;

    #[test]
    fn preserve_side_effect_imports_defaults_to_false_and_rejects_unknown_fields() {
        let default: WasmConfig = serde_json::from_str(r#"{"mode":"step"}"#).unwrap();
        assert!(!default.preserve_side_effect_imports);
        assert!(!default.preserve_module_side_effects);
        let enabled: WasmConfig = serde_json::from_str(
            r#"{"mode":"step","preserveSideEffectImports":true,"preserveModuleSideEffects":true}"#,
        )
        .unwrap();
        assert!(enabled.preserve_side_effect_imports);
        assert!(enabled.preserve_module_side_effects);
        let module_only: WasmConfig =
            serde_json::from_str(r#"{"mode":"step","preserveModuleSideEffects":true}"#).unwrap();
        assert!(module_only.preserve_module_side_effects);
        assert!(!module_only.preserve_side_effect_imports);
        assert!(serde_json::from_str::<WasmConfig>(r#"{"mode":"step","unknown":true}"#).is_err());
    }
}
