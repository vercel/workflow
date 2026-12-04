import type { Event } from '@workflow/world';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  _repeatedStepTrackedRunCountForTests,
  _repeatedStepTrackerForTests,
  _repeatedStepWarnedKeyCountForTests,
  _resetRepeatedStepWarningsForTests,
  DEFAULT_REPEATED_STEP_WARNING_THRESHOLD,
  getRepeatedStepMilestone,
  getRepeatedStepWarningThreshold,
  maybeWarnRepeatedSteps,
} from './repeated-step-warning.js';

const ENV = 'WORKFLOW_REPEATED_STEP_WARNING_THRESHOLD';

let seq = 0;
function ev(
  eventType: string,
  correlationId: string,
  eventData?: Record<string, unknown>
): Event {
  seq++;
  return {
    eventId: `wevt_${String(seq).padStart(8, '0')}`,
    runId: 'wrun_1',
    eventType,
    correlationId,
    eventData,
    createdAt: new Date(0),
  } as unknown as Event;
}

/** `n` steps of `stepName`, each created and completed before the next. */
function sequential(stepName: string, n: number, prefix = stepName): Event[] {
  const events: Event[] = [];
  for (let i = 0; i < n; i++) {
    const cid = `${prefix}_${i}`;
    events.push(ev('step_created', cid, { stepName, input: [] }));
    events.push(ev('step_started', cid, {}));
    events.push(ev('step_completed', cid, { result: [] }));
  }
  return events;
}

/** `n` steps of `stepName` all created before any completes (Promise.all). */
function fanOut(stepName: string, n: number): Event[] {
  const events: Event[] = [];
  for (let i = 0; i < n; i++) {
    events.push(ev('step_created', `fan_${i}`, { stepName, input: [] }));
  }
  for (let i = 0; i < n; i++) {
    events.push(ev('step_completed', `fan_${i}`, { result: [] }));
  }
  return events;
}

function run(
  events: readonly Event[],
  runId = 'wrun_1',
  eventCount?: () => number
) {
  maybeWarnRepeatedSteps({
    runId,
    workflowName: 'wf',
    events,
    eventCount: eventCount ?? (() => events.length),
  });
}

function repeatedStepWarnings(warn: ReturnType<typeof vi.spyOn>): string[] {
  return warn.mock.calls
    .map((call) => call.map(String).join(' '))
    .filter((line) => line.includes('times in this workflow run'));
}

describe('getRepeatedStepMilestone', () => {
  it('returns the highest of 1x, 5x and 10x the threshold reached', () => {
    expect(getRepeatedStepMilestone(99, 100)).toBeUndefined();
    expect(getRepeatedStepMilestone(100, 100)).toBe(100);
    expect(getRepeatedStepMilestone(499, 100)).toBe(100);
    expect(getRepeatedStepMilestone(500, 100)).toBe(500);
    expect(getRepeatedStepMilestone(1_000, 100)).toBe(1_000);
    expect(getRepeatedStepMilestone(50_000, 100)).toBe(1_000);
  });

  it('never reaches a milestone when the threshold is 0', () => {
    expect(getRepeatedStepMilestone(1_000_000, 0)).toBeUndefined();
  });
});

describe('getRepeatedStepWarningThreshold', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    _resetRepeatedStepWarningsForTests();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    warn.mockRestore();
  });

  it('defaults to 100', () => {
    vi.stubEnv(ENV, '');
    expect(getRepeatedStepWarningThreshold()).toBe(100);
    expect(DEFAULT_REPEATED_STEP_WARNING_THRESHOLD).toBe(100);
  });

  it('reads a nonnegative integer, including 0', () => {
    vi.stubEnv(ENV, '25');
    expect(getRepeatedStepWarningThreshold()).toBe(25);
    vi.stubEnv(ENV, '0');
    expect(getRepeatedStepWarningThreshold()).toBe(0);
  });

  it('falls back to the default for invalid values, warning once per value', () => {
    vi.stubEnv(ENV, 'lots');
    expect(getRepeatedStepWarningThreshold()).toBe(100);
    expect(getRepeatedStepWarningThreshold()).toBe(100);
    vi.stubEnv(ENV, '-1');
    expect(getRepeatedStepWarningThreshold()).toBe(100);
    vi.stubEnv(ENV, '2.5');
    expect(getRepeatedStepWarningThreshold()).toBe(100);
    const lines = warn.mock.calls.map((c) => String(c[0]));
    expect(
      lines.filter((l) =>
        l.includes('Ignoring WORKFLOW_REPEATED_STEP_WARNING_THRESHOLD')
      )
    ).toHaveLength(3);
  });
});

