use workflow_sdk_core::{
    Call, Reply, Resolution,
    spec9::{
        AttributeWriter, Clock, Event, GuestReply, History, HookEnd, HookInterest, HookOptions,
        HookOwner, Kind, Progress, Replay, Resource, ResourceResult, StartHook, Status,
        consumption_order,
        live::{Decision, Input, Invocation, Repair, Session},
    },
};

fn event(slot: u64, kind: Kind<i32>, key: Option<&str>) -> Event<i32> {
    Event {
        event_id: format!("evnt_{slot:026}"),
        run_id: "run".into(),
        spec_version: 9,
        created_at: slot,
        consumed_through: None,
        correlation_id: key.map(str::to_owned),
        kind,
    }
}

#[test]
fn marks_merge_across_pages_and_reject_crossing_a_verified_position() {
    let mut events: Vec<_> = (1..=9).map(|slot| event(slot, Kind::Noop, None)).collect();
    events[3].consumed_through = Some(3);
    events[5].consumed_through = Some(3);
    events[7].consumed_through = Some(5);
    assert_eq!(
        consumption_order(&events, 0).unwrap(),
        [0, 1, 2, 3, 5, 4, 7, 6, 8]
    );
    assert_eq!(
        consumption_order(&events[3..], 3).unwrap(),
        [0, 2, 1, 4, 3, 5]
    );
    assert_eq!(consumption_order(&events[5..], 5).unwrap_err().slot, 6);
    events[7].consumed_through = Some(2);
    assert_eq!(consumption_order(&events, 0).unwrap_err().slot, 8);
    events[7].consumed_through = Some(8);
    assert!(consumption_order(&events, 0).is_err());
    events.remove(2);
    assert_eq!(consumption_order(&events, 0).unwrap_err().slot, 3);
}

fn log(clock: Clock) -> History<i32> {
    // The second call rolls the last Crockford digit. Its creation lands
    // first, as can happen when the writer groups inline starts together.
    let first_ulid = format!("0000000001{}Z", "0".repeat(15));
    let a = format!("step_{first_ulid}");
    let b = format!("step_0000000001{}10", "0".repeat(14));
    let start = |input| Kind::StepStarted {
        step_name: Some("read".into()),
        inline: Some(true),
        input: Some(input),
        attempt: 1,
    };
    let done = |result| Kind::StepCompleted {
        step_name: None,
        result,
    };
    let mut events = vec![
        event(
            1,
            Kind::RunCreated {
                workflow_name: "join".into(),
                deployment_id: "build".into(),
            },
            None,
        ),
        event(2, Kind::RunStarted, None),
        event(3, start(20), Some(&b)),
        event(4, start(10), Some(&a)),
        event(5, Kind::Noop, None),
        event(6, done(7), Some(&b)),
        event(7, done(99), Some(&b)),
        event(8, done(2), Some(&a)),
        event(9, Kind::RunCompleted { output: 9 }, None),
    ];
    events[2].created_at = 10;
    events[4].created_at = 100_000;
    events[7].created_at = 4;
    History {
        run_id: "run".into(),
        start_hook: None,
        spec_version: 11,
        workflow_name: "join".into(),
        deployment_id: "build".into(),
        first_ulid,
        epoch: 1,
        clock,
        seq: events.len() as u64,
        events,
    }
}

fn calls() -> Reply {
    Reply {
        calls: [10, 20]
            .into_iter()
            .map(|input| Call::Step {
                name: "read".into(),
                input,
            })
            .collect(),
        result: None,
    }
}

#[test]
fn an_optimistic_step_attribute_does_not_authorize_a_result() {
    let advance = |attempt, known, started| {
        let mut history = log(Clock::Delivery);
        let start = &history.events[2];
        let key = start.correlation_id.clone().unwrap();
        if started {
            history.events[4] = event(5, start.kind.clone(), Some(&key));
        }
        history.events[2] = event(
            3,
            Kind::AttrSet {
                changes: 42,
                writer: AttributeWriter::Step {
                    step_id: if known { key } else { "unknown".into() },
                    attempt,
                },
                allow_reserved_attributes: None,
            },
            None,
        );
        let mut replay = Replay::new(history).unwrap();
        replay.advance(None).unwrap();
        replay.advance(Some(calls()))
    };
    assert!(
        matches!(advance(1, true, true), Ok(Progress::Activate { turn, .. }) if turn.jobs[0].value == Some(7))
    );
    for (attempt, known) in [(1, false), (0, true), (2, true)] {
        assert!(matches!(advance(attempt, known, true), Err(e) if e.slot == 3));
    }
    assert!(matches!(advance(1, true, false), Err(e) if e.slot == 6));
}

