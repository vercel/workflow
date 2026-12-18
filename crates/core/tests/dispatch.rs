use workflow_sdk_core::spec9::dispatch::{
    Call, Creation, Decision, Event, MAX_INPUT_BYTES, Message, RESEND_MAX_AGE_MS, Row, StepIndex,
    creations, delivery, dispatch, initial, resends, retry_outlives_message, stalled, steps,
    timers::{Claims, Timer, Wait, arm, before_completion, owned_waits},
};

fn row(id: &str, event: Event, at: u64) -> Row {
    Row {
        id: id.into(),
        event,
        at: Some(at),
    }
}

#[test]
fn inline_budget_is_spent_only_on_new_steps_before_the_waits() {
    let calls = [
        Call::Wait,
        Call::Recorded,
        Call::Unserializable,
        Call::Step,
        Call::Wait,
        Call::Step,
    ];
    assert_eq!(
        creations(&calls, 1),
        [
            (3, Creation::StepStarted),
            (5, Creation::StepCreated),
            (0, Creation::WaitCreated),
            (4, Creation::WaitCreated),
            (2, Creation::StepFailed),
        ]
    );
}

#[test]
fn incremental_steps_retain_retry_ownership_and_reject_stale_cursors() {
    let mut index = StepIndex::default();
    let start = Event::Started { inline: true };
    let first = index
        .update(
            None,
            vec![
                row("b", start, 10),
                row("a", Event::Created { inline: false }, 11),
            ],
        )
        .unwrap()
        .map(|s| (s.creation, s.runnable_inline))
        .collect::<Vec<_>>();
    assert_eq!(first, [(0, true), (1, false)]);
    assert!(
        index
            .update(Some(1), vec![row("b", Event::Terminal, 12)])
            .is_err()
    );
    let open = index
        .update(
            Some(2),
            vec![
                row(
                    "b",
                    Event::Retrying {
                        stamped: true,
                        retry_after: None,
                    },
                    13,
                ),
                row("a", Event::Terminal, 14),
                row("a", start, 15),
                row("b", Event::Started { inline: false }, 16),
                row("c", start, 17),
            ],
        )
        .unwrap()
        .map(|s| (s.creation, s.starts, s.runnable_inline, s.last_started_at))
        .collect::<Vec<_>>();
    assert_eq!(open, [(0, 2, false, Some(16)), (6, 1, true, Some(17))]);
    // A corrected projection may assign the same ID to another creation.
    let mut replaced = index.update(None, vec![row("a", start, 20)]).unwrap();
    let only = replaced.next().unwrap();
    assert_eq!((only.creation, only.first_started_at), (0, Some(20)));
    assert!(replaced.next().is_none());
}

#[test]
fn recovery_replaces_lost_owners_but_ordinary_redelivery_respects_the_dedupe_window() {
    let background = Event::Created { inline: false };
    let inline = Event::Started { inline: true };
    let retry = |stamped| Event::Retrying {
        stamped,
        retry_after: None,
    };
    let rows = [
        row("expired", background, 1),
        row("fresh", background, 2),
        row("never_moved", inline, 1),
        row("moved", inline, 1),
        row("moved", retry(true), 2),
        row("owned", inline, 1),
        row("owned", retry(true), 2),
        row("owned", Event::Started { inline: false }, 3),
        row("unstamped", inline, 1),
        row("unstamped", retry(false), 2),
        row("done", background, 2),
        row("done", Event::Terminal, 4),
    ];
    let now = 1 + RESEND_MAX_AGE_MS;
    assert!(resends(&rows, Some(1), false, now).resend.is_empty());
    for count in [Some(2), None] {
        let plan = resends(&rows, count, false, now);
        assert_eq!(plan.resend, ["fresh", "moved"]);
        assert_eq!(plan.too_old, ["expired"]);
    }
    let recovered = resends(&rows, Some(1), true, now);
    assert_eq!(
        recovered.resend,
        ["expired", "fresh", "moved", "owned", "unstamped"]
    );
    let states = steps(&rows);
    assert!(states[2].runnable_inline);
    assert_eq!(states[4].starts, 2);
    assert!(!states[4].runnable_inline);
}

