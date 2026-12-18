//! Compare read paths on the same encrypted, reopened SQLite database.
use std::time::Instant;

use anyhow::Result;
use workflow_sdk::{Effect, Job, Record, Turn};
use workflow_sdk_world_local::{Codec, Compression, Format, LocalWorld, Payload};

fn measure(completed: u32) -> Result<()> {
    let dir = tempfile::tempdir()?;
    let open = || -> Result<LocalWorld> {
        let mut world = LocalWorld::open(dir.path())?;
        world.configure(Codec::new(Compression::Zstd, Some(&[8; 32])).with_format(Format::Cbor));
        Ok(world)
    };
    let mut world = open()?;
    let id = world.start("sequence", 0)?;
    let now_ms = world.load(&id)?.now_ms;
    let turn = |i: u32| Record {
        turn: Turn {
            now_ms,
            jobs: i
                .checked_sub(1)
                .map(|id| Job::Step {
                    id,
                    value: Payload::from(i as i32),
                })
                .into_iter()
                .collect(),
        },
        effects: vec![Effect::Step {
            id: i,
            name: "next".into(),
            input: Payload::from(i as i32),
        }],
        result: None,
        terminal: None,
    };
    let mut seq = 1;
    for i in 0..completed {
        seq = world.commit(&id, seq, &turn(i))?.seq;
    }
    let cut = world.commit_checkpoint(&id, seq, &turn(completed))?;
    let next = turn(completed + 1);
    let tip = world.commit_checkpoint(&id, cut.seq, &next)?;
    drop(world);
    let mut world = open()?;
    let mut samples = [vec![], vec![], vec![]];
    for round in 0..33 {
        for offset in 0..3 {
            let case = (round + offset) % 3;
            let start = Instant::now();
            let (seq, history) = if case == 0 {
                let state = world.load(&id)?;
                (state.seq, state.history)
            } else {
                let state = world.load_after(&id, if case == 1 { &cut } else { &tip })?;
                (state.seq, state.history)
            };
            let elapsed = start.elapsed().as_nanos();
            assert_eq!(seq, tip.seq);
            assert_eq!(history.len(), [completed as usize + 2, 1, 0][case]);
            if case != 2 {
                assert_eq!(history.last(), Some(&next));
            }
            if round >= 3 {
                samples[case].push(elapsed);
            }
        }
    }
    let [full, one, exact] = samples.map(|mut times| {
        times.sort_unstable();
        (times[14] + times[15]) as f64 / 2000.0
    });
    println!(
        "{completed} prior steps: full {full:.1} µs, one turn {one:.1} µs, exact {exact:.1} µs"
    );
    Ok(())
}

fn main() -> Result<()> {
    for completed in [0, 100, 1000] {
        measure(completed)?;
    }
    Ok(())
}
