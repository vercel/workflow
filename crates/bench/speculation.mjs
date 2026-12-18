// Same physical order, different decisions: a receipt takes the predicted
// slot of an awaited step. Only a recorded mark can put the step first.
import assert from 'node:assert/strict';
import { scenario as claim } from '../../workbench/sim-world/scenarios/claim-hook-at-step-started.ts';
import { scenario as race } from '../../workbench/sim-world/scenarios/race-hook-before-probe.ts';

function checks(ahead, depth, buffered = false) {
  return {
    checkLog(events) {
      const receipt = events.findIndex((e) => e.eventType === 'hook_received');
      const step = events.findIndex((e) => e.eventType === 'step_completed');
      assert.ok(
        receipt > 0 && receipt < step,
        'receipt did not displace the step'
      );
      const mark = events[step].consumedThrough;
      if (ahead && !buffered)
        assert.ok(mark < receipt + 1, 'mark consumed the concurrent receipt');
      else assert.equal(mark, undefined);
    },
    checkDriver(stats) {
      if (depth === 0) assert.equal(stats.placements, 0);
      assert.equal(
        stats.rebases,
        Number(ahead),
        'unexpected cold replay or unsafe rebase'
      );
    },
  };
}

function displaced(id, marked, depth) {
  const ahead = marked && depth > 0;
  const winner = ahead ? 'unapproved' : 'approved';
  return {
    ...race,
    id,
    env: {
      WORKFLOW_ALLOW_SPECULATIVE_DECISIONS: marked ? '1' : '0',
      WORKFLOW_RUN_AHEAD_DEPTH: String(depth),
    },
    ...checks(ahead, depth),
    expect: { status: 'completed', output: `shipped-${winner}:race:doc-11` },
  };
}

export const scenarios = [
  displaced('awaited-hook', false, 1),
  displaced('depth-disabled', true, 0),
  displaced('displaced-marked', true, 1),
  displaced('displaced-deep', true, 10),
  {
    ...claim,
    id: 'displaced-buffered',
    env: {
      WORKFLOW_ALLOW_SPECULATIVE_DECISIONS: '0',
      WORKFLOW_RUN_AHEAD_DEPTH: '1',
    },
    ...checks(true, 1, true),
  },
];
