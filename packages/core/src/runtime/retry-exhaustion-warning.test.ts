import { type Event, slotToEventId } from '@workflow/world';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  _resetRetryExhaustionWarningsForTests,
  countRetryExhaustionsByStep,
  DEFAULT_RETRY_EXHAUSTION_WARNING_THRESHOLD,
  getRetryExhaustionWarningThreshold,
  maybeWarnRepeatedRetryExhaustion,
  scanRetryExhaustions,
} from './retry-exhaustion-warning.js';

const RUN = 'wrun_retry_exhaustion';
const STEP = 'step//./workflows/poll//checkStatus';
let seq = 0;

function event(
  eventType: string,
  correlationId: string,
  eventData: Record<string, unknown> = {}
): Event {
  return {
    eventType,
    runId: RUN,
    eventId: `evnt_${String(seq++).padStart(6, '0')}`,
    createdAt: new Date(),
    correlationId,
    eventData,
  } as unknown as Event;
}

/** A step that used every retry: fails, retries `retries` times, fails. */
function exhaustedStep(id: string, retries = 3, stepName = STEP): Event[] {
  const events = [event('step_created', id, { stepName, input: undefined })];
  for (let attempt = 1; attempt <= retries; attempt++) {
    events.push(event('step_started', id, { stepName }));
    events.push(event('step_retrying', id, { stepName, error: undefined }));
  }
  events.push(event('step_started', id, { stepName }));
  events.push(event('step_failed', id, { stepName, error: undefined }));
  return events;
}

/** A step whose first attempt threw FatalError: no retry. */
function fatalStep(id: string): Event[] {
  return [
    event('step_created', id, { stepName: STEP, input: undefined }),
    event('step_started', id, { stepName: STEP }),
    event('step_failed', id, { stepName: STEP, error: undefined }),
  ];
}

/**
 * A step whose retry was scheduled but whose message hit the delivery cap
 * before any delivery started it again (`MAX_DELIVERIES_EXCEEDED`).
 */
function deliveryCapStep(id: string): Event[] {
  return [
    event('step_created', id, { stepName: STEP, input: undefined }),
    event('step_started', id, { stepName: STEP }),
    event('step_retrying', id, { stepName: STEP, error: undefined }),
    event('step_failed', id, { stepName: STEP, error: undefined }),
  ];
}

function exhaustedSteps(n: number, stepName = STEP): Event[] {
  return Array.from({ length: n }, (_, i) =>
    exhaustedStep(`step_${stepName}_${i}`, 3, stepName)
  ).flat();
}