#[test]
fn failed_join_validates_the_remaining_events_without_reentering_the_guest() {
    for (reject, error) in [(true, 7), (true, 8), (false, 7)] {
        let mut history = log(Clock::Delivery);
        history.events[5].kind = Kind::StepFailed {
            step_name: Some("read".into()),
            attempt: 1,
            error: 7,
        };
        history.events[8].kind = Kind::RunFailed { error: 7 };
        let mut replay = Replay::new(history).unwrap();
        replay.advance(None).unwrap();
        assert!(matches!(
            replay.advance(Some(calls())),
            Ok(Progress::Activate { rejected: true, .. })
        ));
        let reply = if reject {
            GuestReply::Failed(error)
        } else {
            GuestReply::Reply(Reply {
                calls: vec![],
                result: Some(error),
            })
        };
        let outcome = replay.advance_guest(Some(reply), None);
        if reject && error == 7 {
            let Progress::Verified(report) = outcome.unwrap() else {
                panic!("unexpected activation")
            };
            assert_eq!(report.status, Status::Failed);
            assert_eq!(report.error, Some(7));
            assert_eq!(report.result, None);
            assert_eq!(report.activations, [2, 6]);
            assert!(report.pending.is_empty() && report.proposed.is_empty());
        } else {
            assert!(
                matches!(outcome, Err(e) if e.slot == 9 && e.reason == "workflow failure diverged")
            );
        }
    }
}

#[test]
fn a_pre_start_refusal_names_only_the_next_attempt() {
    for attempt in [0, 1, 2, 3] {
        let mut history = log(Clock::Delivery);
        history.events.truncate(6);
        history.seq = 6;
        history.events[5].kind = Kind::StepFailed {
            step_name: Some("read".into()),
            attempt,
            error: 42,
        };
        let mut replay = Replay::new(history).unwrap();
        replay.advance(None).unwrap();
        let result = replay.advance(Some(calls()));
        if matches!(attempt, 1 | 2) {
            assert!(matches!(
                result,
                Ok(Progress::Activate { rejected: true, .. })
            ));
        } else {
            assert!(matches!(result, Err(e) if e.reason == "failed step diverged"));
        }
    }
}

#[test]
fn a_workflow_rejection_cannot_skip_a_recorded_call_or_reopen_a_failed_run() {
    let mut history = log(Clock::Delivery);
    history.events.truncate(4);
    history.seq = 4;
    let mut session = Session::one_shot(history).unwrap();
    session.advance(Input::Start).unwrap();
    assert!(matches!(session.advance(Input::Failed(5)), Err(e) if e.slot == 3));

    let mut history = log(Clock::Delivery);
    history.events.truncate(2);
    history.seq = 2;
    let mut session = Session::one_shot(history).unwrap();
    session.advance(Input::Start).unwrap();
    assert!(matches!(
        session.advance(Input::Failed(5)),
        Ok(Progress::Verified(Decision::Fail { error: 5 }))
    ));
    assert!(session.advance(Input::Failed(5)).is_err());
    let mut ended = log(Clock::Delivery);
    ended.events[8].kind = Kind::RunFailed { error: 5 };
    assert!(Session::one_shot(ended).is_err());
}

#[test]
fn a_caught_join_rejection_can_return_after_its_siblings_commit() {
    let mut history = log(Clock::Delivery);
    history.events[5].kind = Kind::StepFailed {
        step_name: Some("read".into()),
        attempt: 1,
        error: 7,
    };
    history.events.truncate(8);
    history.seq = 8;
    let mut session = Session::one_shot(history).unwrap();
    session.advance(Input::Start).unwrap();
    assert!(matches!(
        session.advance(Input::Reply(calls(), HookInterest::default())),
        Ok(Progress::Activate { rejected: true, .. })
    ));
    let caught = Reply {
        calls: vec![],
        result: Some(42),
    };
    let outcome = session.advance(Input::Reply(caught, HookInterest::default()));
    assert!(
        matches!(outcome, Ok(Progress::Verified(Decision::Complete { output: 42, drain })) if drain.is_empty())
    );
}

#[test]
fn one_shot_handoff_cannot_abandon_a_recorded_step() {
    let mut history = log(Clock::Delivery);
    history.events.truncate(6);
    history.seq = 6;
    let mut session = Session::one_shot(history).unwrap();
    session.advance(Input::Start).unwrap();
    session
        .advance(Input::Reply(calls(), HookInterest::default()))
        .unwrap();
    let result = Reply {
        calls: vec![],
        result: Some(7),
    };
    assert!(matches!(
        session.advance(Input::Reply(result, HookInterest::default())),
        Err(err) if err.reason == "one-shot guest abandoned an operation"
    ));
}

#[test]
fn an_orphan_release_uses_the_running_attempt_and_rejects_a_stale_one() {
    for (attempt, valid) in [(None, true), (Some(1), true), (Some(2), false)] {
        let mut history = log(Clock::Delivery);
        history.events.truncate(4);
        let key = history.events[2].correlation_id.clone();
        history.events.push(event(
            5,
            Kind::StepRetrying {
                step_name: Some("read".into()),
                attempt,
                retry_after: None,
            },
            key.as_deref(),
        ));
        history.seq = 5;
        let mut replay = Replay::new(history).unwrap();
        replay.advance(None).unwrap();
        let outcome = replay.advance(Some(calls()));
        if valid {
            let Progress::Verified(report) = outcome.unwrap() else {
                panic!("unexpected activation")
            };
            assert_eq!(report.retries, 1);
            assert_eq!(report.pending[1].starts, 1);
        } else {
            assert!(matches!(outcome, Err(err) if err.reason == "retry diverged"));
        }
    }
}