#[test]
fn only_the_first_unmarked_delivery_can_run_without_a_read() {
    assert_eq!(
        initial(Some(1), None, false),
        Decision::Run {
            attempt: 1,
            first_started_at: None
        }
    );
    for (count, attempt, resent) in [
        (Some(1), None, true),
        (Some(1), Some(2), false),
        (Some(2), None, false),
        (None, None, false),
    ] {
        assert_eq!(initial(count, attempt, resent), Decision::Read);
    }
    let mut log = vec![row("s", Event::Started { inline: true }, 100)];
    assert_eq!(
        delivery(&log, "s", 0, 200),
        Decision::Fail {
            reason: "max-retries",
            attempt: 2,
            last_started_at: Some(100),
            lost_lock: None,
        }
    );
    log.push(row(
        "s",
        Event::Retrying {
            stamped: true,
            retry_after: Some(2201),
        },
        110,
    ));
    assert_eq!(
        delivery(&log, "s", 1, 1200),
        Decision::Redeliver {
            reason: "retry-after",
            timeout_seconds: 2
        }
    );
    assert!(!stalled(&log, "s", 2301, 100));
    assert!(stalled(&log, "s", 2302, 100));
    assert_eq!(
        delivery(&log, "s", 1, 2201),
        Decision::Run {
            attempt: 2,
            first_started_at: Some(100)
        }
    );
    log.push(row("s", Event::Terminal, 2202));
    log.push(row("", Event::RunTerminal, 2203));
    assert_eq!(
        delivery(&log, "s", 1, 2300),
        Decision::Ack {
            reason: "step-terminal"
        }
    );
    assert_eq!(
        delivery(&log, "other", 1, 2300),
        Decision::Ack {
            reason: "run-terminal"
        }
    );
}

#[test]
fn step_identity_uses_sdk_utf16_and_stays_stable_when_a_retry_omits_input() {
    let message = |len, attempt, max_retries| Message {
        id: "step_1".into(),
        name: "tasks.測試🚚".into(),
        input_bytes: Some(len),
        attempt: Some(attempt),
        max_retries,
        created_at: Some(1),
        resent: attempt > 1,
        delay_seconds: None,
    };
    let first = dispatch(message(MAX_INPUT_BYTES, 1, 0));
    let retry = dispatch(message(MAX_INPUT_BYTES + 1, 2, 1));
    assert_eq!(first.idempotency_key, "step_1:d63af9e8");
    assert_eq!(first.idempotency_key, retry.idempotency_key);
    assert!(first.carry_input && !retry.carry_input);
    assert_eq!(
        (first.step_created_at, retry.step_created_at),
        (Some(1), None)
    );
    assert_eq!(
        (first.retention_seconds, retry.retention_seconds),
        (86_400, 604_800)
    );
    assert!(!retry_outlives_message(Some(7), 86_400, 84_600_007));
    assert!(retry_outlives_message(Some(7), 86_400, 84_600_008));
}

fn wait(id: &str, creator: &str, due: u64) -> Wait {
    Wait {
        id: id.into(),
        creator: Some(creator.into()),
        due,
    }
}

#[test]
fn a_redelivered_timer_inherits_its_chain_and_arms_one_successor_per_owner() {
    let waits = [
        wait("a", "A", 30),
        wait("b", "B", 5),
        wait("c", "A", 5),
        wait("d", "B", 10),
        wait("e", "A", 5),
        wait("f", "C", 100),
    ];
    assert_eq!(owned_waits(&waits, "C", &[], Some("a"), false), [0, 5]);
    assert_eq!(owned_waits(&waits, "C", &[], Some("a"), true), [0, 2, 4, 5]);
    assert_eq!(
        owned_waits(&waits, "C", &["b".into()], None, false),
        [1, 3, 5]
    );
    assert_eq!(arm(&waits, "C", Some("a")), [0, 2, 1, 5]);
    assert_eq!(
        before_completion(&waits, &["b".into(), "c".into(), "e".into()]),
        [3, 0]
    );
}

