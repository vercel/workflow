//! Optional host-side checkpoint economics. No I/O or dependency on the
//! decision engine: estimates must never enter a workflow's replay state.
#[cfg(feature = "serde")]
use serde::{Deserialize, Serialize};

/// Keep a separate profile per workflow, provider build and storage tier.
/// All times are host measurements, in nanoseconds.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
pub struct Profile {
    baseline: Option<Baseline>,
    turn_ns: Option<u64>,
    restore_ns: Option<u64>,
    capture_ns: Option<u64>,
    packed_bytes: Option<u64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
struct Baseline {
    turns: u64,
    ns: u64,
}

#[derive(Clone, Copy, Debug)]
#[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
pub enum Sample {
    /// Full delivery at a known prefix length, excluding checkpoint publication.
    Replay { turns: u64, ns: u64 },
    /// Exact hit only. Charging suffix replay to restoration biases refreshes.
    Restore { ns: u64 },
    /// Capture through storage acknowledgment. Size is before compression.
    Capture { ns: u64, packed_bytes: u64 },
    /// The packed image exceeded the limit before the store was called.
    Oversize { packed_bytes: u64 },
}

#[derive(Clone, Copy, Debug)]
#[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
pub struct Forecast {
    /// Total decisions including the one about to commit.
    pub turns: u64,
    /// The last verified, usable checkpoint, or zero for a full replay.
    pub after: u64,
    /// Probability that the next delivery is cold AND can use this capture.
    pub hit_bps: u16,
    pub max_bytes: u64,
    pub margin_ns: u64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(feature = "serde", derive(Serialize, Deserialize))]
pub enum Advice {
    NoBenefit,
    Uncalibrated,
    OverBudget,
    Capture,
}

// Give the latest observation one quarter of the weight without floating
// point or overflow at the native/Wasm boundary.
fn smooth(old: Option<u64>, sample: u64) -> u64 {
    old.map_or(sample, |v| {
        ((3 * u128::from(v) + u128::from(sample) + 2) / 4) as u64
    })
}

impl Profile {
    pub fn observe(&mut self, sample: Sample) {
        match sample {
            Sample::Replay { turns, ns } if ns > 0 => match self.baseline {
                Some(base) if turns > base.turns => {
                    let cost = ns.saturating_sub(base.ns) / (turns - base.turns);
                    self.turn_ns = Some(smooth(self.turn_ns, cost));
                }
                Some(base) if turns == base.turns => {
                    self.baseline = Some(Baseline {
                        turns,
                        ns: smooth(Some(base.ns), ns),
                    });
                }
                previous => {
                    if let Some(base) = previous {
                        let cost = base.ns.saturating_sub(ns) / (base.turns - turns);
                        self.turn_ns = Some(smooth(self.turn_ns, cost));
                    }
                    self.baseline = Some(Baseline { turns, ns });
                }
            },
            Sample::Restore { ns } if ns > 0 => self.restore_ns = Some(smooth(self.restore_ns, ns)),
            Sample::Capture { ns, packed_bytes } if ns > 0 && packed_bytes > 0 => {
                self.capture_ns = Some(smooth(self.capture_ns, ns));
                self.packed_bytes = Some(packed_bytes);
            }
            Sample::Oversize { packed_bytes } if packed_bytes > 0 => {
                self.packed_bytes = Some(packed_bytes)
            }
            _ => {}
        }
    }

    /// Call only for an eligible, blocked decision from a trusted provider.
    /// A cost estimate is never evidence that a guest can resume correctly.
    pub fn advise(&self, forecast: Forecast) -> Advice {
        let Forecast {
            turns,
            after,
            hit_bps,
            max_bytes,
            margin_ns,
        } = forecast;
        if turns <= after || !(1..=10_000).contains(&hit_bps) {
            return Advice::NoBenefit;
        }
        let (Some(base), Some(per_turn), Some(restore), Some(capture), Some(bytes)) = (
            self.baseline,
            self.turn_ns,
            self.restore_ns,
            self.capture_ns,
            self.packed_bytes,
        ) else {
            return Advice::Uncalibrated;
        };
        if bytes > max_bytes {
            return Advice::OverBudget;
        }
        if turns < base.turns {
            return Advice::NoBenefit;
        }
        let replay = base
            .ns
            .saturating_add((turns - base.turns).saturating_mul(per_turn));
        let mut avoided = replay.saturating_sub(restore);
        if after != 0 {
            // A usable older image already avoids the earlier prefix. The
            // restore overhead is common to the two checkpoint paths.
            avoided = avoided.min((turns - after).saturating_mul(per_turn));
        }
        let benefit = u128::from(avoided) * u128::from(hit_bps);
        let cost = (u128::from(capture) + u128::from(margin_ns)) * 10_000;
        if benefit > cost {
            Advice::Capture
        } else {
            Advice::NoBenefit
        }
    }
}
