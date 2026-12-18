// Inspect the actual SQLite frames with the shipping reader. Checking the
// workflow result alone would also pass if every step copied the full chat.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import {
  StateContext,
  stateSourceId,
} from '../../packages/core/dist/serialization/state-refs.js';
import { prepareReplayPayload } from '../../packages/core/dist/serialization.js';

const { parse } = createRequire(
  new URL('../../packages/core/package.json', import.meta.url)
)('devalue');

async function plaintext(payload) {
  const { data } = await prepareReplayPayload(
    Buffer.from(payload.data, 'base64')
  );
  const bytes = Buffer.from(data);
  assert.equal(bytes.toString('ascii', 0, 4), 'devl');
  return bytes.toString('utf8', 4);
}

function inspectInput(value, name, summary) {
  assert.equal(value.stateRefs, 1);
  assert.ok(Object.isFrozen(value.args[0].history));
  if (name.endsWith('//stateRefsSummary')) {
    assert.equal(value.args[0].turns, 8);
    summary.fanOut++;
  }
}

export async function inspectState(db, runId) {
  const rows = db
    .prepare('SELECT doc FROM events WHERE run_id = ? ORDER BY seq')
    .all(runId);
  const context = new StateContext();
  const summary = {
    snapshots: 0,
    patches: 0,
    references: 0,
    sources: 0,
    fanOut: 0,
    retries: 0,
  };
  let source;
  let latest;
  for (const { doc } of rows) {
    const event = JSON.parse(doc);
    const { eventType, eventData: data } = event;
    if (eventType === 'step_retrying') summary.retries++;
    const input = eventType === 'step_started' || eventType === 'step_created';
    const payload = input ? data.input : (data?.result ?? data?.payload);
    if (!payload) continue;
    const text = await plaintext(payload);
    if (eventType === 'hook_received') {
      source = stateSourceId(event);
      context.addSource(source, parse(text));
      continue;
    }
    const value = parse(text, {
      StateSrcV1: (pair) => {
        assert.deepEqual(pair, [source, ['text']]);
        summary.sources++;
        return context.reviveSourceRef(pair);
      },
      StateRefV1: (record) => {
        if (input) {
          if (record.kind === 'ref') {
            assert.equal(record.version, latest);
            summary.references++;
          } else assert.equal(record.kind, 'full');
          return context.reviveInput(record);
        }
        if (record.kind === 'full') summary.snapshots++;
        else {
          assert.equal(record.kind, 'patch');
          assert.equal(record.base, latest);
          summary.patches++;
        }
        latest = record.version;
        return context.revive(record);
      },
    });
    if (input) inspectInput(value, data.stepName, summary);
  }
  assert.deepEqual(summary, {
    snapshots: 1,
    patches: 7,
    references: 15,
    sources: 1,
    fanOut: 8,
    retries: 1,
  });
  return summary;
}
