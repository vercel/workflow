use workflow_sdk_core::spec9::writer::{
    Action, Failure, Input, Intent, Key, Plan, Resend, Writer, batch,
};

fn creation(id: &str) -> Key {
    Key {
        event_type: "step_created".into(),
        correlation_id: Some(id.into()),
    }
}

fn batch_of(ids: &[&str]) -> Input {
    Input::QueueBatch {
        items: ids
            .iter()
            .map(|id| batch::Item {
                key: creation(id),
                payload_bytes: 1,
            })
            .collect(),
        event_count: None,
    }
}

#[test]
fn batch_limits_account_for_metadata_and_do_not_strand_an_oversized_item() {
    assert_eq!(batch::chunks([0; 65]), [64, 65]);
    let room = batch::MAX_BYTES - 2 * 1024;
    assert_eq!(batch::chunks([0, room, 0]), [2, 3]);
    assert_eq!(batch::chunks([0, room + 1, 0]), [1, 2, 3]);
    assert_eq!(batch::chunks([1, u64::MAX, 1]), [1, 2, 3]);
    assert!(Writer::default().advance(batch_of(&["a", "a"])).is_err());
}

#[test]
fn a_partial_batch_advances_the_fence_by_allocation_not_by_successes() {
    for (allocated, next) in [(None, 5), (Some(1), 4)] {
        let mut w = Writer::default();
        w.advance(load(5, 3)).unwrap();
        let pending = w.advance(batch_of(&["a", "b", "c"])).unwrap();
        assert_eq!((pending.awaited, pending.predicted), (3, 9));
        plan(&mut w, 1);
        let echo = w
            .advance(Input::Observe {
                slot: 6,
                key: Some(creation("c")),
            })
            .unwrap();
        assert_eq!(echo.predicted, 9);
        let receipt = w
            .advance(Input::BatchAccepted {
                ticket: 1,
                results: vec![
                    Some(batch::Receipt {
                        key: creation("a"),
                        slot: 4,
                    }),
                    None,
                    Some(batch::Receipt {
                        key: creation("c"),
                        slot: 6,
                    }),
                ],
                allocated,
                has_more: true,
            })
            .unwrap();
        assert_eq!(
            receipt.action,
            Action::BatchAccepted {
                fresh: vec![false, false, true]
            }
        );
        let t = queue(&mut w, "step_started", false);
        let send = plan(&mut w, t);
        assert_eq!((send.expected_seq_in_band, send.event_count), (next, 5));
    }
}

#[test]
fn malformed_batch_acknowledgments_never_release_the_next_ticket() {
    for results in [
        vec![None],
        vec![
            Some(batch::Receipt {
                key: creation("b"),
                slot: 6,
            }),
            None,
        ],
        vec![
            Some(batch::Receipt {
                key: creation("a"),
                slot: 7,
            }),
            Some(batch::Receipt {
                key: creation("b"),
                slot: 6,
            }),
        ],
    ] {
        let mut w = Writer::default();
        w.advance(load(5, 3)).unwrap();
        w.advance(batch_of(&["a", "b"])).unwrap();
        let next = queue(&mut w, "step_started", false);
        plan(&mut w, 1);
        assert!(
            w.advance(Input::BatchAccepted {
                ticket: 1,
                results,
                allocated: None,
                has_more: false
            })
            .is_err()
        );
        assert_eq!(w.advance(begin(next)).unwrap().action, Action::Halted);
    }
}

fn load(seq: u64, seq_in_band: u64) -> Input {
    Input::Load {
        seq,
        seq_in_band,
        keep_fence: false,
    }
}

fn key(name: &str) -> Key {
    Key {
        event_type: name.into(),
        correlation_id: Some("one".into()),
    }
}

fn queue(writer: &mut Writer, name: &str, ahead: bool) -> u64 {
    let view = writer
        .advance(Input::Queue(Intent {
            key: key(name),
            event_count: Some(3),
            consumed_through: ahead.then_some(3),
            required: ahead,
            ahead,
        }))
        .unwrap();
    let Action::Queued(ticket) = view.action else {
        panic!("not queued")
    };
    ticket
}

fn begin(ticket: u64) -> Input {
    Input::Begin {
        ticket,
        committed_start: false,
    }
}

fn plan(writer: &mut Writer, ticket: u64) -> Plan {
    let Action::Write(plan) = writer.advance(begin(ticket)).unwrap().action else {
        panic!("not sent")
    };
    plan
}

