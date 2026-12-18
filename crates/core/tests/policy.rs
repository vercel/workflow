use workflow_sdk_core::policy::{Advice, Forecast, Profile, Sample};

fn profile() -> Profile {
    let mut profile = Profile::default();
    for sample in [
        Sample::Replay {
            turns: 1,
            ns: 1_000,
        },
        Sample::Replay {
            turns: 10,
            ns: 10_000,
        },
        Sample::Restore { ns: 2_000 },
        Sample::Capture {
            ns: 3_000,
            packed_bytes: 512,
        },
    ] {
        profile.observe(sample);
    }
    profile
}

fn next(turns: u64, after: u64) -> Forecast {
    Forecast {
        turns,
        after,
        hit_bps: 10_000,
        max_bytes: 512,
        margin_ns: 0,
    }
}

#[test]
fn refresh_only_credits_work_after_a_usable_cut() {
    let profile = profile();
    assert_eq!(profile.advise(next(5, 0)), Advice::NoBenefit);
    assert_eq!(profile.advise(next(6, 0)), Advice::Capture);
    assert_eq!(profile.advise(next(1_000, 997)), Advice::NoBenefit);
    assert_eq!(profile.advise(next(1_000, 996)), Advice::Capture);
    assert_eq!(profile.advise(next(1_000, 1_001)), Advice::NoBenefit);
}

#[test]
fn cold_hit_probability_and_margin_can_reverse_the_decision() {
    let profile = profile();
    let mut forecast = next(10, 0);
    forecast.hit_bps = 5_000;
    assert_eq!(profile.advise(forecast), Advice::Capture);
    forecast.margin_ns = 1_000;
    assert_eq!(profile.advise(forecast), Advice::NoBenefit);
    for hit_bps in [0, 10_001] {
        assert_eq!(
            profile.advise(Forecast {
                hit_bps,
                ..next(u64::MAX, 0)
            }),
            Advice::NoBenefit
        );
    }
    assert_eq!(
        profile.advise(Forecast {
            margin_ns: u64::MAX,
            ..next(u64::MAX, 0)
        }),
        Advice::NoBenefit
    );
}

#[test]
fn missing_evidence_and_oversize_images_do_not_trigger_capture() {
    let mut costs = Profile::default();
    costs.observe(Sample::Replay {
        turns: 100,
        ns: 100_000,
    });
    costs.observe(Sample::Capture {
        ns: 3_000,
        packed_bytes: 512,
    });
    costs.observe(Sample::Restore { ns: 2_000 });
    assert_eq!(costs.advise(next(100, 0)), Advice::Uncalibrated);
    costs.observe(Sample::Replay {
        turns: 1,
        ns: 1_000,
    });
    assert_eq!(costs.advise(next(100, 0)), Advice::Capture);
    costs.observe(Sample::Capture {
        ns: 3_000,
        packed_bytes: 513,
    });
    assert_eq!(costs.advise(next(100, 0)), Advice::OverBudget);
}

#[test]
fn expensive_restores_raise_the_break_even_point() {
    let mut costs = profile();
    assert_eq!(costs.advise(next(10, 0)), Advice::Capture);
    costs.observe(Sample::Restore { ns: 30_000 });
    assert_eq!(costs.advise(next(10, 0)), Advice::NoBenefit);
    assert_eq!(costs.advise(next(100, 0)), Advice::Capture);
}
