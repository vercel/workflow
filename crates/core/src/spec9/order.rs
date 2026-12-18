//! Validate physical slots before merging speculative and ordinary events.
//! Never order a page in isolation: a mark on the next page can move an
//! outcome ahead of an event at the end of this one.
use super::{Error, Event};

fn slot(id: &str) -> Option<u64> {
    let body = id
        .strip_prefix("evnt_")
        .or_else(|| id.strip_prefix("wevt_"))
        .unwrap_or(id);
    if body.len() != 26
        || !body.starts_with("0000000000")
        || !body.bytes().all(|b| b.is_ascii_digit())
    {
        return None;
    }
    body.parse()
        .ok()
        .filter(|n| (1..=9_007_199_254_740_991).contains(n))
}

/// Return indices in consumption order. `after` is the last physical slot
/// of a verified prefix; a crossing mark requires a full cold read.
pub fn consumption_order<P>(events: &[Event<P>], after: u64) -> Result<Vec<usize>, Error> {
    let mut order = Vec::with_capacity(events.len());
    let mut next = 0;
    let mut previous = after;
    for (index, event) in events.iter().enumerate() {
        let expected = after.checked_add(index as u64 + 1).ok_or(Error {
            slot: after,
            reason: "slot overflow",
        })?;
        if slot(&event.event_id) != Some(expected) {
            return Err(Error {
                slot: expected,
                reason: "non-contiguous event log",
            });
        }
        if let Some(mark) = event.consumed_through {
            if mark < after {
                return Err(Error {
                    slot: expected,
                    reason: "mark crosses checkpoint; reload full log",
                });
            }
            if mark < previous || mark >= expected {
                return Err(Error {
                    slot: expected,
                    reason: "invalid consumedThrough",
                });
            }
            previous = mark;
            // Each marked event follows every unmarked slot it covers.
            // Both streams keep physical order. Each index is visited twice
            // at most, even if a long run of writes shares a single mark.
            while next < (mark - after) as usize {
                if events[next].consumed_through.is_none() {
                    order.push(next);
                }
                next += 1;
            }
            order.push(index);
        }
    }
    order.extend((next..events.len()).filter(|&i| events[i].consumed_through.is_none()));
    Ok(order)
}
