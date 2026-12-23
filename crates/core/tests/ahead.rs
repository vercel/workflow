use workflow_sdk_core::spec9::{
    ahead::{self, Hazard, Hook, Outcome},
    writer::{
        Action, Input, Intent, Key, Writer,
        speculative::{Item, Receipt, Stamp, Stop},
    },
};

fn key(event: &str, id: &str) -> Key {
    Key {
        event_type: event.into(),
        correlation_id: Some(id.into()),
    }
}

#[test]
fn only_replayable_order_relaxes_a_path_changing_boundary() {
    for marked in [false, true] {
        let hooks = [
            ("a", Some(false), false),
            ("b", Some(true), false),
            ("c", None, false),
            ("d", Some(false), true),
        ]
        .into_iter()
        .map(|(id, observed, abort)| Hook {
            id: id.into(),
            system: abort,
            abort,
            disposed: false,
            observed,
        })
        .collect();
        let boundary = ahead::boundary(hooks, 1, true, marked);
        assert_eq!(boundary.inert, marked);
        assert_eq!(boundary.speculative, marked);
        assert_eq!(boundary.unobserved_hook_count, 1);
        assert_eq!(boundary.abort_signal_hook_count, 1);
        assert_eq!(boundary.unknown_hook_count, 1);
        if marked {
            assert!(boundary.sensitive.is_empty())
        } else {
            assert_eq!(boundary.sensitive, ["b", "c", "d"])
        }
    }
    assert!(ahead::boundary(vec![], 0, false, false).inert);
    let hook = key("hook_received", "b");
    assert_eq!(ahead::hazard(&hook, false, true, false), Some(Hazard::Hook));
    assert!(!ahead::admits(&hook, true));
    assert!(ahead::admits(&hook, false));
    let step = key("step_completed", "s");
    assert_eq!(
        ahead::hazard(&step, false, false, false),
        Some(Hazard::Step)
    );
    assert_eq!(ahead::hazard(&step, false, false, true), None);
    assert_eq!(ahead::hazard(&step, true, false, false), None);
    assert!(!ahead::admits(&step, false));
}

#[test]
fn a_displaced_read_pins_the_cursor_and_stops_the_suffix() {
    let a = key("step_completed", "A");
    let b = key("step_completed", "B");
    let feed = vec![
        (a.clone(), Some(a.clone())),
        (b.clone(), None),
        (b.clone(), Some(a.clone())),
        (a, None),
    ];
    let echo = ahead::fold_read(&feed[..2]);
    assert!(!echo.complete && !echo.displaced);
    assert_eq!(echo.fold, [1]);
    let conflict = ahead::fold_read(&feed);
    assert!(conflict.displaced && !conflict.complete);
    assert_eq!(conflict.fold, [1]);
    assert_eq!(ahead::placement(4, 6, &[8, 7]).unwrap(), 9);
    assert_eq!(ahead::outcome(true, false, true), Outcome::Committed);
    assert_eq!(ahead::outcome(true, true, true), Outcome::Displaced);
    assert_eq!(ahead::outcome(false, true, true), Outcome::Fold);
}

fn writer(barrier: bool, depth: usize) -> Writer {
    let mut writer = Writer::default().with_speculation(depth, barrier);
    writer
        .advance(Input::Load {
            seq: 3,
            seq_in_band: 2,
            keep_fence: false,
        })
        .unwrap();
    writer
}
fn stamp() -> Stamp {
    Stamp {
        occurred_at: 99,
        consumed_through: Some(3),
    }
}
fn queue(k: Key, join: Option<u64>) -> Input {
    Input::QueueAhead {
        items: vec![Item {
            key: k,
            payload_bytes: 10,
            stamp: stamp(),
        }],
        event_count: Some(3),
        join,
    }
}
fn begin(ticket: u64) -> Input {
    Input::Begin {
        ticket,
        committed_start: false,
    }
}
fn answer(results: Vec<Option<Receipt>>) -> Input {
    Input::AheadAccepted {
        ticket: 1,
        results,
        allocated: None,
        has_more: false,
    }
}