fn accepted(ticket: u64, name: &str, slot: u64, has_more: bool) -> Input {
    Input::Accepted {
        ticket,
        slot: Some(slot),
        key: Some(key(name)),
        allocated: None,
        has_more,
    }
}

#[test]
fn conflict_can_only_acknowledge_creation_of_the_same_hook() {
    for (request, correlation, valid) in [
        ("hook_created", "one", true),
        ("hook_created", "two", false),
        ("hook_disposed", "one", false),
    ] {
        let mut writer = Writer::default();
        writer.advance(load(3, 3)).unwrap();
        let ticket = queue(&mut writer, request, false);
        plan(&mut writer, ticket);
        let result = writer.advance(Input::Accepted {
            ticket,
            slot: Some(4),
            key: Some(Key {
                event_type: "hook_conflict".into(),
                correlation_id: Some(correlation.into()),
            }),
            allocated: Some(1),
            has_more: false,
        });
        assert_eq!(result.is_ok(), valid);
        if let Ok(view) = result {
            assert_eq!(view.expected, Some(4));
        }
    }
}

#[test]
fn out_of_band_slots_and_feed_echoes_do_not_change_the_fence() {
    let mut writer = Writer::default();
    writer.advance(load(5, 3)).unwrap();
    let start = queue(&mut writer, "step_started", false);
    let outcome = queue(&mut writer, "step_completed", true);
    let first = plan(&mut writer, start);
    assert_eq!((first.event_count, first.expected_seq_in_band), (5, 3));
    let receipt = writer
        .advance(Input::Observe {
            slot: 6,
            key: Some(key("hook_received")),
        })
        .unwrap();
    assert_eq!(
        (
            receipt.highest,
            receipt.expected,
            receipt.predicted,
            receipt.awaited
        ),
        (6, Some(3), 9, 1)
    );
    let echo = writer
        .advance(Input::Observe {
            slot: 7,
            key: Some(key("step_started")),
        })
        .unwrap();
    assert_eq!(echo.predicted, 9);
    let ack = writer
        .advance(accepted(start, "step_started", 7, false))
        .unwrap();
    assert_eq!(ack.action, Action::Accepted { fresh: true });
    assert_eq!((ack.expected, ack.predicted, ack.awaited), (Some(4), 9, 0));
    let second = plan(&mut writer, outcome);
    assert_eq!(
        (
            second.event_count,
            second.expected_seq_in_band,
            second.consumed_through
        ),
        (7, 4, Some(3))
    );
}

#[test]
fn a_read_position_cannot_skip_unknown_slots_or_rewind_consumption_order() {
    for (cursor, mark) in [(7, 4), (5, 2), (5, 7)] {
        let mut w = Writer::default();
        w.advance(load(4, 3)).unwrap();
        let t = queue(&mut w, "step_completed", true);
        plan(&mut w, t);
        w.advance(accepted(t, "step_completed", 5, false)).unwrap();
        let Action::Queued(next) = w
            .advance(Input::Queue(Intent {
                key: key("step_started"),
                event_count: Some(cursor),
                consumed_through: Some(mark),
                required: true,
                ahead: true,
            }))
            .unwrap()
            .action
        else {
            panic!("not queued")
        };
        assert!(w.advance(begin(next)).is_err());
        assert_eq!(w.advance(load(8, 5)).unwrap().action, Action::Halted);
    }
}

#[test]
fn incomplete_reports_and_duplicate_acknowledgments_do_not_skip_a_gap() {
    let mut w = Writer::default();
    w.advance(load(5, 3)).unwrap();
    let t = queue(&mut w, "step_started", false);
    plan(&mut w, t);
    let partial = w.advance(accepted(t, "step_started", 8, true)).unwrap();
    assert_eq!((partial.highest, partial.expected), (8, Some(4)));
    let t = queue(&mut w, "hook_received", false);
    assert_eq!(plan(&mut w, t).event_count, 5);
    let duplicate = w.advance(accepted(t, "hook_received", 4, false)).unwrap();
    assert_eq!(duplicate.action, Action::Accepted { fresh: false });
    assert_eq!(duplicate.expected, Some(4));
    let t = queue(&mut w, "run_started", false);
    assert_eq!(plan(&mut w, t).event_count, 5);
    let empty = w
        .advance(Input::Accepted {
            ticket: t,
            slot: None,
            key: None,
            allocated: Some(0),
            has_more: false,
        })
        .unwrap();
    assert_eq!(empty.expected, Some(4));
}

