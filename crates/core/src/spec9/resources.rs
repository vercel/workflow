//! Reservations are decided by the World. Replay binds each decision to
//! its call. A release reuses the acquisition's correlation and fence.
use super::{Effect, Kind, Pending, Replay, Resolution};

#[derive(Clone, Debug, PartialEq, Eq)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Serialize, serde::Deserialize),
    serde(rename_all_fields = "camelCase")
)]
pub enum Resource {
    Rate {
        key: String,
        limit: u64,
        period_ms: u64,
        burst: Option<u64>,
        expires_at: u64,
        allow_reserved_key: bool,
    },
    Lock {
        key: String,
        concurrency: u64,
        lease_ttl_ms: u64,
        allow_reserved_key: bool,
    },
    Release {
        acquisition: u32,
    },
}

impl Resource {
    pub(super) fn minimum_spec(&self) -> u32 {
        match self {
            Self::Rate { .. } => 10,
            Self::Lock { .. } | Self::Release { .. } => 11,
        }
    }
}

#[derive(Debug)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Serialize),
    serde(rename_all = "camelCase", rename_all_fields = "camelCase")
)]
pub enum ResourceResult {
    RateAcquired,
    RateFailed {
        acquire_at: Option<u64>,
    },
    LockAcquired {
        fencing_token: u64,
        lease_expires_at: u64,
    },
    LockFailed {
        reason: String,
        max_concurrency: Option<u64>,
    },
    LockReleased {
        released: bool,
        lease_expired: bool,
    },
}

pub(super) struct Held {
    pub correlation_id: String,
    pub key: String,
    pub fencing_token: u64,
    pub acquired_slot: u64,
    pub lease_expires_at: u64,
}

impl<P> Replay<P> {
    pub(super) fn resource(
        &mut self,
        kind: Kind<P>,
        correlation: Option<String>,
    ) -> Result<Option<(Resolution<P>, ResourceResult)>, &'static str> {
        let correlation_id = correlation.ok_or("missing resource correlation")?;
        let id = *self
            .issued
            .get(&correlation_id)
            .ok_or("unknown resource call")?;
        let Some(claim) = self.claims.get_mut(&id) else {
            if self.held.contains_key(&id) && matches!(kind, Kind::LockReleased { .. }) {
                return Err("release without guest request");
            }
            self.report.inert += 1;
            return Ok(None);
        };
        let Effect::Resource { call, .. } = &claim.operation.effect else {
            return Err("not a resource call");
        };
        let matches_key =
            |key: &String, recorded: &Option<String>| recorded.as_ref().is_none_or(|k| k == key);
        let outcome = match (call, kind) {
            (Resource::Rate { key, .. }, Kind::RateCreated { key: recorded, .. })
                if matches_key(key, &recorded) =>
            {
                // A late wake may re-reserve at a later slot.
                claim.created = true;
                return Ok(None);
            }
            (Resource::Rate { key, .. }, Kind::RateAcquired { key: recorded })
                if matches_key(key, &recorded) =>
            {
                ResourceResult::RateAcquired
            }
            (
                Resource::Rate { key, .. },
                Kind::RateFailed {
                    key: recorded,
                    acquire_at,
                },
            ) if matches_key(key, &recorded) => ResourceResult::RateFailed { acquire_at },
            (Resource::Lock { key, .. }, Kind::LockCreated { key: recorded, .. })
                if matches_key(key, &recorded) && !claim.created =>
            {
                claim.created = true;
                return Ok(None);
            }
            (
                Resource::Lock { key, .. },
                Kind::LockAcquired {
                    key: recorded,
                    fencing_token,
                    lease_expires_at,
                },
            ) if matches_key(key, &recorded) => {
                self.held.insert(
                    id,
                    Held {
                        correlation_id,
                        key: key.clone(),
                        fencing_token,
                        acquired_slot: self.slot,
                        lease_expires_at,
                    },
                );
                ResourceResult::LockAcquired {
                    fencing_token,
                    lease_expires_at,
                }
            }
            (
                Resource::Lock { key, .. },
                Kind::LockFailed {
                    key: recorded,
                    reason,
                    max_concurrency,
                },
            ) if matches_key(key, &recorded) => ResourceResult::LockFailed {
                reason,
                max_concurrency,
            },
            (
                Resource::Release { acquisition },
                Kind::LockReleased {
                    fencing_token,
                    released,
                    lease_expired,
                },
            ) => {
                let held = self
                    .held
                    .remove(acquisition)
                    .ok_or("release without acquisition")?;
                if held.fencing_token != fencing_token {
                    return Err("wrong lock fencing token");
                }
                ResourceResult::LockReleased {
                    released: released.unwrap_or(true),
                    lease_expired: lease_expired.unwrap_or(false),
                }
            }
            _ => return Err("divergent resource lifecycle or key"),
        };
        self.claims.remove(&id);
        if !matches!(self.engine.pending.remove(&id), Some(Pending::Resource)) {
            return Err("unexpected resource outcome");
        }
        Ok(Some((Resolution { id, value: None }, outcome)))
    }
}