#[test]
fn displaced_outcome_rebases_only_across_an_inert_or_ordered_insert() {
    for case in [
        "inert",
        "marked",
        "unmarked",
        "mutated",
        "wrong-mark",
        "wrong-time",
        "collision",
        "down",
    ] {
        let mut history = log(Clock::Delivery);
        let mut a = history.events[7].clone();
        history.events.truncate(6);
        history.seq = 6;
        if !matches!(case, "unmarked" | "inert") {
            history.events[5].consumed_through = Some(5);
        }
        let previous = history.events.clone();
        let mut session = Session::new(history).unwrap();
        session.advance(Input::Start).unwrap();
        let Progress::Activate { turn, .. } = session
            .advance(Input::Reply(calls(), HookInterest::default()))
            .unwrap()
        else {
            panic!("missing speculative outcome")
        };
        assert_eq!(
            turn.jobs,
            [Resolution {
                id: 1,
                value: Some(7)
            }]
        );
        session
            .advance(Input::Reply(Reply::default(), HookInterest::default()))
            .unwrap();
        let mut corrected = previous[..5].to_vec();
        let mut b = previous[5].clone();
        b.event_id = format!("evnt_{:026}", 7);
        let mut aliases = vec![(6, 7)];
        match case {
            "mutated" => {
                b.kind = Kind::StepCompleted {
                    step_name: None,
                    result: 42,
                }
            }
            "wrong-mark" => b.consumed_through = Some(4),
            "wrong-time" => b.created_at += 1,
            "collision" => aliases.push((4, 7)),
            "down" => aliases.push((5, 4)),
            _ => {}
        }
        if case == "inert" {
            corrected.extend([event(6, Kind::Noop, None), b, a]);
        } else {
            a.event_id = format!("evnt_{:026}", 6);
            corrected.extend([a, b]);
        }
        let progress = session
            .advance(Input::Repair(Repair {
                after: 3,
                previous: previous[3..].to_vec(),
                corrected: corrected[3..].to_vec(),
                aliases,
                admitted: if case == "inert" { vec![6] } else { vec![] },
            }))
            .unwrap();
        if matches!(case, "marked" | "inert") {
            let Progress::Activate { turn, .. } = progress else {
                panic!("unexpected cold replay: {case}")
            };
            assert_eq!(
                turn.jobs,
                [Resolution {
                    id: 0,
                    value: Some(2)
                }]
            );
            assert_eq!(turn.now_ms, 6);
            let done = Reply {
                calls: vec![],
                result: Some(9),
            };
            assert!(matches!(
                session.advance(Input::Reply(done, HookInterest::default())),
                Ok(Progress::Verified(Decision::Complete { output: 9, .. }))
            ));
        } else {
            assert!(
                matches!(progress, Progress::Verified(Decision::Replay)),
                "{case}"
            );
            assert!(session.advance(Input::Start).is_err());
        }
    }
}

#[test]
fn an_inert_repair_moves_the_physical_cursor_without_waking_the_guest() {
    let mut history = log(Clock::Delivery);
    let a = history.events[7].clone();
    history.events.truncate(6);
    history.seq = 6;
    let b = history.events[5].clone();
    let mut shifted = b.clone();
    shifted.event_id = format!("evnt_{:026}", 7);
    let mut session = Session::new(history).unwrap();
    session.advance(Input::Start).unwrap();
    session
        .advance(Input::Reply(calls(), HookInterest::default()))
        .unwrap();
    session
        .advance(Input::Reply(Reply::default(), HookInterest::default()))
        .unwrap();
    let repair = Repair {
        after: 5,
        previous: vec![b],
        corrected: vec![event(6, Kind::Noop, None), shifted],
        aliases: vec![(6, 7)],
        admitted: vec![6],
    };
    let Progress::Verified(Decision::Suspend(remaining)) =
        session.advance(Input::Repair(repair)).unwrap()
    else {
        panic!("inert insertion reactivated the guest")
    };
    assert_eq!(remaining.len(), 1);
    let Progress::Activate { turn, .. } = session
        .advance(Input::Append {
            after: 7,
            events: vec![a],
        })
        .unwrap()
    else {
        panic!("missed the first outcome after repair")
    };
    assert_eq!(
        turn.jobs,
        [Resolution {
            id: 0,
            value: Some(2)
        }]
    );
}

fn live_prefix(slots: usize) -> (Session<i32>, Vec<Event<i32>>) {
    let mut history = log(Clock::Delivery);
    let tail = history.events.split_off(slots);
    history.seq = slots as u64;
    let mut session = Session::new(history).unwrap();
    assert!(matches!(
        session.advance(Input::Start),
        Ok(Progress::Activate { first_id: 0, .. })
    ));
    (session, tail)
}

