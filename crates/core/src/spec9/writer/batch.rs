//! Independent creation batches only. A write that depends on another
//! write's outcome stays behind that write's acknowledgment.
use super::{Key, MAX_SLOT};
use std::collections::HashSet;

pub const MAX_ITEMS: usize = 64;
pub const MAX_BYTES: u64 = 512 * 1024;
pub(super) const METADATA_BYTES: u64 = 1024;

/// Exclusive ends of consecutive batches. Even an oversized item can go
/// alone: a World can store its payload out of line.
pub fn chunks(payload_bytes: impl IntoIterator<Item = u64>) -> Vec<usize> {
    let mut ends = Vec::new();
    let mut bytes = 0u64;
    let mut count = 0;
    let mut start = 0;
    for payload in payload_bytes {
        let size = payload.saturating_add(METADATA_BYTES);
        if count > start && (count - start == MAX_ITEMS || bytes.saturating_add(size) > MAX_BYTES) {
            ends.push(count);
            start = count;
            bytes = 0;
        }
        count += 1;
        bytes += size;
    }
    if count > 0 {
        ends.push(count);
    }
    ends
}

#[derive(Debug)]
#[cfg_attr(
    feature = "serde",
    derive(serde::Deserialize),
    serde(rename_all = "camelCase")
)]
pub struct Item {
    pub key: Key,
    pub payload_bytes: u64,
}

pub(super) fn validate(items: Vec<Item>) -> Result<Vec<Key>, &'static str> {
    if items.is_empty()
        || items.len() > MAX_ITEMS
        || chunks(items.iter().map(|i| i.payload_bytes)).len() != 1
    {
        return Err("invalid creation batch size");
    }
    let mut entities = HashSet::new();
    for item in &items {
        let id = item
            .key
            .correlation_id
            .as_deref()
            .ok_or("missing creation id")?;
        if id.is_empty()
            || !entities.insert(id)
            || !matches!(
                item.key.event_type.as_str(),
                "step_created" | "step_started" | "wait_created"
            )
        {
            return Err("expected independent creations");
        }
    }
    Ok(items.into_iter().map(|i| i.key).collect())
}

#[derive(Debug)]
#[cfg_attr(feature = "serde", derive(serde::Deserialize))]
pub struct Receipt {
    pub key: Key,
    pub slot: u64,
}

pub(super) struct Settlement {
    pub fresh: Vec<bool>,
    pub allocated: u64,
    pub highest: u64,
}

pub(super) fn settle(
    keys: &[Key],
    results: Vec<Option<Receipt>>,
    allocated: Option<u64>,
    known: u64,
) -> Result<Settlement, &'static str> {
    if keys.len() != results.len() {
        return Err("missing batch result");
    }
    let mut highest = 0;
    let mut fresh = Vec::with_capacity(keys.len());
    let mut duplicates = 0;
    let mut new = 0;
    for (sent, result) in keys.iter().zip(results) {
        let Some(receipt) = result else {
            fresh.push(false);
            continue;
        };
        if sent != &receipt.key || !(1..=MAX_SLOT).contains(&receipt.slot) {
            return Err("mismatched batch receipt");
        }
        if receipt.slot > known {
            if receipt.slot <= highest {
                return Err("out-of-order batch receipt");
            }
            new += 1;
        } else {
            duplicates += 1;
        }
        highest = highest.max(receipt.slot);
        fresh.push(receipt.slot > known);
    }
    // Refused items can leave a sealed noop. Without an explicit count
    // only responses pointing to pre-existing positions remove allocations.
    let upper = keys.len() as u64 - duplicates;
    let allocated = allocated.unwrap_or(upper);
    if !(new..=upper).contains(&allocated) {
        return Err("invalid batch allocation");
    }
    Ok(Settlement {
        fresh,
        allocated,
        highest,
    })
}
