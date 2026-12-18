use std::{env, fs, path::PathBuf};

fn main() {
    // Keep the shipping World's literal SQL as the only migration source.
    // Fail the build if the source stops being a list of static SQL literals.
    let path = "../../packages/world-local/src/db/schema.ts";
    println!("cargo:rerun-if-changed={path}");
    let source = fs::read_to_string(path).unwrap();
    let (_, mut rest) = source.split_once("const MIGRATIONS: string[] = [").unwrap();
    let mut migrations = Vec::new();
    while !rest.trim_start().starts_with("];") {
        let (sql, tail) = rest
            .trim_start()
            .strip_prefix('`')
            .unwrap()
            .split_once('`')
            .unwrap();
        assert!(!sql.contains("${") && !sql.contains('\\'));
        migrations.push(sql);
        rest = tail.trim_start().strip_prefix(',').unwrap();
    }
    assert_eq!(
        migrations.len(),
        3,
        "review Local World schema compatibility"
    );
    let out = PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("migrations.rs");
    fs::write(out, format!("const MIGRATIONS: &[&str] = &{migrations:?};")).unwrap();
}