#[test]
fn live_fanout_tracks_partial_commits_without_dispatching_recorded_work() {
    let (mut session, tail) = live_prefix(1);
    let Progress::Verified(Decision::Suspend(proposed)) = session
        .advance(Input::Reply(calls(), HookInterest::default()))
        .unwrap()
    else {
        panic!("expected first suspension")
    };
    assert!(matches!(
        proposed.as_slice(),
        [
            Invocation::Step {
                args: 10,
                has_created_event: false,
                ..
            },
            Invocation::Step {
                args: 20,
                has_created_event: false,
                ..
            }
        ]
    ));
    // run_started confirms a speculative activation. Only B's start landed.
    let Progress::Verified(Decision::Suspend(partial)) = session
        .advance(Input::Append {
            after: 1,
            events: tail[..2].to_vec(),
        })
        .unwrap()
    else {
        panic!("a structural event woke the workflow")
    };
    assert!(matches!(
        partial.as_slice(),
        [
            Invocation::Step {
                args: 10,
                has_created_event: false,
                ..
            },
            Invocation::Step {
                args: 20,
                has_created_event: true,
                ..
            }
        ]
    ));
    let Progress::Activate { turn, .. } = session
        .advance(Input::Append {
            after: 3,
            events: tail[2..5].to_vec(),
        })
        .unwrap()
    else {
        panic!("missing B's result")
    };
    assert_eq!(
        turn.jobs,
        [Resolution {
            id: 1,
            value: Some(7)
        }]
    );
    let Progress::Verified(Decision::Suspend(remaining)) = session
        .advance(Input::Reply(Reply::default(), HookInterest::default()))
        .unwrap()
    else {
        panic!("missing outstanding step")
    };
    assert!(matches!(
        remaining.as_slice(),
        [Invocation::Step {
            args: 10,
            has_created_event: true,
            ..
        }]
    ));
    let Progress::Activate { turn, .. } = session
        .advance(Input::Append {
            after: 6,
            events: tail[5..7].to_vec(),
        })
        .unwrap()
    else {
        panic!("missing A's result")
    };
    // A duplicate B result in the next physical tail must stay inert.
    assert_eq!(
        turn.jobs,
        [Resolution {
            id: 0,
            value: Some(2)
        }]
    );
    let done = Reply {
        result: Some(9),
        calls: vec![Call::Sleep { delay_ms: 10 }],
    };
    let Progress::Verified(Decision::Complete { output, drain }) = session
        .advance(Input::Reply(done, HookInterest::default()))
        .unwrap()
    else {
        panic!("fire-and-forget call suspended the workflow")
    };
    assert_eq!(output, 9);
    assert!(matches!(
        drain.as_slice(),
        [Invocation::Wait {
            resume_at: 16,
            has_created_event: false,
            ..
        }]
    ));
    assert!(session.advance(Input::Start).is_err());
}

#[test]
fn live_rejects_invalid_tails_before_any_activation_and_closes_the_session() {
    for case in [
        "offset",
        "slot",
        "run",
        "version",
        "crossing",
        "cancelled",
        "restarted",
        "creation",
    ] {
        let (mut session, tail) = live_prefix(2);
        session
            .advance(Input::Reply(calls(), HookInterest::default()))
            .unwrap();
        let mut events = tail[..5].to_vec();
        // The last event is *after* a settlement. Reject the entire tail
        // before exposing that settlement, even when only its end is bad.
        let last = events.last_mut().unwrap();
        let mut after = 2;
        match case {
            "offset" => after = 1,
            "slot" => last.event_id = format!("evnt_{:026}", 8),
            "run" => last.run_id = "different".into(),
            "version" => last.spec_version = 12,
            "crossing" => last.consumed_through = Some(1),
            "cancelled" => last.kind = Kind::RunCancelled,
            "restarted" => last.kind = Kind::RunStarted,
            "creation" => {
                events[0].kind = Kind::StepCreated {
                    step_name: "other".into(),
                    input: 20,
                    input_unavailable: false,
                }
            }
            _ => unreachable!(),
        }
        assert!(
            session.advance(Input::Append { after, events }).is_err(),
            "{case}"
        );
        assert!(
            session
                .advance(Input::Append {
                    after: 2,
                    events: tail[..5].to_vec()
                })
                .is_err(),
            "{case}"
        );
    }
}

