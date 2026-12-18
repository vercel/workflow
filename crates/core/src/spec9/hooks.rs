use super::Resolution;
use std::collections::{HashMap, VecDeque};

#[derive(Clone, Debug)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Serialize, serde::Deserialize),
    serde(rename_all = "camelCase")
)]
pub struct StartHook {
    pub hook_id: String,
    pub token: String,
    pub token_retention_until: Option<u64>,
}

#[derive(Clone, Debug, Default)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Serialize, serde::Deserialize),
    serde(default, rename_all = "camelCase")
)]
pub struct HookOptions {
    pub force: bool,
    pub is_system: bool,
    pub is_webhook: bool,
    pub abort_signal: bool,
    pub min_retention_ms: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Serialize, serde::Deserialize),
    serde(rename_all = "camelCase")
)]
pub struct HookOwner {
    pub run_id: String,
    pub hook_id: Option<String>,
}

/// Control information, never confused with a user's payload.
#[derive(Debug)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Serialize),
    serde(rename_all = "camelCase", rename_all_fields = "camelCase")
)]
pub enum HookEnd {
    Conflict {
        conflicting_run_id: Option<String>,
        unsupported_force: bool,
    },
    Taken(HookOwner),
}

/// Current guest subscriptions, separate from durable hook creations.
/// Multiple concurrent awaits of the same hook share one subscription.
#[derive(Default, Debug)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Serialize, serde::Deserialize),
    serde(bound(deserialize = "P: serde::Deserialize<'de>"))
)]
pub struct HookInterest<P = i32> {
    pub registrations: Vec<u32>,
    pub payloads: Vec<u32>,
    #[cfg_attr(feature = "serde", serde(default))]
    pub disposed: Vec<u32>,
    /// Only used to create new hooks. Existing registrations keep the
    /// metadata committed by the original delivery.
    #[cfg_attr(
        feature = "serde",
        serde(default, skip_serializing_if = "Vec::is_empty")
    )]
    pub metadata: Vec<(u32, P)>,
    #[cfg_attr(
        feature = "serde",
        serde(default, skip_serializing_if = "Vec::is_empty")
    )]
    pub options: Vec<(u32, HookOptions)>,
    /// A local abort takes effect synchronously. Keep the reason until its
    /// durable receipt is consumed, including in a terminal drain.
    #[cfg_attr(
        feature = "serde",
        serde(default, skip_serializing_if = "Vec::is_empty")
    )]
    pub aborts: Vec<(u32, P)>,
}

pub(super) struct Delivery<P> {
    order: u64,
    pub slot: u64,
    pub at: u64,
    pub resolution: Resolution<P>,
    pub end: Option<HookEnd>,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum Subscription {
    Registration(u32),
    Payload(u32),
    End(u32),
}

/// A buffered payload can be claimed much later than its physical slot.
/// Index by subscription so unrelated work never walks a backlog of values.
#[derive(Default)]
pub(super) struct Inbox<P>(HashMap<Subscription, VecDeque<Delivery<P>>>);

impl<P> Inbox<P> {
    pub fn reindex(&mut self, after: u64, order: &[usize]) {
        if self.0.is_empty() {
            return;
        }
        let mut ranks = vec![0; order.len()];
        for (index, &slot) in order.iter().enumerate() {
            ranks[slot] = after + index as u64 + 1;
        }
        // Only speculative step writes can be renamed, never a receipt.
        for delivery in self.0.values_mut().flatten() {
            if delivery.slot > after {
                delivery.order = ranks[(delivery.slot - after) as usize - 1];
            }
        }
    }

    pub fn push(
        &mut self,
        order: u64,
        slot: u64,
        at: u64,
        resolution: Resolution<P>,
        end: Option<HookEnd>,
    ) {
        let key = if end.is_some() {
            Subscription::End(resolution.id)
        } else if resolution.value.is_some() {
            Subscription::Payload(resolution.id)
        } else {
            Subscription::Registration(resolution.id)
        };
        self.0.entry(key).or_default().push_back(Delivery {
            order,
            slot,
            at,
            resolution,
            end,
        });
    }

    // A start hook can receive payloads or be taken before its first
    // createHook call. Preserve the original consumption ranks on binding.
    pub fn bind_start(&mut self, id: u32) {
        for key in [Subscription::Payload, Subscription::End] {
            if let Some(mut parked) = self.0.remove(&key(u32::MAX)) {
                for delivery in &mut parked {
                    delivery.resolution.id = id;
                }
                self.0.insert(key(id), parked);
            }
        }
    }

    pub fn remove(&mut self, id: u32) {
        self.0.remove(&Subscription::Registration(id));
        self.0.remove(&Subscription::Payload(id));
        self.0.remove(&Subscription::End(id));
    }

    pub fn take(&mut self, interest: &HookInterest<P>) -> Option<Delivery<P>> {
        // Choose by consumption order, not by subscription order or slot:
        // a speculative mark can place a later slot first.
        let key = interest
            .registrations
            .iter()
            .copied()
            .map(Subscription::Registration)
            .chain(interest.payloads.iter().copied().map(Subscription::Payload))
            .chain(
                interest
                    .registrations
                    .iter()
                    .chain(&interest.payloads)
                    .copied()
                    .map(Subscription::End),
            )
            .filter_map(|key| Some((self.0.get(&key)?.front()?.order, key)))
            .min_by_key(|(order, _)| *order)?
            .1;
        self.0.get_mut(&key)?.pop_front()
    }
}
