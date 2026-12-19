import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { cases } from './workbench-cases.mjs';

// Check the stamped VM against the request too: matching a delivery to
// its own stamp alone cannot catch a misconfigured server or client.
const overrides = new Map(
  cases.filter((c) => c.guest).map((c) => [c.title, c.guest])
);
export function expectedGuests(tracked, vm) {
  return new Map(
    tracked.map(({ runId, testName }) => [runId, overrides.get(testName) ?? vm])
  );
}

// A new skip must not be masked by a new passing test. These fixtures
// exist only on the two Next workbenches.
const nextOnly = [
  'wellKnownAgentWorkflow (.well-known/agent)',
  'should work with react rendering in step',
  'importedStepOnlyWorkflow',
  'addTenWorkflow via pages router',
  'providerModelSerdeWorkflow - an AI SDK model created in the workflow body deserializes in a step',
  'plainModuleDoneHook resumed via plain API route (o2flow shape)',
  'onRunCompleted receives the Run and can read its return value',
  'onRunFailed receives the hydrated error with errorCode and cause',
];

export function checkCoreSuite(
  results,
  vm,
  { deployed = false, next = true } = {}
) {
  const allowed = new Set([
    'experimental_rateLimit: fails a run created below spec 10',
    'experimental_lock: fails a run created below spec 11',
    'declines to take a token from a run whose runtime predates involuntary disposal: the claimer gets an ordinary HookConflictError',
    ...(next ? [] : nextOnly),
  ]);
  if (deployed) {
    allowed.add("deploymentId: 'latest' is a no-op in non-Vercel worlds");
    allowed.add('should work with react rendering in step');
    allowed.add(
      'health check endpoint (HTTP) - workflow endpoint responds to __health query parameter'
    );
  } else {
    allowed.add(
      'experimental_retention: 0 purges the run payloads once the run finishes'
    );
  }
  if (vm === 'quickjs')
    allowed.add('parallelBranchesAdvanceIndependentlyWorkflow');
  for (const test of results) {
    if (test.status !== 'passed')
      assert.ok(
        test.status === 'skipped' && allowed.has(test.title),
        `unexpected ${test.status}: ${test.title}`
      );
  }
  // Node additionally runs eight explicit QuickJS starts and the
  // Node-only early advance test.
  const minimum = (vm === 'node' ? 204 : 196) - allowed.size;
  assert.ok(
    results.filter((t) => t.status === 'passed').length >= minimum,
    'missing core tests'
  );
}

export async function ready(server, origin, log) {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    assert.equal(server.exitCode, null, `Server exited; see ${log}`);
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
      // The server may not yet be listening or may still be compiling the route.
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