#[test]
fn metadata_only_batches_require_resolved_reports_and_reject_old_positions() {
    for supported in [false, true] {
        let mut w = writer(true, 2).with_resolved_batch_reports(supported);
        let start = key("step_started", "A");
        let done = key("step_completed", "A");
        w.advance(queue(start.clone(), None)).unwrap();
        w.advance(queue(done.clone(), Some(1))).unwrap();
        let Action::Write(plan) = w.advance(begin(1)).unwrap().action else {
            panic!("expected a write");
        };
        assert_eq!(plan.omit_payload_echo, supported);
        let receipt = |key, slot| {
            Some(Receipt {
                key,
                slot,
                stamp: stamp(),
            })
        };
        let ack = w
            .advance(answer(vec![receipt(start, 2), receipt(done, 4)]))
            .unwrap();
        assert_eq!(
            ack.action,
            Action::AheadAccepted {
                fresh: vec![false, true],
                stop: supported.then_some((0, Stop::Duplicate)),
            }
        );
        if supported {
            assert_eq!(w.advance(begin(2)).unwrap().action, Action::Halted);
        }
    }
    let mut single = writer(true, 2).with_resolved_batch_reports(true);
    single
        .advance(queue(key("step_started", "A"), None))
        .unwrap();
    let Action::Write(plan) = single.advance(begin(1)).unwrap().action else {
        panic!("expected a write");
    };
    assert!(!plan.omit_payload_echo);
}

#[test]
fn only_a_barrier_can_join_dependent_writes_and_a_refusal_stops_successors() {
    for enabled in [true, false] {
        let mut w = writer(enabled, 2);
        let a = w.advance(queue(key("step_completed", "A"), None)).unwrap();
        let b = w.advance(queue(key("step_started", "B"), Some(1))).unwrap();
        assert_eq!(a.action, Action::Queued(1));
        assert_eq!(b.action, Action::Queued(if enabled { 1 } else { 2 }));
        assert_eq!(a.collect, enabled);
        assert_eq!(b.collect, enabled);
        assert_eq!((b.awaited, b.predicted), (0, 6));
        w.advance(begin(1)).unwrap();
        let answer = w
            .advance(answer(if enabled {
                vec![None, None]
            } else {
                vec![None]
            }))
            .unwrap();
        assert!(matches!(
            answer.action,
            Action::AheadAccepted {
                stop: Some((0, Stop::Refused)),
                ..
            }
        ));
        assert_eq!(answer.expected, Some(if enabled { 4 } else { 3 }));
        assert_eq!(w.advance(begin(2)).unwrap().action, Action::Halted);
    }
}

#[test]
fn a_world_that_breaks_its_barrier_cannot_publish_a_dependent_start() {
    let mut w = writer(true, 2);
    w.advance(queue(key("step_completed", "A"), None)).unwrap();
    let b = key("step_started", "B");
    w.advance(queue(b.clone(), Some(1))).unwrap();
    w.advance(begin(1)).unwrap();
    assert!(
        w.advance(answer(vec![
            None,
            Some(Receipt {
                key: b,
                slot: 5,
                stamp: stamp()
            })
        ]))
        .is_err()
    );
    assert_eq!(w.advance(begin(2)).unwrap().action, Action::Halted);
}

#[test]
fn confirmations_require_the_original_clock_and_consumption_mark() {
    for reason in [Stop::Mark, Stop::Time] {
        let mut w = writer(true, 1);
        let a = key("step_completed", "A");
        w.advance(queue(a.clone(), None)).unwrap();
        w.advance(begin(1)).unwrap();
        let mut committed = stamp();
        if reason == Stop::Time {
            committed.occurred_at += 1
        } else {
            committed.consumed_through = None
        }
        let result = w
            .advance(answer(vec![Some(Receipt {
                key: a,
                slot: 4,
                stamp: committed,
            })]))
            .unwrap();
        assert_eq!(
            result.action,
            Action::AheadAccepted {
                fresh: vec![true],
                stop: Some((0, reason))
            }
        );
        assert_eq!(result.expected, Some(3));
        assert_eq!(w.advance(begin(2)).unwrap().action, Action::Halted);
    }
}

