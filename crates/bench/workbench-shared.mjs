import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

export async function ready(server, origin, log) {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    assert.equal(server.exitCode, null, `Next exited; see ${log}`);
    try {
      const response = await fetch(
        `${origin}/.well-known/workflow/v1/manifest.json`,
        {
          signal: AbortSignal.timeout(5000),
        }
      );
      if (response.ok && (await response.text()).includes('addTenWorkflow'))
        return;
    } catch {
      // Next may not yet be listening or may still be compiling the route.
    }
    await delay(500);
  }
  throw Error(`Workflow manifest unavailable; see ${log}`);
}

export function checkDelivery(row, name, spec, guest) {
  const { runId } = row;
  assert.equal(row.name, name);
  assert.equal(row.runSpecVersion, spec);
  assert.equal(row.guest, guest, `${runId}: wrong guest selection`);
  if (row.stats.starts)
    assert.equal(row.stats.engine, guest, `${runId}: wrong guest execution`);
  assert.equal(row.stats.writerError, undefined);
  assert.equal(row.stats.dispatchError, undefined);
  assert.equal(row.stats.codec?.fallback ?? 0, 0, `${runId}: codec fallback`);
}