#[test]
fn host_anchors_new_sleeps_but_replay_uses_the_committed_deadline() {
    let mut history = log(Clock::Delivery);
    let id = format!("wait_{}", history.first_ulid);
    history.events.truncate(2);
    history.seq = 2;
    let mut session = Session::new(history).unwrap();
    let Progress::Activate { turn, .. } = session.advance_at(Input::Start, 500).unwrap() else {
        panic!("missing activation")
    };
    assert_eq!(turn.now_ms, 1);
    let sleep = || {
        Input::Reply(
            Reply {
                calls: vec![Call::Sleep { delay_ms: 100 }],
                result: None,
            },
            HookInterest::default(),
        )
    };
    let Progress::Verified(Decision::Suspend(items)) = session.advance(sleep()).unwrap() else {
        panic!("missing timer")
    };
    assert!(matches!(
        items.as_slice(),
        [Invocation::Wait { resume_at: 600, .. }]
    ));
    let mut history = log(Clock::Delivery);
    history.events.truncate(2);
    let mut completion = event(
        4,
        Kind::WaitCompleted {
            resume_at: Some(600),
        },
        Some(&id),
    );
    completion.created_at = 602;
    history.events.extend([
        event(3, Kind::WaitCreated { resume_at: 600 }, Some(&id)),
        completion,
    ]);
    history.seq = 4;
    let mut recovered = Session::new(history).unwrap();
    recovered.advance_at(Input::Start, 2_000).unwrap();
    let Progress::Activate { turn, .. } = recovered.advance(sleep()).unwrap() else {
        panic!("missing completion")
    };
    assert_eq!(turn.now_ms, 602);
    assert_eq!(turn.jobs, [Resolution { id: 0, value: None }]);
}

#[test]
fn recorded_waits_bind_the_completion_but_strict_replay_checks_creation_too() {
    let replay = |strict: bool, deadline| {
        let mut history = log(Clock::Delivery);
        let id = format!("wait_{}", history.first_ulid);
        history.events.truncate(2);
        history.events.extend([
            event(3, Kind::WaitCreated { resume_at: 4 }, Some(&id)),
            event(
                4,
                Kind::WaitCompleted {
                    resume_at: Some(deadline),
                },
                Some(&id),
            ),
        ]);
        history.seq = 4;
        let mut engine = Replay::new(history).unwrap();
        if !strict {
            engine = engine.with_recorded_waits();
        }
        engine.advance(None).unwrap();
        engine.advance(Some(Reply {
            calls: vec![Call::Sleep { delay_ms: 1 }],
            result: None,
        }))
    };
    assert!(matches!(replay(false, 4), Ok(Progress::Activate { .. })));
    assert!(matches!(replay(false, 5), Err(e) if e.slot == 4));
    assert!(matches!(replay(true, 4), Err(e) if e.slot == 3));
}

#[test]
fn live_requires_an_active_run_and_a_matching_start_confirmation() {
    assert!(Session::new(log(Clock::Delivery)).is_err());
    let (mut session, tail) = live_prefix(1);
    session
        .advance(Input::Reply(calls(), HookInterest::default()))
        .unwrap();
    assert!(
        session
            .advance(Input::Append {
                after: 1,
                events: vec![event(2, Kind::Noop, None)]
            })
            .is_err()
    );
    assert!(
        session
            .advance(Input::Append {
                after: 1,
                events: vec![tail[0].clone()]
            })
            .is_err()
    );
    let mut history = log(Clock::Read);
    history.seq = 2;
    history.events.truncate(2);
    assert!(Session::new(history).is_err());
}

#[test]
fn claims_follow_guest_issue_order_and_sealed_slots_never_move_the_clock() {
    for (clock, expected) in [(Clock::Delivery, 6), (Clock::Read, 10)] {
        let mut replay = Replay::new(log(clock)).unwrap();
        let Ok(Progress::Activate { first_id: 0, .. }) = replay.advance(None) else {
            panic!("expected start")
        };
        for (reply, id, value) in [(calls(), 1, 7), (Reply::default(), 0, 2)] {
            let Ok(Progress::Activate {
                first_id: 2,
                turn,
                rejected: false,
                ..
            }) = replay.advance(Some(reply))
            else {
                panic!("expected result")
            };
            assert_eq!(turn.now_ms, expected);
            assert_eq!(
                turn.jobs,
                [Resolution {
                    id,
                    value: Some(value)
                }]
            );
        }
        let Ok(Progress::Verified(report)) = replay.advance(Some(Reply {
            calls: vec![],
            result: Some(9),
        })) else {
            panic!("expected verified result")
        };
        assert_eq!(report.activations, [2, 6, 8]);
        assert_eq!(report.inert, 1);
        assert_eq!(report.status, Status::Completed);
        assert!(replay.advance(None).is_err());
    }
}

#[test]
fn mismatched_input_is_fatal_and_no_later_result_escapes() {
    let mut replay = Replay::new(log(Clock::Delivery)).unwrap();
    replay.advance(None).unwrap();
    let mut changed = calls();
    changed.calls.swap(0, 1);
    let Err(err) = replay.advance(Some(changed)) else {
        panic!("accepted a changed call")
    };
    assert_eq!(err.slot, 3);
    assert!(replay.advance(Some(Reply::default())).is_err());
}

#[test]
fn race_can_return_with_a_recorded_loser_but_cannot_hide_a_changed_call() {
    for extra in [false, true] {
        let mut history = log(Clock::Delivery);
        history.events.truncate(6);
        history
            .events
            .push(event(7, Kind::RunCompleted { output: 7 }, None));
        history.seq = 7;
        let mut replay = Replay::new(history).unwrap();
        replay.advance(None).unwrap();
        replay.advance(Some(calls())).unwrap();
        let result = replay.advance(Some(Reply {
            result: Some(7),
            calls: if extra {
                vec![Call::Step {
                    name: "unrecorded".into(),
                    input: 88,
                }]
            } else {
                vec![]
            },
        }));
        if extra {
            assert!(
                matches!(result,Err(err) if err.reason=="unrecorded call at workflow completion")
            );
        } else {
            assert!(
                matches!(result,Ok(Progress::Verified(report)) if report.abandoned==1 && report.result==Some(7))
            );
        }
    }
}

