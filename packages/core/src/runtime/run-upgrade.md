# Run upgrades

`run.experimental_upgrade()` moves a spec 9 run onto another deployment: it cancels the run and starts a new run whose event log begins with a copy of the old run's history.

The entry point is `upgradeRun()` in `runs.ts`; the plan, the seed writer and the replay identity live in `run-upgrade.ts`. The user-facing contract is in the docs at `foundations/versioning#upgrading-a-run-in-place`.

## Flow

1. Read the run and refuse it, before writing anything, when the World does not declare `runScopedCorrelationIds`, when it completed or failed, runs below spec 9, is a dynamic workflow run, was started with a start Hook, has retention 0 (its payloads are deleted when the cancel ends it), or its history cannot be replayed the same way (see [The seed](#the-seed)).
2. `start()` the same workflow on the target deployment (default `latest`) with the internal `RUN_UPGRADE_START` option. `start()` resolves the target and runs its checks (spec version, and the capability probe for another deployment) first, so a refused target leaves the old run as it was.
3. Once the target accepts, `start()` calls back to cancel the old run with `RUN_UPGRADE_CANCEL_REASON` and reload its final history. A run that is already cancelled skips the cancel, so an upgrade that failed after it can be repeated.
4. `start()` creates the run with the old run's input re-encrypted for the new run, writes the seed in-band, then sends the first queue message with `recovery: true`.

No World API is added: the seed is ordinary in-band event writes made by the caller before the run's first queue message, so no orchestrator can be running yet and the fence starts at `IN_BAND_SEQ_AT_RUN_CREATION`. The first message carries no `runInput`, so the first delivery loads the log instead of taking the turbo path.

If a seed write or the queue send fails, `start()` writes `run_cancelled` on the new run (best-effort), which releases the hook tokens it claimed, and rethrows. The old run stays cancelled.

## Replay identity

The VM seed (`runId:workflowName:deploymentId`) and the initial clock (`runIdCreatedAt(runId)`) decide correlation ids, hook tokens, `Math.random()`, `crypto.randomUUID()` and `Date.now()`. Copied events were decided under the old run's values, so the new run records `executionContext.replayIdentity = { runId, deploymentId }` of the run that produced the history (carried through repeated upgrades) and both engines read it through `readReplayIdentity()`.

`executionContext.upgradedFromRunId` records the direct predecessor.

QuickJS advances its clock from every event's `createdAt`; on an upgraded run it skips the new run's own `run_created` and `run_started`, which carry the time of the upgrade rather than history.

## The seed

`planRunUpgradeSeed()` copies the history in consumption order, minus the run lifecycle events (`run_*`), `noop` and `hook_conflict`:

- A step without `step_completed` or `step_failed` is dropped entirely, so the new run decides it again and dispatches it on the new deployment. A step's `step_retrying` history is kept only when the step finished.
- Waits are kept, open ones too: a live `sleep()` computes its deadline from the wall clock, so dropping an open wait would restart it. The `recovery: true` first message makes the delivery arm a timer for every open wait.
- Hooks are kept with their tokens. The cancel released the old run's tokens, and the seeded `hook_created` claims them for the new run; a `hook_conflict` answer fails the upgrade.

The plan refuses histories it cannot carry: rate-limit events (leases belong to the old run), any `hook_disposed`, and an open hook with token retention still in effect (the cancel would not release its token). A disposal is refused because the local World keeps a disposed hook id from being created again, by any run; a force-claimed disposal could only be written by the World anyway.

## World support

The copied events reuse the old run's step, wait and hook ids, so the World must keep those per run. `WorldCapabilities.runScopedCorrelationIds` declares it: world-vercel stores no step or wait rows for spec 9 runs and releases a terminal run's open hooks; world-local keys steps and waits by run. world-postgres keys `workflow_steps` and `workflow_hooks` by id alone, so it does not declare it, and upgrades there are refused before anything is written.

Each write carries the in-band fence position and the writer's slot snapshot (`eventCount`, the highest slot it has seen), as every in-band write must; world-vercel refuses an in-band write without the snapshot, while world-local does not check it. Each copied event keeps its `createdAt` as `occurredAt`. Writer-only fields (message ownership, timing and replay counters) are stripped. Encrypted payloads are decrypted with the old run's key and encrypted with the new run's; plaintext and unencrypted payloads are copied as bytes.

## Queue keys

Timer (`wait:…`) and step dispatch idempotency keys are built from correlation ids and contain no run id. An upgraded run reuses the old run's correlation ids, so its messages would be deduplicated against the old run's messages still held by the queue, and dropped. `scopeQueueKeyToRun()` prefixes those keys with the run id on upgraded runs only; other runs keep their keys unchanged.

## Capability

`start()` refuses an upgrade when the target creates runs below spec 9, or when a cross-deployment target's health check does not report `runUpgradeVersion`. Same-deployment upgrades use this release's `RUN_UPGRADE_VERSION`.

## Known limits

- A parent run awaiting the upgraded run observes `run_cancelled` and is not re-pointed at the new run.
- Webhook requests between the cancel and the seeded `hook_created` find no hook.
- Streams written by the old run stay on it.
- Nothing records that a cancelled run was already upgraded: upgrading it again starts a second continuation. Two concurrent upgrades of a run with an open hook end with one failing on `hook_conflict`; without hooks both continue.
- Seed events are written one request at a time.
- A World may bound how old an `occurredAt` it stores; a clamped timestamp changes the `Date.now()` values the new run replays.