describe('countRetryExhaustionsByStep', () => {
  it('counts steps that ran out of retries, by step name', () => {
    const counts = countRetryExhaustionsByStep([
      ...exhaustedSteps(3),
      ...exhaustedSteps(2, 'step//./workflows/poll//other'),
    ]);
    expect(counts.get(STEP)).toBe(3);
    expect(counts.get('step//./workflows/poll//other')).toBe(2);
  });

  it('does not count a FatalError thrown on the first attempt', () => {
    expect(countRetryExhaustionsByStep(fatalStep('s1')).size).toBe(0);
  });

  it('does not count a delivery-cap failure after a scheduled retry', () => {
    expect(countRetryExhaustionsByStep(deliveryCapStep('s1')).size).toBe(0);
  });

  it('does not count a step that retried and then succeeded', () => {
    const events = [
      event('step_created', 's1', { stepName: STEP, input: undefined }),
      event('step_started', 's1', { stepName: STEP }),
      event('step_retrying', 's1', { stepName: STEP, error: undefined }),
      event('step_started', 's1', { stepName: STEP }),
      event('step_completed', 's1', { stepName: STEP, result: undefined }),
    ];
    expect(countRetryExhaustionsByStep(events).size).toBe(0);
  });

  it('counts a run whose step failures carry no step name, using step_created', () => {
    const events = [
      event('step_created', 's1', { stepName: STEP, input: undefined }),
      event('step_started', 's1', {}),
      event('step_retrying', 's1', { error: undefined }),
      event('step_started', 's1', {}),
      event('step_failed', 's1', { error: undefined }),
    ];
    expect(countRetryExhaustionsByStep(events).get(STEP)).toBe(1);
  });

  it('counts the crashed-final-attempt path (started, then failed with no body error)', () => {
    // failStepForExhaustedRetries: the last attempt started and never
    // recorded an outcome; the next delivery writes step_failed.
    const events = [
      event('step_created', 's1', { stepName: STEP, input: undefined }),
      event('step_started', 's1', { stepName: STEP }),
      event('step_retrying', 's1', { stepName: STEP, error: undefined }),
      event('step_started', 's1', { stepName: STEP }),
      event('step_failed', 's1', { stepName: STEP, error: undefined }),
    ];
    expect(countRetryExhaustionsByStep(events).get(STEP)).toBe(1);
  });

  it('counts a step once even when the log holds a duplicate step_failed', () => {
    const events = [
      ...exhaustedStep('s1'),
      event('step_failed', 's1', { stepName: STEP, error: undefined }),
    ];
    expect(countRetryExhaustionsByStep(events).get(STEP)).toBe(1);
  });

  it('names an inline step (no step_created) from its step_started', () => {
    const events = [
      event('step_started', 's1', { stepName: STEP, input: undefined }),
      event('step_retrying', 's1', { error: undefined }),
      event('step_started', 's1', {}),
      event('step_failed', 's1', { error: undefined }),
    ];
    expect(countRetryExhaustionsByStep(events).get(STEP)).toBe(1);
  });

  describe('with maxRetries known from the step registry', () => {
    const maxRetries3 = () => 3;

    /** Retries `retries` times, then throws FatalError on the next attempt. */
    function fatalAfterRetries(id: string, retries: number): Event[] {
      const events = [event('step_created', id, { stepName: STEP })];
      for (let attempt = 1; attempt <= retries; attempt++) {
        events.push(event('step_started', id, { stepName: STEP }));
        events.push(event('step_retrying', id, { stepName: STEP }));
      }
      events.push(event('step_started', id, { stepName: STEP }));
      events.push(event('step_failed', id, { stepName: STEP }));
      return events;
    }

    it('does not count a step that retried and then threw FatalError', () => {
      const events = Array.from({ length: 10 }, (_, i) =>
        fatalAfterRetries(`fatal_late_${i}`, 1)
      ).flat();
      expect(countRetryExhaustionsByStep(events, maxRetries3).get(STEP)).toBe(
        undefined
      );
    });

    it('counts a step whose attempts reached maxRetries + 1 (spec 8: step_started count)', () => {
      const counts = countRetryExhaustionsByStep(
        exhaustedSteps(3),
        maxRetries3
      );
      expect(counts.get(STEP)).toBe(3);
    });

    it('uses the attempt on step_failed when present (spec 9)', () => {
      const id = 'spec9_step';
      const events = [
        event('step_created', id, { stepName: STEP }),
        event('step_started', id, { stepName: STEP }),
        event('step_retrying', id, { stepName: STEP, attempt: 1 }),
        event('step_started', id, { stepName: STEP }),
        event('step_failed', id, { stepName: STEP, attempt: 4 }),
      ];
      expect(countRetryExhaustionsByStep(events, maxRetries3).get(STEP)).toBe(
        1
      );
    });

    it('counts duplicate starts of one attempt under the same owner as total attempts do', () => {
      const id = 'dup_starts';
      const events = [event('step_created', id, { stepName: STEP })];
      // Two owners each wrote two starts: total attempts = max per owner = 2.
      for (const owner of ['m1', 'm1', 'm2', 'm2']) {
        events.push(
          event('step_started', id, { stepName: STEP, ownerMessageId: owner })
        );
      }
      events.push(event('step_retrying', id, { stepName: STEP }));
      events.push(
        event('step_started', id, { stepName: STEP, ownerMessageId: 'm3' })
      );
      events.push(event('step_failed', id, { stepName: STEP }));
      // 2 attempts < maxRetries + 1 = 4: not exhausted.
      expect(countRetryExhaustionsByStep(events, maxRetries3).get(STEP)).toBe(
        undefined
      );
    });

    it('falls back to the retry rule when the step is not registered here', () => {
      const events = fatalAfterRetries('unregistered', 1);
      expect(
        countRetryExhaustionsByStep(events, () => undefined).get(STEP)
      ).toBe(1);
    });
  });

  it('handles an empty log and events with no eventData', () => {
    expect(countRetryExhaustionsByStep([]).size).toBe(0);
    expect(
      countRetryExhaustionsByStep([
        { eventType: 'run_created', runId: RUN } as unknown as Event,
      ]).size
    ).toBe(0);
  });
});