#[test]
fn attribute_ack_matches_changes_and_flags_without_advancing_delivery_time() {
    for (changes, allow_reserved) in [(17, false), (41, true), (17, true)] {
        let mut history = log(Clock::Delivery);
        history.events.truncate(2);
        history.events.push(event(
            3,
            Kind::AttrSet {
                changes: 17,
                writer: AttributeWriter::Workflow,
                allow_reserved_attributes: Some(true),
            },
            Some(&format!("attr_{}", history.first_ulid)),
        ));
        history.seq = 3;
        let mut replay = Replay::new(history).unwrap();
        replay.advance(None).unwrap();
        let result = replay.advance(Some(Reply {
            calls: vec![Call::SetAttributes {
                changes,
                allow_reserved,
            }],
            result: None,
        }));
        if changes == 17 && allow_reserved {
            let Ok(Progress::Activate { turn, .. }) = result else {
                panic!("missing acknowledgment")
            };
            assert_eq!(turn.now_ms, 1);
            assert_eq!(turn.jobs, [Resolution { id: 0, value: None }]);
        } else {
            assert!(matches!(result, Err(err) if err.slot==3));
        }
    }
}

#[test]
fn webhook_admission_is_part_of_replay_identity() {
    for (requested, recorded) in [(true, false), (false, true), (true, true)] {
        let mut history = log(Clock::Delivery);
        let id = format!("hook_{}", history.first_ulid);
        history.events.truncate(2);
        history.events.push(event(
            3,
            Kind::HookCreated {
                token: "endpoint".into(),
                is_webhook: recorded,
                token_retention_until: None,
            },
            Some(&id),
        ));
        history.seq = 3;
        let mut session = Session::new(history).unwrap();
        session.advance(Input::Start).unwrap();
        let result = session.advance(Input::Reply(
            Reply {
                calls: vec![Call::Hook {
                    token: "endpoint".into(),
                }],
                result: None,
            },
            HookInterest {
                options: vec![(
                    0,
                    HookOptions {
                        is_webhook: requested,
                        ..Default::default()
                    },
                )],
                payloads: vec![0],
                ..Default::default()
            },
        ));
        if requested != recorded {
            assert!(matches!(result, Err(err) if err.slot == 3));
        } else {
            assert!(
                matches!(result, Ok(Progress::Verified(Decision::Suspend(items)))
                if matches!(items.as_slice(), [Invocation::Hook { is_webhook: true, has_created_event: true, .. }]))
            );
        }
    }
}