#[test]
fn collection_only_budgets_the_front_of_a_serial_barrier_queue() {
    let collect = |ticket, previous_ms| Input::Collect {
        ticket,
        previous_ms,
    };
    let mut w = writer(false, 10);
    w.advance(queue(key("step_started", "A"), None)).unwrap();
    assert_eq!(w.advance(collect(1, 200)).unwrap().action, Action::Ready);

    let mut w = writer(true, 10);
    w.advance(queue(key("step_started", "A"), None)).unwrap();
    // An already-running workflow must pipeline writes, even on slow I/O.
    assert_eq!(
        w.advance(collect(1, 200)).unwrap().action,
        Action::Collect {
            idle_ms: 0,
            limit_ms: 0
        }
    );
    w.advance(queue(key("step_completed", "A"), Some(1)))
        .unwrap();
    assert_eq!(w.advance(collect(1, 200)).unwrap().action, Action::Ready);

    let mut w = writer(true, 10);
    let start = Key {
        event_type: "run_started".into(),
        correlation_id: None,
    };
    w.advance(Input::Queue(Intent {
        key: start.clone(),
        event_count: None,
        consumed_through: None,
        required: true,
        ahead: false,
    }))
    .unwrap();
    w.advance(begin(1)).unwrap();
    w.advance(queue(key("step_started", "A"), None)).unwrap();
    w.advance(Input::Accepted {
        ticket: 1,
        slot: Some(4),
        key: Some(start),
        allocated: Some(1),
        has_more: false,
    })
    .unwrap();
    for (previous, idle_ms, limit_ms) in [(2, 0, 0), (32, 8, 32), (1000, 10, 48)] {
        assert_eq!(
            w.advance(collect(2, previous)).unwrap().action,
            Action::Collect { idle_ms, limit_ms }
        );
    }
    // Independent siblings end the collection window even if their
    // starts can be written in the same physical batch.
    assert!(
        !w.advance(queue(key("step_started", "B"), Some(2)))
            .unwrap()
            .collect
    );
    assert_eq!(w.advance(collect(2, 200)).unwrap().action, Action::Ready);
    w.advance(begin(2)).unwrap();
    assert!(w.advance(collect(2, 200)).is_err());
}

#[test]
fn a_payload_target_seals_only_after_a_pair_and_keeps_the_next_fence() {
    let mut w = writer(true, 10).with_serial_batch_target(192 * 1024);
    let mut receipts = Vec::new();
    for i in 0..14 {
        let kind = if i % 2 == 0 {
            "step_started"
        } else {
            "step_completed"
        };
        let k = key(kind, &(i / 2).to_string());
        // The eleventh event crosses the soft limit on a claim. The
        // outcome still belongs to that group, not to the next ticket.
        let view = w
            .advance(Input::QueueAhead {
                items: vec![Item {
                    key: k.clone(),
                    payload_bytes: 18 * 1024,
                    stamp: stamp(),
                }],
                event_count: Some(3),
                join: Some(if i < 13 { 1 } else { 2 }),
            })
            .unwrap();
        assert_eq!(view.action, Action::Queued(if i < 12 { 1 } else { 2 }));
        assert_eq!(view.collect, i != 11);
        if i < 12 {
            receipts.push(Some(Receipt {
                key: k,
                slot: 4 + i,
                stamp: stamp(),
            }));
        }
    }
    w.advance(begin(1)).unwrap();
    let committed = w.advance(answer(receipts)).unwrap();
    assert_eq!(committed.predicted, 18);
    let Action::Write(plan) = w.advance(begin(2)).unwrap().action else {
        panic!()
    };
    assert_eq!(plan.expected_seq_in_band, 14);
    assert_eq!(plan.event_count, 15);
}