describe('scanRetryExhaustions', () => {
  /** The same events with slot-numbered ids, as a spec 9 log carries. */
  const slotted = (events: Event[]): Event[] =>
    events.map((e, i) => ({ ...e, eventId: slotToEventId(i + 1) }) as Event);

  it('continues across any split of the log, a step mid-retry included', () => {
    const log = slotted(exhaustedSteps(4));
    const whole = countRetryExhaustionsByStep(log).get(STEP);
    expect(whole).toBe(4);
    for (let cut = 0; cut <= log.length; cut++) {
      const head = scanRetryExhaustions(log.slice(0, cut));
      expect(
        scanRetryExhaustions(log.slice(cut), head).counts.get(STEP) ?? 0
      ).toBe(whole);
    }
  });

  it('skips tail events the scan it continues already covered', () => {
    const log = slotted(exhaustedSteps(3));
    const cut = Math.floor(log.length / 2);
    const head = scanRetryExhaustions(log.slice(0, cut));
    // A tail read from a cursor that lags the heap starts below the cut.
    const overlapping = scanRetryExhaustions(log.slice(cut - 5), head);
    expect(overlapping.counts.get(STEP)).toBe(
      countRetryExhaustionsByStep(log).get(STEP)
    );
  });

  it('leaves the scan it continues unchanged', () => {
    const log = slotted(exhaustedSteps(2));
    const head = scanRetryExhaustions(log.slice(0, 3));
    const before = JSON.stringify([...head.starts], (_k, v) =>
      v instanceof Map ? [...v] : v
    );
    scanRetryExhaustions(log.slice(3), head);
    scanRetryExhaustions(log.slice(3), head);
    expect(head.counts.size).toBe(0);
    expect(
      JSON.stringify([...head.starts], (_k, v) =>
        v instanceof Map ? [...v] : v
      )
    ).toBe(before);
  });

  it('forgets completed steps', () => {
    const log = slotted([
      event('step_created', 'done', { stepName: STEP, input: undefined }),
      event('step_started', 'done', { stepName: STEP }),
      event('step_retrying', 'done', { stepName: STEP, error: undefined }),
      event('step_started', 'done', { stepName: STEP }),
      event('step_completed', 'done', { result: undefined }),
    ]);
    const scan = scanRetryExhaustions(log);
    expect(scan.starts.size).toBe(0);
    expect(scan.retried.size).toBe(0);
  });
});