#[test]
fn live_hook_metadata_belongs_to_the_issued_operation_until_creation() {
    let mut history = log(Clock::Delivery);
    let first = format!("hook_{}", history.first_ulid);
    history.events.truncate(2);
    history.seq = 2;
    let mut session = Session::new(history).unwrap();
    session.advance(Input::Start).unwrap();
    let reply = Reply {
        calls: ["alpha", "beta"]
            .map(|token| Call::Hook {
                token: token.into(),
            })
            .into(),
        result: None,
    };
    let interest = HookInterest {
        payloads: vec![0, 1],
        metadata: vec![(1, 42), (0, 17)],
        ..Default::default()
    };
    let pending = |progress| {
        let Progress::Verified(Decision::Suspend(items)) = progress else {
            panic!("expected pending hooks")
        };
        items
            .into_iter()
            .map(|item| {
                let Invocation::Hook {
                    token, metadata, ..
                } = item
                else {
                    panic!("expected a hook")
                };
                (token, metadata)
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(
        pending(session.advance(Input::Reply(reply, interest)).unwrap()),
        [("alpha".into(), Some(17)), ("beta".into(), Some(42))]
    );
    let created = event(
        3,
        Kind::HookCreated {
            token: "alpha".into(),
            is_webhook: false,
            token_retention_until: None,
        },
        Some(&first),
    );
    assert_eq!(
        pending(
            session
                .advance(Input::Append {
                    after: 2,
                    events: vec![created]
                })
                .unwrap()
        ),
        [("alpha".into(), None), ("beta".into(), Some(42))]
    );
}

#[test]
fn a_prestart_failure_requires_the_unavailable_input_placeholder() {
    for input_unavailable in [true, false] {
        let mut history = log(Clock::Delivery);
        let key = format!("step_{}", history.first_ulid);
        history.events.truncate(2);
        history.events.extend([
            event(
                3,
                Kind::StepCreated {
                    step_name: "accept".into(),
                    input: -1,
                    input_unavailable,
                },
                Some(&key),
            ),
            event(
                4,
                Kind::StepFailed {
                    step_name: Some("accept".into()),
                    error: 42,
                    attempt: 1,
                },
                Some(&key),
            ),
        ]);
        history.seq = 4;
        let mut replay = Replay::new(history).unwrap();
        replay.advance(None).unwrap();
        let step = Reply {
            calls: vec![Call::Step {
                name: "accept".into(),
                input: -1,
            }],
            result: None,
        };
        let outcome = replay.advance(Some(step));
        if input_unavailable {
            assert!(
                matches!(outcome, Ok(Progress::Activate { rejected: true, turn,.. }) if turn.jobs == [Resolution {id: 0,value: Some(42)}])
            );
        } else {
            assert!(outcome.is_err());
        }
    }
}

#[test]
fn live_refuses_a_lock_before_dispatch_on_a_rate_only_run() {
    let mut history = log(Clock::Delivery);
    history.spec_version = 10;
    history.events.truncate(2);
    history.seq = 2;
    let mut session = Session::new(history).unwrap();
    session.advance(Input::Start).unwrap();
    let reply = Reply {
        calls: vec![Call::Resource(Resource::Lock {
            key: "private".into(),
            concurrency: 1,
            lease_ttl_ms: 60_000,
            allow_reserved_key: false,
        })],
        result: None,
    };
    assert!(matches!(
        session.advance(Input::Reply(reply, HookInterest::default())),
        Ok(Progress::Verified(Decision::RequiresSpec(11)))
    ));
    assert!(session.advance(Input::Start).is_err());
}

#[test]
fn release_uses_the_committed_slot_and_rejects_a_different_fence() {
    let mut history = log(Clock::Delivery);
    let key = format!("lock_{}", history.first_ulid);
    history.events.truncate(2);
    history.events.push(event(
        3,
        Kind::LockAcquired {
            key: Some("shared".into()),
            fencing_token: 41,
            lease_expires_at: 60_000,
        },
        Some(&key),
    ));
    history.events[2].spec_version = 11;
    history.seq = 3;
    let mut session = Session::new(history).unwrap();
    session.advance(Input::Start).unwrap();
    let call = |call| {
        Input::Reply(
            Reply {
                calls: vec![Call::Resource(call)],
                result: None,
            },
            HookInterest::default(),
        )
    };
    let held = session
        .advance(call(Resource::Lock {
            key: "shared".into(),
            concurrency: 1,
            lease_ttl_ms: 60_000,
            allow_reserved_key: false,
        }))
        .unwrap();
    assert!(matches!(
        held,
        Progress::Activate {
            resource: Some(ResourceResult::LockAcquired {
                fencing_token: 41,
                ..
            }),
            ..
        }
    ));
    let Progress::Verified(Decision::Suspend(items)) = session
        .advance(call(Resource::Release { acquisition: 0 }))
        .unwrap()
    else {
        panic!("missing release");
    };
    assert!(
        matches!(items.as_slice(), [Invocation::LockRelease { correlation_id, acquired_slot: 3, fencing_token: 41, .. }] if *correlation_id == key)
    );
    let mut released = event(
        4,
        Kind::LockReleased {
            fencing_token: 42,
            released: Some(true),
            lease_expired: None,
        },
        Some(&key),
    );
    released.spec_version = 11;
    assert!(
        matches!(session.advance(Input::Append { after: 3, events: vec![released] }), Err(e) if e.reason == "wrong lock fencing token")
    );
}

#[test]
fn a_rate_reservation_can_move_without_waking_the_guest() {
    let mut history = log(Clock::Delivery);
    history.spec_version = 10;
    let key = format!("rate_{}", history.first_ulid);
    history.events.truncate(2);
    for (slot, kind) in [
        (
            3,
            Kind::RateCreated {
                key: Some("limited".into()),
                acquire_at: 10,
            },
        ),
        (
            4,
            Kind::RateCreated {
                key: Some("limited".into()),
                acquire_at: 20,
            },
        ),
        (
            5,
            Kind::RateFailed {
                key: Some("limited".into()),
                acquire_at: Some(30),
            },
        ),
    ] {
        let mut e = event(slot, kind, Some(&key));
        e.spec_version = 10;
        history.events.push(e);
    }
    history.seq = 5;
    let mut replay = Replay::new(history).unwrap();
    replay.advance(None).unwrap();
    let reply = Reply {
        calls: vec![Call::Resource(Resource::Rate {
            key: "limited".into(),
            limit: 1,
            period_ms: 10,
            burst: None,
            expires_at: 20,
            allow_reserved_key: false,
        })],
        result: None,
    };
    assert!(matches!(
        replay.advance(Some(reply)),
        Ok(Progress::Activate {
            resource: Some(ResourceResult::RateFailed {
                acquire_at: Some(30)
            }),
            ..
        })
    ));
}

#[test]
fn early_start_receipts_stay_ahead_of_takeover_without_moving_the_clock_on_loss() {
    let mut history = log(Clock::Delivery);
    history.run_id = "wrun_owner".into();
    history.start_hook = Some(StartHook {
        hook_id: "hook_owner".into(),
        token: "inbox".into(),
        token_retention_until: None,
    });
    history.events.truncate(1);
    let owner = HookOwner {
        run_id: "wrun_other".into(),
        hook_id: Some("hook_other".into()),
    };
    history.events.extend([
        event(
            2,
            Kind::HookReceived {
                token: None,
                payload: 10,
            },
            Some("hook_owner"),
        ),
        event(3, Kind::RunStarted, None),
        event(
            4,
            Kind::HookReceived {
                token: None,
                payload: 20,
            },
            Some("hook_owner"),
        ),
        event(
            5,
            Kind::HookDisposed {
                force_claimed_by: Some(owner.clone()),
            },
            Some("hook_owner"),
        ),
        event(
            6,
            Kind::WaitCreated { resume_at: 7 },
            Some(&format!("wait_{}", history.first_ulid)),
        ),
        event(
            7,
            Kind::WaitCompleted { resume_at: Some(7) },
            Some(&format!("wait_{}", history.first_ulid)),
        ),
    ]);
    history.seq = history.events.len() as u64;
    for row in &mut history.events {
        row.run_id.clone_from(&history.run_id);
    }
    history.events[4].created_at = 100;
    let mut session = Session::new(history).unwrap();
    session.advance(Input::Start).unwrap();
    let reply = |calls| Reply {
        calls,
        result: None,
    };
    let wait = Input::Reply(
        reply(vec![Call::Sleep { delay_ms: 6 }]),
        HookInterest::default(),
    );
    assert!(matches!(
        session.advance(wait),
        Ok(Progress::Activate { .. })
    ));
    let mut calls = vec![Call::Hook {
        token: "inbox".into(),
    }];
    for (expected, source) in [(Some(10), Some(2)), (Some(20), Some(4)), (None, None)] {
        let interest = HookInterest {
            payloads: vec![1],
            ..Default::default()
        };
        let next = Input::Reply(reply(std::mem::take(&mut calls)), interest);
        let Progress::Activate {
            turn,
            hook_end,
            hook_slot,
            ..
        } = session.advance(next).unwrap()
        else {
            panic!("missing start receipt");
        };
        assert_eq!(hook_slot, source);
        assert_eq!(
            turn.jobs,
            [Resolution {
                id: 1,
                value: expected
            }]
        );
        assert_eq!(turn.now_ms, 7);
        if expected.is_some() {
            assert!(hook_end.is_none());
        } else {
            assert!(matches!(hook_end, Some(HookEnd::Taken(by)) if by == owner));
        }
    }
}

#[test]
fn registration_and_buffered_payloads_are_distinct_and_claimed_in_order() {
    let mut history = log(Clock::Delivery);
    let hook = format!("hook_{}", history.first_ulid);
    let step = "step_00000000010000000000000010";
    history.events.truncate(2);
    history.events.extend([
        event(
            3,
            Kind::HookCreated {
                token: "review".into(),
                is_webhook: false,
                token_retention_until: None,
            },
            Some(&hook),
        ),
        event(
            4,
            Kind::HookReceived {
                token: None,
                payload: 17,
            },
            Some(&hook),
        ),
        event(
            5,
            Kind::HookReceived {
                token: None,
                payload: 25,
            },
            Some(&hook),
        ),
        event(
            6,
            Kind::StepStarted {
                step_name: Some("read".into()),
                attempt: 1,
                inline: Some(true),
                input: Some(2),
            },
            Some(step),
        ),
        event(
            7,
            Kind::StepCompleted {
                step_name: None,
                result: 1,
            },
            Some(step),
        ),
        event(8, Kind::RunCompleted { output: 42 }, None),
    ]);
    // An unobserved receipt's time cannot leak into the step's activation.
    history.events[3].created_at = 50;
    history.seq = history.events.len() as u64;
    let mut replay = Replay::new(history).unwrap();
    replay.advance(None).unwrap();
    let start = Reply {
        calls: vec![
            Call::Hook {
                token: "review".into(),
            },
            Call::Step {
                name: "read".into(),
                input: 2,
            },
        ],
        result: None,
    };
    let registration = HookInterest {
        registrations: vec![0],
        payloads: vec![],
        ..Default::default()
    };
    let wait = || HookInterest {
        registrations: vec![],
        payloads: vec![0],
        ..Default::default()
    };
    for (reply, interest, id, value, now) in [
        (start, registration, 0, None, 3),
        (Reply::default(), HookInterest::default(), 1, Some(1), 7),
        (Reply::default(), wait(), 0, Some(17), 50),
        (Reply::default(), wait(), 0, Some(25), 50),
    ] {
        let Progress::Activate { turn, .. } = replay
            .advance_with_hooks(Some(reply), Some(interest))
            .unwrap()
        else {
            panic!("missing delivery")
        };
        assert_eq!(turn.now_ms, now);
        assert_eq!(turn.jobs, [Resolution { id, value }]);
    }
    let done = Reply {
        calls: vec![],
        result: Some(42),
    };
    let Progress::Verified(report) = replay
        .advance_with_hooks(Some(done), Some(HookInterest::default()))
        .unwrap()
    else {
        panic!("unexpected activation")
    };
    assert_eq!(report.activations, [2, 3, 7, 4, 5]);
}
