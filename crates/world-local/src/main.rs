use anyhow::{Context, Result};
use std::{env, io};
use workflow_sdk_world_local::{LocalWorld, Request};

fn main() -> Result<()> {
    let dir = env::args_os()
        .nth(1)
        .context("expected an explicit Local World data directory")?;
    let request: Request = serde_json::from_reader(io::stdin().lock())?;
    let mut world = LocalWorld::open(dir)?;
    serde_json::to_writer(io::stdout().lock(), &request.execute(&mut world)?)?;
    Ok(())
}
