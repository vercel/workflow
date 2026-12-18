fn main() {
    if std::env::var("CARGO_CFG_TARGET_ARCH").unwrap() != "wasm32" {
        #[cfg(feature = "node")]
        napi_build::setup();
        #[cfg(feature = "python")]
        pyo3_build_config::add_extension_module_link_args();
    }
}