#[test]
fn retry_under_expired_lock_is_refused_only_while_still_held() {
    let lock = Event::LockAcquired { expires_at: 50 };
    let mut rows = vec![
        row("lock_a", lock, 1),
        row("s", Event::Created { inline: false }, 2),
        row("lock_b", lock, 3),
    ];
    assert!(matches!(
        delivery(&rows, "s", 3, 51),
        Decision::Run { attempt: 1, .. }
    ));
    rows.push(row("s", Event::Started { inline: false }, 51));
    assert!(matches!(
        delivery(&rows, "s", 3, 52),
        Decision::Fail {
            reason: "lock-lost",
            lost_lock: Some(0),
            ..
        }
    ));
    rows.push(row("lock_a", Event::LockReleased, 53));
    assert!(matches!(
        delivery(&rows, "s", 3, 54),
        Decision::Run { attempt: 2, .. }
    ));
}

#[test]
fn independent_reservations_do_not_coalesce_and_lock_grid_keys_are_stable() {
    let waits = [
        wait("rate_a", "origin", 1_000),
        wait("rate_b", "origin", 2_000),
        wait("lock_c", "origin", 3_000),
        wait("wait_d", "origin", 5_000),
    ];
    assert_eq!(owned_waits(&waits, "other", &[], None, false), [0, 1, 2]);
    assert_eq!(arm(&waits, "origin", None), [0, 1, 2, 3]);
    let mut timer = Timer {
        id: "rate_a".into(),
        due: 7_100,
        now: 100,
        max_seconds: 30,
        after_hop: None,
        attempt: 1,
        rearm: true,
        near_due: true,
        may_hold_coalesced: true,
        rate_window_ms: 5_000,
    };
    assert_eq!(timer.plan().unwrap().delay_seconds, 2);
    timer.id = "lock_c".into();
    let lock = timer.plan().unwrap();
    assert_eq!(lock.delay_seconds, 7);
    assert_eq!(lock.idempotency_key, "wait:lock_c:7100:7100");
    assert!(!lock.near_due);
}

#[test]
fn claims_survive_sibling_failure_but_a_failed_publish_is_retryable() {
    let mut claims = Claims::default();
    let ids = || vec!["a".into(), "b".into(), "a".into()];
    assert_eq!(claims.reserve(ids()), [0, 1]);
    assert!(claims.reserve(ids()).is_empty());
    assert!(claims.release("b"));
    assert_eq!(claims.reserve(ids()), [1]);
}

#[test]
fn early_delivery_advances_the_deadline_grid_and_does_not_reuse_a_spent_key() {
    let mut timer = Timer {
        rate_window_ms: 0,
        id: "w".into(),
        due: 21_100,
        now: 1_000,
        max_seconds: 10,
        after_hop: None,
        attempt: 0,
        rearm: false,
        near_due: false,
        may_hold_coalesced: true,
    };
    let first = timer.plan().unwrap();
    assert_eq!(first.idempotency_key, "wait:w:21100:1100");
    assert_eq!(first.delay_seconds, 1);
    timer.after_hop = Some(first.hop_at_ms);
    let next = timer.plan().unwrap();
    assert_eq!(next.hop_at_ms, 11_100);
    assert_eq!(next.delay_seconds, 10);
    timer.now = 20_100;
    timer.after_hop = None;
    assert_eq!(timer.plan().unwrap().idempotency_key, "wait:w:21100:s20");
    timer.rearm = true;
    assert_eq!(
        timer.plan().unwrap().idempotency_key,
        "wait:w:21100:21100:a1"
    );
    timer.max_seconds = 0;
    assert!(timer.plan().is_err());
}
