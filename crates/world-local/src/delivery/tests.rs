use super::*;
use crate::{Codec, Compression};
use workflow_sdk::{Session, Workflow};

fn reads() -> (usize, usize) {
    (log::ROWS.replace(0), codec::DECODES.replace(0))
}

#[test]
fn warm_turn_reads_and_decodes_only_the_suffix() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let mut world = LocalWorld::open(dir.path())?;
    world.configure(Codec::new(Compression::Zstd, Some(&[7; 32])));
    let id = world.start("sequence", 0)?;
    let request = |jobs| Delivery {
        run_id: id.clone(),
        workflow_name: "sequence".into(),
        expected_seq: None,
        jobs,
    };
    let mut guest = Session::new(|cx: Workflow<Payload>| async move {
        for i in 0..100 {
            cx.step("next", i.into()).await;
        }
        let answer = cx.hook("answer").await;
        cx.sleep(0).await;
        answer
    });
    let mut deliver = |world: &mut LocalWorld, message, fence: Fence| {
        let Input::Deliver { history, turn } = message else {
            unreachable!()
        };
        assert!(history.is_empty());
        fence.commit_retained(world, guest.deliver(history, turn)?)
    };
    let start = world.prepare(request(vec![]))?;
    let (_, mut state) = deliver(&mut world, start.message, start.fence)?;
    reads();
    for id in 0..100 {
        let job = Job::Step {
            id,
            value: 1.into(),
        };
        let (message, fence) = state
            .unwrap()
            .prepare(&mut world, request(vec![Dispatch::Job(job)]))?;
        (_, state) = deliver(&mut world, message, fence)?;
    }
    assert_eq!(reads(), (0, 0));
    world.resume(&id, "answer", "receipt", 42)?;
    reads();
    let receipt = || request(vec![Dispatch::Receipt { receipt: 100 }]);
    let cold = world.prepare(receipt())?;
    assert!(matches!(cold.message, Input::Deliver { history, .. } if history.len() == 101));
    assert_eq!(reads(), (204, 202));

    let (message, fence) = state.unwrap().prepare(&mut world, receipt())?;
    let (_, state) = deliver(&mut world, message, fence)?;
    assert_eq!(reads(), (1, 1));
    let timer = request(vec![Dispatch::Job(Job::Timer { id: 101 })]);
    let (message, fence) = state.unwrap().prepare(&mut world, timer)?;
    let (done, state) = deliver(&mut world, message, fence)?;
    assert_eq!(reads(), (0, 0));
    assert_eq!(done.result, Some(42.into()));
    assert!(state.is_none());
    assert_eq!(world.load(&id)?.history.len(), 103);
    Ok(())
}
