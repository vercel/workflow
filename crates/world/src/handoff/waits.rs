//! A suspended join can contain steps, ordinary hooks and durable sleeps.
//! Register hooks and bind deadlines before entering any step body.
use std::collections::{HashMap, HashSet};

use anyhow::{Context, Result, ensure};
use workflow_sdk_core::spec9::{
    Event, Kind,
    dispatch::timers::{self, Wait},
    live::{Input, Invocation},
};
use workflow_sdk_payload::Payload;

use super::{Action, Background, Change, PendingStep, World, Writer, hooks::Hook, now};

#[derive(Default)]
pub(super) struct Group {
    pub open: Vec<Wait>,
    pub hooks: Vec<Hook>,
    // Existing creations precede the uncommitted suffix. A wait created
    // in an earlier pass of this same delivery also belongs to the prefix.
    first_new: usize,
    due: Vec<usize>,
}

impl Group {
    pub fn prepare(
        items: Vec<Invocation<Payload>>,
        recorded: &HashMap<String, Option<String>>,
        owner: Option<&str>,
    ) -> Result<(Vec<Invocation<Payload>>, Self)> {
        let mut group = Self::default();
        if items.iter().all(|i| matches!(i, Invocation::Step { .. })) {
            return Ok((items, group));
        }
        let owner = owner.context("a durable timer requires a queue delivery")?;
        let at = now()?;
        let mut steps = Vec::new();
        let mut fresh = Vec::new();
        for item in items {
            let (id, due, has_created_event) = match item {
                Invocation::Wait {
                    correlation_id,
                    resume_at,
                    has_created_event,
                } => (correlation_id, resume_at, has_created_event),
                Invocation::Step { .. } => {
                    steps.push(item);
                    continue;
                }
                Invocation::Hook {
                    correlation_id,
                    token,
                    has_created_event,
                    metadata: None,
                    token_retention_until: None,
                    abort_reason: None,
                    abort_requested: false,
                    force: false,
                    is_system: false,
                    is_webhook: false,
                    start_hook: false,
                    disposed: false,
                    ..
                } => {
                    group.hooks.push(Hook {
                        id: correlation_id,
                        token,
                        created: has_created_event,
                    });
                    continue;
                }
                _ => anyhow::bail!("unsupported operation in SDK join"),
            };
            ensure!(due <= 8_640_000_000_000_000, "wait deadline out of range");
            let creator = recorded.get(&id);
            let wait = Wait {
                id,
                due,
                creator: creator.cloned().unwrap_or_else(|| Some(owner.into())),
            };
            if has_created_event {
                if creator.is_some() && due <= at {
                    group.due.push(group.open.len());
                }
                group.open.push(wait);
            } else {
                fresh.push(wait);
            }
        }
        let mut tokens = HashSet::new();
        ensure!(
            group
                .hooks
                .iter()
                .all(|hook| !hook.token.is_empty() && tokens.insert(hook.token.as_str())),
            "expected distinct nonempty hook tokens"
        );
        group.first_new = group.open.len();
        group.open.extend(fresh);
        Ok((steps, group))
    }

    pub fn check_budget(&self, remaining: u64, steps: usize) -> Result<()> {
        // Reserve starts, outcomes, all uncommitted creations, one
        // completion per open wait and a final workflow result.
        let hooks = self.hooks.len() + self.hooks.iter().filter(|h| !h.created).count();
        let required = 2 * steps + self.open.len() + (self.open.len() - self.first_new) + hooks;
        ensure!(remaining > required as u64, "SDK event limit reached");
        Ok(())
    }

    pub fn create(
        &self,
        writer: &mut Writer<'_, impl World>,
        mut events: Option<&mut Vec<Event<Payload>>>,
    ) -> Result<()> {
        for wait in &self.open[self.first_new..] {
            let at = writer.append(
                Change::Arm {
                    id: &wait.id,
                    resume_at: wait.due,
                    creator: wait.creator.as_deref().expect("new wait has an owner"),
                },
                None,
            )?;
            if let Some(events) = &mut events {
                events.push(writer.event(
                    &wait.id,
                    at,
                    Kind::WaitCreated {
                        resume_at: wait.due,
                    },
                ));
            }
        }
        Ok(())
    }

    pub fn complete_due(
        &self,
        writer: &mut Writer<'_, impl World>,
    ) -> Result<Option<Input<Payload>>> {
        if self.due.is_empty() {
            return Ok(None);
        }
        // A TypeScript producer may send just the first timer in each
        // creator's chain. Cover its successor before closing the head.
        let committed = &self.open[..self.first_new];
        let completing: Vec<_> = self.due.iter().map(|&i| committed[i].id.clone()).collect();
        let mut next: HashMap<_, _> = timers::before_completion(committed, &completing)
            .into_iter()
            .map(|i| (committed[i].creator.as_deref(), &committed[i]))
            .collect();
        let after = writer.fence.cursor.seq;
        let mut events = Vec::with_capacity(self.due.len());
        for &i in &self.due {
            let wait = &committed[i];
            let successor = next.remove(&wait.creator.as_deref());
            let at = writer.append(
                Change::Elapsed {
                    id: &wait.id,
                    resume_at: wait.due,
                    successor,
                },
                None,
            )?;
            events.push(writer.event(
                &wait.id,
                at,
                Kind::WaitCompleted {
                    resume_at: Some(wait.due),
                },
            ));
        }
        Ok(Some(Input::Append { after, events }))
    }

    pub fn park(
        &self,
        pending: Vec<PendingStep>,
        recorded: &HashMap<String, Option<String>>,
    ) -> Action {
        let retry = pending
            .iter()
            .filter_map(|step| match step.state {
                Background::Retrying { due, .. } => Some(due),
                _ => None,
            })
            .min();
        if let Some(wait) = self.open.iter().min_by_key(|wait| wait.due) {
            if retry.is_none_or(|at| wait.due <= at) {
                return Action::Sleeping {
                    correlation_id: wait.id.clone(),
                    wake_at_ms: wait.due,
                    created: !recorded.contains_key(&wait.id),
                    pending,
                };
            }
        }
        match retry {
            Some(wake_at_ms) => Action::Retrying {
                wake_at_ms,
                pending,
            },
            None if pending.is_empty() && !self.hooks.is_empty() => {
                Action::Waiting(self.hooks[0].token.clone())
            }
            None => Action::Dispatched { pending },
        }
    }
}