describe('maybeWarnRepeatedSteps', () => {
  let warn: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    _resetRepeatedStepWarningsForTests();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    warn.mockRestore();
  });

  it('does not warn below the threshold', () => {
    run(sequential('checkStatus', 99));
    expect(repeatedStepWarnings(warn)).toHaveLength(0);
  });

  it('warns at 100 sequential creations, naming the step, count, event count and docs page', () => {
    const events = sequential('checkStatus', 100);
    run(events, 'wrun_1', () => 1234);
    const lines = repeatedStepWarnings(warn);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('Step "checkStatus" has run 100 times');
    expect(lines[0]).toContain('1234 events so far');
    expect(lines[0]).toContain('missing stop condition or deadline');
    expect(lines[0]).toContain(
      'https://workflow-sdk.dev/err/timeout-in-workflow'
    );
  });

  it('warns once at each milestone as the log grows, and never repeats one', () => {
    const all = sequential('checkStatus', 1_200);
    // Feed the log in growing slices, as replays of a growing run do.
    for (let n = 3; n <= all.length; n += 3 * 7) {
      run(all.slice(0, n));
      run(all.slice(0, n)); // the same log again: no new warning
    }
    run(all);
    run(all);
    const lines = repeatedStepWarnings(warn);
    expect(lines).toHaveLength(3);
    // The log grows 7 steps at a time, so each warning fires at the first
    // count at or past its milestone.
    expect(lines[0]).toMatch(/milestone\s+100\b/);
    expect(lines[1]).toMatch(/milestone\s+500\b/);
    expect(lines[2]).toMatch(/milestone\s+1000\b/);
  });

  it('only reads new events when the log continues the one it saw', () => {
    const all = sequential('checkStatus', 150);
    const first = all.slice(0, 150);
    run(first);
    const later = all; // same prefix, more events
    const eventCount = vi.fn(() => later.length);
    run(later, 'wrun_1', eventCount);
    // 100 was reached in `all`, counted across both calls, warned once.
    expect(repeatedStepWarnings(warn)).toHaveLength(1);
  });

  it('counts a Promise.all fan-out over one step once, not per item', () => {
    run(fanOut('processItem', 500));
    expect(repeatedStepWarnings(warn)).toHaveLength(0);
  });

  it('counts each batch of a sequence of fan-outs once', () => {
    const events: Event[] = [];
    for (let batch = 0; batch < 100; batch++) {
      for (let i = 0; i < 5; i++) {
        events.push(
          ev('step_created', `b${batch}_${i}`, {
            stepName: 'processItem',
            input: [],
          })
        );
      }
      for (let i = 0; i < 5; i++) {
        events.push(ev('step_completed', `b${batch}_${i}`, {}));
      }
    }
    run(events);
    const lines = repeatedStepWarnings(warn);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('has run 100 times');
  });

  it('counts an inline step created by its first step_started', () => {
    const events: Event[] = [];
    for (let i = 0; i < 100; i++) {
      events.push(
        ev('step_started', `inl_${i}`, {
          stepName: 'checkStatus',
          inline: true,
        })
      );
      events.push(ev('step_completed', `inl_${i}`, {}));
    }
    run(events);
    expect(repeatedStepWarnings(warn)).toHaveLength(1);
  });

  it('does not count retries of one step as repeats', () => {
    const events: Event[] = [
      ev('step_created', 's', { stepName: 'flaky', input: [] }),
    ];
    for (let i = 0; i < 200; i++) {
      events.push(ev('step_started', 's', {}));
      events.push(ev('step_retrying', 's', {}));
    }
    run(events);
    expect(repeatedStepWarnings(warn)).toHaveLength(0);
  });

  it('keeps counting when sleeps, hooks and other steps come between runs', () => {
    const events: Event[] = [];
    for (let i = 0; i < 100; i++) {
      const cid = `checkStatus_${i}`;
      events.push(
        ev('step_created', cid, { stepName: 'checkStatus', input: [] })
      );
      events.push(ev('step_started', cid, {}));
      events.push(ev('step_completed', cid, { result: [] }));
      events.push(ev('wait_created', `wait_${i}`, {}));
      events.push(ev('wait_completed', `wait_${i}`, {}));
      events.push(ev('hook_created', `hook_${i}`, {}));
      events.push(
        ev('step_created', `log_${i}`, { stepName: 'log', input: [] })
      );
      events.push(ev('step_completed', `log_${i}`, { result: [] }));
    }
    run(events);
    const lines = repeatedStepWarnings(warn);
    expect(lines).toHaveLength(2);
    expect(
      lines.some((l) => l.includes('Step "checkStatus" has run 100 times'))
    ).toBe(true);
    expect(lines.some((l) => l.includes('Step "log" has run 100 times'))).toBe(
      true
    );
  });

  it('counts step names separately', () => {
    run([...sequential('a', 60), ...sequential('b', 60)]);
    expect(repeatedStepWarnings(warn)).toHaveLength(0);
  });

  it('recounts when an event lands before the last one it saw (out-of-order insert)', () => {
    const head = sequential('checkStatus', 50);
    const created = ev('step_created', 'late_50', {
      stepName: 'checkStatus',
      input: [],
    });
    // Recorded before `other` but delivered after it: the log index inserts
    // it in sorted position, before an event this run already counted.
    const completed = ev('step_completed', 'late_50', { result: [] });
    const other = ev('wait_created', 'wait_1', {});
    run([...head, created, other]);
    run([
      ...head,
      created,
      completed,
      other,
      ...sequential('checkStatus', 60, 'next'),
    ]);
    // 50 + 1 + 60 sequential runs of the step: past the first milestone.
    expect(repeatedStepWarnings(warn)).toHaveLength(1);
  });

  it('recounts when an event it counted is removed (run-ahead repair)', () => {
    const head = sequential('checkStatus', 60);
    const speculative = sequential('checkStatus', 30, 'spec');
    run([...head, ...speculative]);
    // Repair drops the speculative events; the log continues from `head`.
    run([...head, ...sequential('checkStatus', 30, 'real')]);
    // 60 + 30 real runs: below the milestone, so the dropped ones must not count.
    expect(repeatedStepWarnings(warn)).toHaveLength(0);
  });

  it('counts a slice that does not continue the kept log from its start', () => {
    run(sequential('checkStatus', 60, 'early'));
    // A QuickJS snapshot delta in a new process: none of the earlier events.
    run(sequential('checkStatus', 60, 'late'));
    expect(repeatedStepWarnings(warn)).toHaveLength(0);
    run(sequential('checkStatus', 100, 'later'));
    expect(repeatedStepWarnings(warn)).toHaveLength(1);
  });

  it('adds a partial slice (QuickJS feed or snapshot delta) to the kept counts', () => {
    const all = sequential('checkStatus', 100);
    run(all.slice(0, 150));
    // Only the events after the first slice, as QuickJS feeds its VM.
    maybeWarnRepeatedSteps({
      runId: 'wrun_1',
      workflowName: 'wf',
      events: all.slice(150),
      eventCount: () => all.length,
      partial: true,
    });
    expect(repeatedStepWarnings(warn)).toHaveLength(1);
  });

  it('does not count a step twice when a partial slice overlaps counted events', () => {
    const all = sequential('checkStatus', 99);
    run(all);
    // A snapshot delta that starts a few steps before the end of what was
    // already counted.
    maybeWarnRepeatedSteps({
      runId: 'wrun_1',
      workflowName: 'wf',
      events: all.slice(all.length - 30),
      eventCount: () => all.length,
      partial: true,
    });
    expect(repeatedStepWarnings(warn)).toHaveLength(0);
  });

  it('counts a partial slice in a new process from its start only', () => {
    maybeWarnRepeatedSteps({
      runId: 'wrun_1',
      workflowName: 'wf',
      events: sequential('checkStatus', 99),
      eventCount: () => 0,
      partial: true,
    });
    expect(repeatedStepWarnings(warn)).toHaveLength(0);
  });

  it('keeps warnings separate per run', () => {
    const events = sequential('checkStatus', 100);
    run(events, 'wrun_a');
    run(events, 'wrun_b');
    expect(repeatedStepWarnings(warn)).toHaveLength(2);
  });

  it('calls eventCount only when it logs a warning', () => {
    const eventCount = vi.fn(() => 0);
    run(sequential('checkStatus', 99), 'wrun_1', eventCount);
    expect(eventCount).not.toHaveBeenCalled();
  });

  it('honours a custom threshold: warns at 1x, 5x and 10x it', () => {
    vi.stubEnv(ENV, '3');
    run(sequential('checkStatus', 30));
    // One call that crosses every milestone logs the highest one.
    expect(repeatedStepWarnings(warn)).toHaveLength(1);
    expect(repeatedStepWarnings(warn)[0]).toContain('has run 30 times');
  });

  it('with the threshold at 0 logs nothing and keeps no state (main behaviour)', () => {
    vi.stubEnv(ENV, '0');
    const eventCount = vi.fn(() => 0);
    run(sequential('checkStatus', 2_000), 'wrun_1', eventCount);
    expect(warn).not.toHaveBeenCalled();
    expect(eventCount).not.toHaveBeenCalled();
    expect(_repeatedStepTrackedRunCountForTests()).toBe(0);
  });

  it('bounds the runs it keeps counts for', () => {
    const events = sequential('checkStatus', 1);
    for (let i = 0; i < 2_500; i++) run(events, `wrun_${i}`);
    expect(_repeatedStepTrackedRunCountForTests()).toBeLessThanOrEqual(1_000);
  });

  it('drops only the least recently used run at the cap, keeping a partial-only run counted', () => {
    const feed = (events: Event[]) =>
      maybeWarnRepeatedSteps({
        runId: 'wrun_snap',
        workflowName: 'wf',
        events,
        eventCount: () => 0,
        partial: true,
      });
    // A QuickJS snapshot run: only partial slices, never its full log.
    feed(sequential('checkStatus', 60, 'a'));
    const filler = sequential('other', 1);
    for (let i = 0; i < 998; i++) run(filler, `wrun_fill_${i}`);
    feed(sequential('checkStatus', 1, 'b')); // used again: now most recent
    for (let i = 998; i < 1_100; i++) run(filler, `wrun_fill_${i}`);
    expect(_repeatedStepTrackedRunCountForTests()).toBeLessThanOrEqual(1_000);
    feed(sequential('checkStatus', 40, 'c'));
    // 60 + 1 + 40: the counts survived the runs evicted around it.
    expect(repeatedStepWarnings(warn)).toHaveLength(1);
  });

  it('continues the kept counts on the next full log after QuickJS fed slices', () => {
    const all = sequential('checkStatus', 30);
    run(all.slice(0, 30)); // invocation start: the full log so far
    maybeWarnRepeatedSteps({
      runId: 'wrun_1',
      workflowName: 'wf',
      events: all.slice(30, 60), // events fed to the VM on later turns
      eventCount: () => 60,
      partial: true,
    });
    const tracker = _repeatedStepTrackerForTests('wrun_1');
    run([...all, ...sequential('checkStatus', 1, 'next')]); // next invocation
    // A pure append of what was counted: same tracker, no recount.
    expect(_repeatedStepTrackerForTests('wrun_1')).toBe(tracker);
  });

  it('bounds the warnings it remembers', () => {
    vi.stubEnv(ENV, '1');
    const events = sequential('checkStatus', 1);
    for (let i = 0; i < 10_050; i++) run(events, `wrun_${i}`);
    expect(_repeatedStepWarnedKeyCountForTests()).toBeLessThanOrEqual(10_000);
    expect(repeatedStepWarnings(warn)).toHaveLength(10_050);
  });

  it('never throws, even when the event count callback does', () => {
    expect(() =>
      run(sequential('checkStatus', 100), 'wrun_1', () => {
        throw new Error('boom');
      })
    ).not.toThrow();
  });

  it('ignores events without a correlation id or step name', () => {
    const odd = [
      { eventId: 'x1', eventType: 'run_started' },
      { eventId: 'x2', eventType: 'step_created', correlationId: 'c' },
    ] as unknown as Event[];
    expect(() => run(odd)).not.toThrow();
  });
});
