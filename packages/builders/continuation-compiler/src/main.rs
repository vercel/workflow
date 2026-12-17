use std::{collections::BTreeMap, env, fs, path::Path, process::ExitCode};
use workflow_continuation_compiler::{Output, compile};

fn run() -> Result<(), Box<dyn std::error::Error>> {
    let args: Vec<_> = env::args().skip(1).collect();
    let (source, name, output, step_ids) =
        match args.as_slice() {
            [source, name, output] => (source, name, output, None),
            [source, name, output, step_ids] => (source, name, output, Some(step_ids)),
            _ => return Err(
                "usage: workflow-continuation-compiler SOURCE WORKFLOW OUTPUT [STEP_IDS_JSON_FILE]"
                    .into(),
            ),
        };
    let source_path = Path::new(source);
    let source = fs::read_to_string(source_path)?;
    let step_ids: Option<BTreeMap<String, String>> = match step_ids {
        Some(path) => Some(serde_json::from_str(&fs::read_to_string(path)?)?),
        None => None,
    };
    let mode = step_ids.as_ref().map_or(Output::Node, Output::Vercel);
    fs::write(output, compile(&source, source_path, name, mode)?)?;
    Ok(())
}

fn main() -> ExitCode {
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}