#[test]
fn a_soft_target_cannot_split_a_fanout_or_bypass_a_refusal() {
    let mut w = writer(true, 10).with_serial_batch_target(1);
    w.advance(queue(key("step_started", "A"), None)).unwrap();
    let sibling = w.advance(queue(key("step_started", "B"), Some(1))).unwrap();
    assert_eq!(sibling.action, Action::Queued(1));
    assert!(!sibling.collect);

    let mut w = writer(true, 10).with_serial_batch_target(1);
    w.advance(queue(key("step_completed", "A"), None)).unwrap();
    let next = w.advance(queue(key("step_started", "B"), Some(1))).unwrap();
    assert_eq!(next.action, Action::Queued(2));
    w.advance(begin(1)).unwrap();
    let stopped = w.advance(answer(vec![None])).unwrap();
    assert!(matches!(
        stopped.action,
        Action::AheadAccepted {
            stop: Some((0, Stop::Refused)),
            ..
        }
    ));
    assert_eq!(w.advance(begin(2)).unwrap().action, Action::Halted);
}

#[test]
fn a_sequential_window_keeps_its_claims_and_outcomes_on_one_fence() {
    let mut w = writer(true, 10);
    let mut receipts = Vec::new();
    for i in 0..21 {
        let kind = if i % 2 == 0 {
            "step_started"
        } else {
            "step_completed"
        };
        let k = key(kind, &(i / 2).to_string());
        let view = w.advance(queue(k.clone(), Some(1))).unwrap();
        assert_eq!(view.action, Action::Queued(1));
        assert_eq!(view.collect, i + 1 < 20);
        receipts.push(Some(Receipt {
            key: k,
            slot: 4 + i,
            stamp: stamp(),
        }));
    }
    w.advance(begin(1)).unwrap();
    let ack = w.advance(answer(receipts)).unwrap();
    assert_eq!(ack.expected, Some(23));
    assert_eq!(ack.predicted, 25);
    assert_eq!(
        ack.action,
        Action::AheadAccepted {
            fresh: vec![true; 21],
            stop: None
        }
    );
}

#[test]
fn extending_a_chain_never_bypasses_byte_or_order_limits() {
    for oversized in [true, false] {
        let mut w = writer(true, 10);
        for i in 0..16 {
            let kind = if i % 2 == 0 {
                "step_started"
            } else {
                "step_completed"
            };
            let k = key(kind, &(i / 2).to_string());
            w.advance(queue(k, Some(1))).unwrap();
        }
        let kind = if oversized {
            "step_started"
        } else {
            "step_completed"
        };
        let mut request = queue(key(kind, "next"), Some(1));
        if oversized {
            let Input::QueueAhead { items, .. } = &mut request else {
                unreachable!()
            };
            items[0].payload_bytes = 512 * 1024;
        }
        assert_eq!(w.advance(request).unwrap().action, Action::Queued(2));
    }
}

#[test]
fn sent_tickets_are_immutable_and_unconfirmed_outcomes_bounded() {
    let mut w = writer(true, 1);
    w.advance(queue(key("step_completed", "A"), None)).unwrap();
    w.advance(begin(1)).unwrap();
    let behind = w.advance(queue(key("step_started", "B"), Some(1))).unwrap();
    assert_eq!(behind.action, Action::Queued(2));
    assert!(behind.collect);
    assert!(
        w.advance(queue(key("step_completed", "B"), Some(2)))
            .is_err()
    );
    let mut w = writer(true, 16);
    for i in 0..17 {
        let request = queue(key("step_started", &i.to_string()), Some(1));
        let action = w.advance(request).unwrap().action;
        assert_eq!(action, Action::Queued(if i < 16 { 1 } else { 2 }));
    }
}