describe('maybeWarnRepeatedRetryExhaustion', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  const env = process.env.WORKFLOW_RETRY_EXHAUSTION_WARNING_THRESHOLD;

  beforeEach(() => {
    _resetRetryExhaustionWarningsForTests();
    delete process.env.WORKFLOW_RETRY_EXHAUSTION_WARNING_THRESHOLD;
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
    if (env === undefined) {
      delete process.env.WORKFLOW_RETRY_EXHAUSTION_WARNING_THRESHOLD;
    } else {
      process.env.WORKFLOW_RETRY_EXHAUSTION_WARNING_THRESHOLD = env;
    }
  });

  const warnings = () =>
    warn.mock.calls
      .map((args) => String(args[0]))
      .filter((line) => line.includes('has run out of retries'));

  const check = (events: Event[], runId = RUN) =>
    maybeWarnRepeatedRetryExhaustion({ runId, workflowName: 'wf', events });

  it('defaults to 10', () => {
    expect(DEFAULT_RETRY_EXHAUSTION_WARNING_THRESHOLD).toBe(10);
    expect(getRetryExhaustionWarningThreshold()).toBe(10);
  });

  it('does not warn at 9 exhaustions', () => {
    check(exhaustedSteps(9));
    expect(warnings()).toHaveLength(0);
  });

  it('warns at 10, naming the step and suggesting FatalError and idempotency', () => {
    check(exhaustedSteps(10));
    const lines = warnings();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('Step "checkStatus"');
    expect(lines[0]).toContain('run out of retries 10 times');
    expect(lines[0]).toContain('throw FatalError');
    expect(lines[0]).toContain('idempotent');
    expect(lines[0]).toContain(RUN);
  });

  it('warns only once per run and step, even as the count keeps growing', () => {
    check(exhaustedSteps(10));
    check(exhaustedSteps(10));
    check(exhaustedSteps(25));
    expect(warnings()).toHaveLength(1);
  });

  it('warns separately for another run and for another step', () => {
    check(exhaustedSteps(10));
    check(exhaustedSteps(10), 'wrun_other');
    check([...exhaustedSteps(10), ...exhaustedSteps(10, 'step//./wf//b')]);
    expect(warnings()).toHaveLength(3);
  });

  it('does not count user FatalError failures', () => {
    check(Array.from({ length: 20 }, (_, i) => fatalStep(`fatal_${i}`)).flat());
    expect(warnings()).toHaveLength(0);
  });

  it('does not count delivery-cap failures', () => {
    check(
      Array.from({ length: 20 }, (_, i) => deliveryCapStep(`cap_${i}`)).flat()
    );
    expect(warnings()).toHaveLength(0);
  });

  it('honours a custom threshold', () => {
    process.env.WORKFLOW_RETRY_EXHAUSTION_WARNING_THRESHOLD = '3';
    check(exhaustedSteps(2));
    expect(warnings()).toHaveLength(0);
    check(exhaustedSteps(3));
    expect(warnings()).toHaveLength(1);
  });

  it('0 turns the warning off and skips the scan', () => {
    process.env.WORKFLOW_RETRY_EXHAUSTION_WARNING_THRESHOLD = '0';
    const events = exhaustedSteps(50);
    const iterator = vi.spyOn(events, Symbol.iterator);
    check(events);
    expect(warnings()).toHaveLength(0);
    expect(iterator).not.toHaveBeenCalled();
  });

  it('falls back to the default for an invalid value and says so once', () => {
    process.env.WORKFLOW_RETRY_EXHAUSTION_WARNING_THRESHOLD = 'lots';
    expect(getRetryExhaustionWarningThreshold()).toBe(10);
    expect(getRetryExhaustionWarningThreshold()).toBe(10);
    const ignored = warn.mock.calls.filter((args) =>
      String(args[0]).includes(
        'Ignoring WORKFLOW_RETRY_EXHAUSTION_WARNING_THRESHOLD'
      )
    );
    expect(ignored).toHaveLength(1);
  });

  it('never throws, even for a malformed log', () => {
    expect(() =>
      check([null as unknown as Event, ...exhaustedSteps(10)])
    ).not.toThrow();
  });

  it('clears per-step bookkeeping on caught first-attempt FatalErrors and delivery-cap failures', () => {
    const events = [
      ...Array.from({ length: 5 }, (_, i) => fatalStep(`fatal_${i}`)).flat(),
      ...Array.from({ length: 5 }, (_, i) =>
        deliveryCapStep(`cap_${i}`)
      ).flat(),
    ];
    const scan = maybeWarnRepeatedRetryExhaustion({
      runId: 'wrun_cleanup',
      workflowName: 'workflow//./wf//run',
      events,
    });
    expect(scan).toBeDefined();
    expect(scan?.starts.size).toBe(0);
    expect(scan?.retried.size).toBe(0);
    expect(scan?.lastStepEvent.size).toBe(0);
    expect(warnings()).toHaveLength(0);
  });

  it('bounds remembered keys: clears them when the cap is hit', () => {
    // 10_000 distinct runs fill the set; the next one clears it, so the
    // first run can warn again.
    const events = exhaustedSteps(10);
    for (let i = 0; i < 10_000; i++) check(events, `wrun_${i}`);
    expect(warnings()).toHaveLength(10_000);
    check(events, 'wrun_next');
    check(events, 'wrun_0');
    expect(warnings()).toHaveLength(10_002);
  });
});