#[test]
fn a_competing_load_cannot_rebase_an_unanswered_speculative_decision() {
    let mut w = Writer::default();
    w.advance(load(4, 3)).unwrap();
    let a = queue(&mut w, "step_completed", true);
    let b = queue(&mut w, "step_started", false);
    w.advance(load(7, 5)).unwrap();
    assert_eq!(plan(&mut w, a).expected_seq_in_band, 3);
    let refusal = w
        .advance(Input::Failed {
            ticket: a,
            failure: Failure::Superseded,
        })
        .unwrap();
    assert_eq!((refusal.action, refusal.awaited), (Action::Superseded, 0));
    for input in [
        begin(b),
        load(8, 6),
        accepted(a, "step_completed", 8, false),
    ] {
        assert_eq!(w.advance(input).unwrap().action, Action::Superseded);
    }
}

fn transient(ticket: u64, now_ms: u64, retry_after_ms: u64) -> Input {
    Input::Failed {
        ticket,
        failure: Failure::Transient {
            now_ms,
            retry_after_ms,
        },
    }
}

#[test]
fn resends_reuse_the_original_plan_and_expire_before_the_deadline() {
    let mut w = Writer::new(Resend {
        window_ms: 5_000,
        deadline_ms: Some(3_000),
    });
    w.advance(load(4, 3)).unwrap();
    let t = queue(&mut w, "step_completed", true);
    let original = plan(&mut w, t);
    assert_eq!(
        w.advance(transient(t, 100, 0)).unwrap().action,
        Action::RetryAt(350)
    );
    w.advance(Input::Observe { slot: 5, key: None }).unwrap();
    assert_eq!(
        w.advance(Input::Retry {
            ticket: t,
            now_ms: 350
        })
        .unwrap()
        .action,
        Action::Write(original)
    );
    assert_eq!(
        w.advance(transient(t, 400, 800)).unwrap().action,
        Action::RetryAt(1200)
    );
    assert_eq!(
        w.advance(Input::Retry {
            ticket: t,
            now_ms: 3000
        })
        .unwrap()
        .action,
        Action::Redeliver
    );
    assert_eq!(w.advance(load(6, 4)).unwrap().action, Action::Redeliver);
}

#[test]
fn only_an_optional_definite_refusal_releases_the_next_ticket() {
    for (required, failure, action) in [
        (false, Failure::Refused, Action::Refused),
        (true, Failure::Refused, Action::Halted),
        (false, Failure::Unknown, Action::Redeliver),
    ] {
        let mut w = Writer::default();
        w.advance(load(4, 3)).unwrap();
        let first = queue(&mut w, "step_completed", required);
        let next = queue(&mut w, "step_started", false);
        plan(&mut w, first);
        assert_eq!(
            w.advance(Input::Failed {
                ticket: first,
                failure
            })
            .unwrap()
            .action,
            action
        );
        if action == Action::Refused {
            assert_eq!(plan(&mut w, next).expected_seq_in_band, 3);
        } else {
            assert_eq!(w.advance(begin(next)).unwrap().action, action);
        }
    }
}

#[test]
fn a_hazard_only_allows_outcomes_with_durable_starts() {
    let mut w = Writer::default();
    w.advance(load(4, 3)).unwrap();
    let future = queue(&mut w, "step_started", true);
    let unknown = queue(&mut w, "step_completed", true);
    let known = queue(&mut w, "step_completed", true);
    w.advance(Input::Restrict).unwrap();
    for t in [future, unknown] {
        assert_eq!(w.advance(begin(t)).unwrap().action, Action::Discard);
    }
    assert!(matches!(
        w.advance(Input::Begin {
            ticket: known,
            committed_start: true
        })
        .unwrap()
        .action,
        Action::Write(_)
    ));
}

#[test]
fn mismatched_replies_and_concurrent_writes_poison_the_writer() {
    for invalid in [
        accepted(1, "step_completed", 5, false),
        accepted(2, "step_started", 5, false),
        begin(2),
        load(7, 4),
    ] {
        let mut w = Writer::default();
        w.advance(load(4, 3)).unwrap();
        let first = queue(&mut w, "step_started", false);
        let next = queue(&mut w, "step_completed", true);
        plan(&mut w, first);
        assert!(w.advance(invalid).is_err());
        assert_eq!(w.advance(begin(next)).unwrap().action, Action::Halted);
    }
}
