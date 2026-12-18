//! Per-session storage for already-serialized frames. IDs never appear on
//! disk. Identical bytes, including their format marker, share an ID.
use crate::MAX_BYTES;
use anyhow::{Context, Result, ensure};
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
};

#[derive(Default)]
pub struct Arena {
    next: u32,
    by_value: HashMap<Arc<[u8]>, u32>,
    by_id: HashMap<u32, Arc<[u8]>>,
}

impl Arena {
    pub fn insert(&mut self, frame: &[u8]) -> Result<u32> {
        ensure!(
            (4..=MAX_BYTES).contains(&frame.len()),
            "invalid frame length"
        );
        if let Some(id) = self.by_value.get(frame) {
            return Ok(*id);
        }
        self.next = self
            .next
            .checked_add(1)
            .context("payload handles exhausted")?;
        let bytes: Arc<[u8]> = frame.into();
        self.by_id.insert(self.next, bytes.clone());
        self.by_value.insert(bytes, self.next);
        Ok(self.next)
    }

    pub fn get(&self, id: u32) -> Result<&[u8]> {
        self.by_id
            .get(&id)
            .map(AsRef::as_ref)
            .context("unknown payload handle")
    }

    /// Release unpinned values after the host has consumed a commit.
    pub fn retain<'a>(&mut self, ids: impl Iterator<Item = &'a u32>) {
        let pinned: HashSet<u32> = ids.copied().collect();
        self.by_id.retain(|id, _| pinned.contains(id));
        self.by_value.retain(|_, id| pinned.contains(id));
    }
}
