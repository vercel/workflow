// An experimental continuation companion runs inside the existing Node VM.
import { createHash } from 'node:crypto';
import { types } from 'node:util';
import { deserialize, serialize } from 'node:v8';
import {
  FatalError,
  HookConflictError,
  HookForceClaimedError,
  RateLimitMaxWaitError,
  ReplayDivergenceError,
  RetryableError,
  RuntimeDecryptionError,
  SerializationError,
  StreamError,
  WorkflowStartError,
} from '@workflow/errors';
import { WORKFLOW_DESERIALIZE, WORKFLOW_SERIALIZE } from '@workflow/serde';
import type { Event, World } from '@workflow/world';
import { getSerializationClass } from '../class-serialization.js';
import { WorkflowSuspension } from '../global.js';
import {
  isRunPayloadKeys,
  type PayloadKey,
} from '../serialization/encryption.js';
import {
  arrayBufferByteLength,
  dateGetTime,
  headersToEntries,
  isInstanceOfPrototype,
  isUseStepClosureFn,
  regExpFlags,
  regExpSource,
  urlHref,
  urlSearchParamsToString,
  viewInfo,
} from '../serialization/hardened.js';
import { decorateTrackedPromise, type TrackedPromiseMeta } from '../step.js';
import {
  ABORT_CORRELATION_ID,
  ABORT_HOOK_TOKEN,
  ABORT_STREAM_NAME,
  NODE_CONTINUATION_ASYNC_GEN,
  NODE_CONTINUATION_BOUND,
  NODE_CONTINUATION_CLASSES,
  NODE_CONTINUATION_CLOSURES,
  NODE_CONTINUATION_PROGRAMS,
  WORKFLOW_TRACKED_HOOK,
  WORKFLOW_TRACKED_HOOK_ITER,
  WORKFLOW_TRACKED_PROMISE,
  WORKFLOW_USE_STEP,
  WORKFLOW_ZOD_FROM_JSON_SCHEMA,
} from '../symbols.js';
import { WorkflowAbortSignal } from '../workflow/abort-controller.js';

function isWorkflowAbortSignal(value: unknown): value is WorkflowAbortSignal {
  if (typeof value !== 'object' || value === null) return false;
  if (value instanceof WorkflowAbortSignal) return true;
  return (
    ABORT_STREAM_NAME in value &&
    ABORT_HOOK_TOKEN in value &&
    typeof (value as { _getListeners?: unknown })._getListeners === 'function'
  );
}

import type { BufferedHookPayload, TrackedHookMeta } from '../workflow/hook.js';
import {
  MAX_SNAPSHOT_PLAINTEXT_BYTES,
  openSnapshot,
  sealSnapshot,
} from './quickjs-snapshot-codec.js';
import type { RunStartHook } from './start-hook-binding.js';

export const NODE_CONTINUATION = Symbol.for(
  'workflow.experimental.nodeContinuation'
);
export const NODE_CONTINUATION_CLOSURE = Symbol.for(
  'workflow.experimental.nodeContinuationClosure'
);
export interface ResumableAsyncGenState {
  id: string;
  pc: number;
  locals: Record<string, unknown>;
  done: boolean;
}

export interface ContinuationReattachCallbacks {
  reattachAbort?: (info: {
    correlationId: string;
    streamName: string;
    hookToken: string;
    aborted: boolean;
    reason?: unknown;
    listeners: Array<() => void>;
    onabort: ((this: WorkflowAbortSignal) => void) | null;
  }) => { controller: object; signal: WorkflowAbortSignal };
  reattachPromise?: (info: {
    correlationId: string;
    opKind: 'step' | 'wait' | 'hook-next' | 'hook-iter-next' | 'hook-conflict';
    stepName?: string;
    resumeAtMs?: number;
  }) => Promise<unknown>;
  reattachHook?: (correlationId: string) => object;
  createAsyncGen?: (state: ResumableAsyncGenState) => object;
}
const codec = 'node-continuation-v7';
export const MAX_CONTINUATION_DRAWS = 1_000_000;
export class NodeContinuationRejected extends Error {}
export class NodeContinuationNeedsReplay extends NodeContinuationRejected {}

export interface ContinuationFrame {
  pc: number;
  locals: Record<string, unknown>;
  step: string;
  args: unknown[];
  activation?: Activation;
  parallel?: 'all' | 'race' | 'allSettled' | 'any';
}

export interface ParallelPlan {
  kind: 'parallel-plan';
  pc: number;
  locals: Record<string, unknown>;
  step: string;
  parallel: NonNullable<ContinuationFrame['parallel']>;
  plan(
    dispatch: (step: string, args: unknown[]) => Promise<unknown>
  ): Promise<unknown>[];
  activation?: Activation;
}

type ContinueOutcome = {
  kind: 'continue';
  pc: number;
  locals: Record<string, unknown>;
  reply?: Reply;
};

type RegionOutcome = ContinueOutcome | { kind: 'completed'; value: unknown };

interface NativeRegion {
  kind: 'native-region';
  pc: number;
  locals: Record<string, unknown>;
  execute(): Promise<RegionOutcome>;
}

export type FrameOutcome =
  | ParallelPlan
  | { kind: 'replay' }
  | NativeRegion
  | {
      kind: 'open-hook';
      options: unknown;
      pc: number;
      locals: Record<string, unknown>;
    }
  | { kind: 'completed'; value: unknown }
  | {
      kind: 'call';
      helper: string;
      args: unknown[];
      pc: number;
      locals: Record<string, unknown>;
    }
  | {
      kind: 'dynamic-call';
      callee: unknown;
      receiver: unknown;
      args: unknown[];
      callPc: number;
      callLocals: Record<string, unknown>;
      pc: number;
      locals: Record<string, unknown>;
    }
  | {
      kind: 'yield';
      value: unknown;
      pc: number;
      locals: Record<string, unknown>;
    }
  | ContinueOutcome
  | ({ kind: 'suspended' } & ContinuationFrame);

type Caller = {
  helper: string;
  pc: number;
  locals: Record<string, unknown>;
  genTarget?: ResumableAsyncGenState;
};
type Activation = { helper: string; callers: Caller[] };

export interface ContinuationFunction {
  id?: string;
  stepIds?: Record<string, string>;
  start(...args: unknown[]): Record<string, unknown>;
  states: Array<{
    run(locals: Record<string, unknown>, reply: unknown): FrameOutcome;
    region?: true;
    handler?: number;
    handlerLocals?: string[];
  }>;
}

export interface ContinuationProgram extends ContinuationFunction {
  stepIds: Record<string, string>;
  helpers?: Record<string, ContinuationFunction>;
  closures?: Record<string, (env: unknown[]) => unknown>;
  // biome-ignore lint/complexity/noBannedTypes: class constructors
  classes?: Record<string, Function>;
}

function getProgramRegistry(
  realm?: typeof globalThis
): Map<string, ContinuationFunction> | undefined {
  if (!realm) return undefined;
  return (realm as unknown as Record<symbol, unknown>)[
    NODE_CONTINUATION_PROGRAMS
  ] as Map<string, ContinuationFunction> | undefined;
}

function getGlobalClosures(
  realm?: typeof globalThis
): Map<string, (env: unknown[]) => unknown> | undefined {
  if (!realm) return undefined;
  return (realm as unknown as Record<symbol, unknown>)[
    NODE_CONTINUATION_CLOSURES
  ] as Map<string, (env: unknown[]) => unknown> | undefined;
}

function getGlobalClasses(
  realm?: typeof globalThis
  // biome-ignore lint/complexity/noBannedTypes: class constructors
): Map<string, Function> | undefined {
  if (!realm) return undefined;
  return (realm as unknown as Record<symbol, unknown>)[
    NODE_CONTINUATION_CLASSES
    // biome-ignore lint/complexity/noBannedTypes: class constructors
  ] as Map<string, Function> | undefined;
}

export function createResumableAsyncGenerator(
  state: ResumableAsyncGenState,
  realm: typeof globalThis
): object {
  const gen = new realm.Object() as Record<string | symbol, unknown>;
  Object.defineProperty(gen, NODE_CONTINUATION_ASYNC_GEN, {
    value: state,
    enumerable: false,
    writable: false,
    configurable: false,
  });
  gen.next = async function next(arg?: unknown) {
    if (state.done) return { value: undefined, done: true };
    const prog = getProgramRegistry(realm)?.get(state.id);
    if (!prog) throw new Error(`Missing async generator program: ${state.id}`);
    const out = advance(prog, state.pc, state.locals, { ok: true, value: arg });
    if (out.kind === 'yield') {
      state.pc = out.pc;
      state.locals = out.locals;
      return { value: out.value, done: false };
    }
    if (out.kind === 'completed') {
      state.done = true;
      return { value: out.value, done: true };
    }
    if (out.kind === 'failed') {
      state.done = true;
      throw out.error;
    }
    throw new NodeContinuationNeedsReplay(
      'Async generator suspended outside resumable driver'
    );
  };
  gen.return = async function genReturn(value?: unknown) {
    state.done = true;
    return { value, done: true };
  };
  gen.throw = async function genThrow(error?: unknown) {
    state.done = true;
    throw error;
  };
  gen[Symbol.asyncIterator] = function () {
    return this;
  };
  return gen;
}

type Reply = { ok?: boolean; value?: unknown; error?: unknown };

function advance(
  program: ContinuationFunction,
  pc: number,
  locals: Record<string, unknown>,
  reply?: Reply
) {
  while (true) {
    const state = program.states[pc];
    let result: FrameOutcome;
    try {
      result = state.run(locals, reply);
    } catch (error) {
      if (isControlSignal(error)) throw error;
      if (state.handler === undefined)
        return { kind: 'failed' as const, error };
      pc = state.handler;
      locals = Object.fromEntries(
        (state.handlerLocals ?? []).map((key) => [key, locals[key]])
      );
      reply = { error };
      continue;
    }
    if (result.kind !== 'continue') return result;
    ({ pc, locals } = result);
    reply = result.reply;
  }
}

function isControlSignal(error: unknown) {
  return (
    error instanceof NodeContinuationRejected ||
    ReplayDivergenceError.is(error) ||
    WorkflowSuspension.is(error)
  );
}

type StepRequest = { step: string; args: unknown[] };
export const SLEEP_EFFECT = '@workflow/sleep';
export const HOOK_EFFECT = '@workflow/hook';
export const HOOK_NEXT_EFFECT = '@workflow/hook-next';
export const HOOK_OPEN_EFFECT = '@workflow/hook-open';
export const HOOK_CONFLICT_EFFECT = '@workflow/hook-conflict';
export const WEBHOOK_EFFECT = '@workflow/webhook';
export const RATE_LIMIT_EFFECT = '@workflow/rate-limit';
export const SET_ATTRIBUTES_EFFECT = '@workflow/set-attributes';
export const NATIVE_REGION = '@workflow/native-region';

const builtinEffectTypes = new Map<string, string>([
  [SLEEP_EFFECT, 'wait'],
  [HOOK_EFFECT, 'hook'],
  [HOOK_NEXT_EFFECT, 'hook'],
  [HOOK_OPEN_EFFECT, 'hook'],
  [HOOK_CONFLICT_EFFECT, 'hook'],
  [WEBHOOK_EFFECT, 'hook'],
  [RATE_LIMIT_EFFECT, 'rate'],
  [SET_ATTRIBUTES_EFFECT, 'attribute'],
]);

function registeredEffect(
  program: ContinuationProgram,
  step: string,
  active?: ContinuationFunction
) {
  return (
    builtinEffectTypes.has(step) ||
    Boolean(active?.stepIds && Object.hasOwn(active.stepIds, step)) ||
    Object.hasOwn(program.stepIds, step)
  );
}

function effectId(
  program: ContinuationProgram,
  step: string,
  active?: ContinuationFunction
) {
  if (builtinEffectTypes.has(step)) return step;
  if (active?.stepIds && Object.hasOwn(active.stepIds, step)) {
    return active.stepIds[step];
  }
  return program.stepIds[step];
}

export function canCapturePending(
  frame: ContinuationFrame,
  items: { type: string; correlationId: string }[],
  liveHooks: ReadonlySet<string> = new Set(),
  liveOps: ReadonlySet<string> = new Set()
) {
  if (frame.step === NATIVE_REGION || frame.step === HOOK_OPEN_EFFECT)
    return items.length > 0;
  const expected = frame.parallel
    ? (frame.args as StepRequest[]).map((item) => item.step)
    : [frame.step];
  const types = expected.map((step) => builtinEffectTypes.get(step) ?? 'step');
  if (items.length === 0) return false;
  return items.every((item) => {
    if (item.type === 'hook' && liveHooks.has(item.correlationId)) return true;
    if (liveOps.has(item.correlationId)) return true;
    const index = types.indexOf(item.type);
    if (index < 0) return false;
    types.splice(index, 1);
    return true;
  });
}

function getFunction(
  program: ContinuationProgram,
  helper = '',
  realm?: typeof globalThis
): ContinuationFunction | undefined {
  if (!helper) return program;
  if (program.helpers && Object.hasOwn(program.helpers, helper)) {
    return program.helpers[helper];
  }
  return getProgramRegistry(realm)?.get(helper);
}

function validLocation(
  program: ContinuationProgram,
  helper: string | undefined,
  pc: number,
  locals: unknown,
  realm?: typeof globalThis
) {
  return (
    !!getFunction(program, helper, realm)?.states[pc] &&
    Number.isSafeInteger(pc) &&
    !!locals &&
    typeof locals === 'object'
  );
}

export function validFrame(
  program: ContinuationProgram,
  frame: ContinuationFrame,
  realm?: typeof globalThis
) {
  if (
    !frame ||
    !validLocation(
      program,
      frame.activation?.helper,
      frame.pc,
      frame.locals,
      realm
    ) ||
    !Array.isArray(frame.args)
  )
    return false;
  if (
    frame.activation &&
    (!Array.isArray(frame.activation.callers) ||
      !frame.activation.callers.length ||
      !frame.activation.callers.every((caller) =>
        validLocation(program, caller.helper, caller.pc, caller.locals, realm)
      ))
  )
    return false;
  const active = getFunction(program, frame.activation?.helper, realm);
  if (frame.step === NATIVE_REGION) {
    const region = active?.states[frame.pc];
    return (
      region?.region === true && !frame.parallel && frame.args.length === 0
    );
  }
  if (!frame.parallel) return registeredEffect(program, frame.step, active);
  if (!['all', 'race', 'allSettled', 'any'].includes(frame.parallel))
    return false;
  return frame.args.every((request) => {
    const item = request as StepRequest | null;
    return (
      !!item &&
      registeredEffect(program, item.step, active) &&
      Array.isArray(item.args)
    );
  });
}

export function dispatchContinuationEffects(
  program: ContinuationProgram,
  frame: ContinuationFrame,
  invoke: (stepId: string, args: unknown[]) => Promise<unknown>,
  promises: PromiseConstructor,
  realm?: typeof globalThis
): Promise<unknown> {
  const active = getFunction(program, frame.activation?.helper, realm);
  if (!frame.parallel)
    return invoke(effectId(program, frame.step, active), frame.args);
  const pending = (frame.args as StepRequest[]).map((request) =>
    invoke(effectId(program, request.step, active), request.args)
  );
  return waitForParallel(frame.parallel, pending, promises);
}

export function waitForParallel(
  mode: NonNullable<ContinuationFrame['parallel']>,
  pending: Promise<unknown>[],
  promises: PromiseConstructor
) {
  switch (mode) {
    case 'all':
      return promises.all(pending);
    case 'race':
      return promises.race(pending);
    case 'any':
      return promises.any(pending);
    case 'allSettled':
      return promises.allSettled(pending);
  }
}

export function dispatchPlannedEffects(
  program: ContinuationProgram,
  plan: ParallelPlan,
  invoke: (stepId: string, args: unknown[]) => Promise<unknown>,
  realm: typeof globalThis
) {
  const started: Promise<unknown>[] = [];
  const requests: StepRequest[] = new realm.Array();
  const active = getFunction(program, plan.activation?.helper, realm);
  const awaiting = plan.plan((step, args) => {
    const result = invoke(effectId(program, step, active), args);
    started.push(result);
    // Step arguments have value semantics at call time. Later mapper
    // iterations can mutate the original objects before the group returns.
    try {
      const copied = copyContinuationArgs(args, realm, program);
      if (copied)
        requests.push(
          Object.assign(new realm.Object(), {
            step,
            args: copied,
          }) as StepRequest
        );
    } catch {
      // The group can still run. There is no safe checkpoint for it.
    }
    return result;
  });
  const exact =
    requests.length === started.length &&
    awaiting.length === started.length &&
    started.every((promise, i) => awaiting[i] === promise);
  const frame = exact
    ? {
        step: plan.step,
        pc: plan.pc,
        locals: plan.locals,
        parallel: plan.parallel,
        args: requests,
        ...(plan.activation ? { activation: plan.activation } : {}),
      }
    : undefined;
  return {
    frame,
    wait: waitForParallel(plan.parallel, awaiting, realm.Promise),
  };
}

function activeFunction(
  program: ContinuationProgram,
  helper: string,
  realm?: typeof globalThis
) {
  const active = getFunction(program, helper, realm);
  if (!active) throw new Error('Invalid continuation helper');
  return active;
}

function advanceCallStack(
  program: ContinuationProgram,
  activation: Activation,
  state: ReturnType<typeof advance>,
  openHook: (options: unknown, frame: ContinuationFrame) => string,
  realm?: typeof globalThis
) {
  while (true) {
    if (state.kind === 'replay') {
      throw new NodeContinuationNeedsReplay('Branch requires stock replay');
    }
    if (
      state.kind === 'suspended' ||
      state.kind === 'parallel-plan' ||
      state.kind === 'native-region'
    )
      return state;
    if (state.kind === 'dynamic-call') {
      const callee = state.callee as
        | (Function & { [NODE_CONTINUATION]?: ContinuationFunction })
        | undefined;
      const receiver = state.receiver as
        | (Record<string | symbol, unknown> & {
            [NODE_CONTINUATION_ASYNC_GEN]?: ResumableAsyncGenState;
          })
        | null
        | undefined;
      // 1. Cross-module compiled async function / method
      const targetProg =
        typeof callee === 'function' ? callee[NODE_CONTINUATION] : undefined;
      if (
        targetProg &&
        targetProg.id &&
        getProgramRegistry(realm)?.has(targetProg.id)
      ) {
        activation.callers.push({
          helper: activation.helper,
          pc: state.pc,
          locals: state.locals,
        });
        activation.helper = targetProg.id;
        state = advance(
          targetProg,
          0,
          targetProg.start.apply(receiver, state.args)
        );
        continue;
      }
      // 2. Compiled async generator `.next(val)`
      const genState =
        receiver && typeof receiver === 'object'
          ? receiver[NODE_CONTINUATION_ASYNC_GEN]
          : undefined;
      if (
        genState &&
        typeof callee === 'function' &&
        callee === receiver?.next
      ) {
        if (genState.done) {
          state = advance(
            activeFunction(program, activation.helper, realm),
            state.pc,
            state.locals,
            { ok: true, value: { value: undefined, done: true } }
          );
          continue;
        }
        const genProg = getProgramRegistry(realm)?.get(genState.id);
        if (genProg) {
          activation.callers.push({
            helper: activation.helper,
            pc: state.pc,
            locals: state.locals,
            genTarget: genState,
          });
          activation.helper = genState.id;
          state = advance(genProg, genState.pc, genState.locals, {
            ok: true,
            value: state.args[0],
          });
          continue;
        }
      }
      // 3. Ordinary async call: run inside a native region boundary.
      const resumePc = state.pc;
      const resumeLocals = state.locals;
      const fn = state.callee as Function;
      const recv = state.receiver;
      const callArgs = state.args;
      return {
        kind: 'native-region' as const,
        pc: state.callPc,
        locals: state.callLocals,
        execute: async (): Promise<RegionOutcome> => {
          try {
            const value = await fn.apply(recv, callArgs);
            return {
              kind: 'continue',
              pc: resumePc,
              locals: resumeLocals,
              reply: { ok: true, value },
            };
          } catch (error) {
            if (isControlSignal(error)) throw error;
            return {
              kind: 'continue',
              pc: resumePc,
              locals: resumeLocals,
              reply: { ok: false, error },
            };
          }
        },
      };
    }
    if (state.kind === 'yield') {
      const parent = activation.callers.pop();
      if (!parent || !parent.genTarget) {
        throw new Error('Unexpected yield outside resumable async generator');
      }
      parent.genTarget.pc = state.pc;
      parent.genTarget.locals = state.locals;
      activation.helper = parent.helper;
      state = advance(
        activeFunction(program, activation.helper, realm),
        parent.pc,
        parent.locals,
        { ok: true, value: { value: state.value, done: false } }
      );
      continue;
    }
    if (state.kind === 'open-hook') {
      let reply: Reply;
      try {
        reply = {
          ok: true,
          value: openHook(state.options, {
            step: HOOK_OPEN_EFFECT,
            pc: state.pc,
            locals: state.locals,
            args: [state.options],
            ...(activation.callers.length
              ? {
                  activation: {
                    helper: activation.helper,
                    callers: [...activation.callers],
                  },
                }
              : {}),
          }),
        };
      } catch (error) {
        if (isControlSignal(error)) throw error;
        reply = { ok: false, error };
      }
      state = advance(
        activeFunction(program, activation.helper, realm),
        state.pc,
        state.locals,
        reply
      );
      continue;
    }
    if (state.kind === 'call') {
      activation.callers.push({
        helper: activation.helper,
        pc: state.pc,
        locals: state.locals,
      });
      activation.helper = state.helper;
      const target = activeFunction(program, activation.helper, realm);
      state = advance(target, 0, target.start(...state.args));
      continue;
    }
    const parent = activation.callers.pop();
    if (!parent) return state;
    activation.helper = parent.helper;
    if (parent.genTarget) {
      parent.genTarget.done = true;
      if (
        state.kind === 'completed' &&
        state.value !== null &&
        (typeof state.value === 'object' ||
          typeof state.value === 'function') &&
        typeof (state.value as PromiseLike<unknown>).then === 'function'
      ) {
        return {
          kind: 'await-return' as const,
          value: state.value as PromiseLike<unknown>,
          pc: parent.pc,
          locals: parent.locals,
          wrapDone: true,
        };
      }
      const reply =
        state.kind === 'failed'
          ? { ok: false, error: state.error }
          : { ok: true, value: { value: state.value, done: true } };
      state = advance(
        activeFunction(program, activation.helper, realm),
        parent.pc,
        parent.locals,
        reply
      );
      continue;
    }
    if (
      state.kind === 'completed' &&
      state.value !== null &&
      (typeof state.value === 'object' || typeof state.value === 'function') &&
      typeof (state.value as PromiseLike<unknown>).then === 'function'
    ) {
      return {
        kind: 'await-return' as const,
        value: state.value as PromiseLike<unknown>,
        pc: parent.pc,
        locals: parent.locals,
        wrapDone: false,
      };
    }
    const reply =
      state.kind === 'failed'
        ? { ok: false, error: state.error }
        : { ok: true, value: state.value };
    state = advance(
      activeFunction(program, activation.helper, realm),
      parent.pc,
      parent.locals,
      reply
    );
  }
}

export async function runContinuationProgram(
  program: ContinuationProgram,
  args: unknown[],
  saved: ContinuationFrame | undefined,
  dispatch: (frame: ContinuationFrame) => Promise<unknown>,
  openHook: (options: unknown, frame: ContinuationFrame) => string,
  dispatchPlan: (plan: ParallelPlan) => Promise<unknown>,
  dispatchRegion: (
    frame: ContinuationFrame,
    execute: NativeRegion['execute']
  ) => Promise<RegionOutcome> = (_frame, execute) => execute(),
  realm?: typeof globalThis
) {
  const activation = {
    helper: saved?.activation?.helper ?? '',
    callers: [...(saved?.activation?.callers ?? [])],
  };
  let state = saved
    ? saved.step === NATIVE_REGION
      ? advance(
          activeFunction(program, activation.helper, realm),
          saved.pc,
          saved.locals
        )
      : { ...saved, kind: 'suspended' as const }
    : advance(program, 0, program.start(...args));
  while (true) {
    const next = advanceCallStack(program, activation, state, openHook, realm);
    if (next.kind === 'failed') throw next.error;
    if (next.kind === 'completed') return next.value;
    const active = activeFunction(program, activation.helper, realm);
    let reply: Reply;
    const callerState = activation.callers.length
      ? { helper: activation.helper, callers: [...activation.callers] }
      : undefined;
    if (next.kind === 'await-return') {
      try {
        const awaited = await next.value;
        reply = {
          ok: true,
          value: next.wrapDone ? { value: awaited, done: true } : awaited,
        };
      } catch (error) {
        if (isControlSignal(error)) throw error;
        reply = { ok: false, error };
      }
      state = advance(active, next.pc, next.locals, reply);
      continue;
    }
    if (next.kind === 'native-region') {
      const result = await dispatchRegion(
        {
          step: NATIVE_REGION,
          pc: next.pc,
          locals: next.locals,
          args: [],
          ...(callerState ? { activation: callerState } : {}),
        },
        next.execute
      );
      state =
        result.kind === 'continue'
          ? advance(active, result.pc, result.locals, result.reply)
          : result;
      continue;
    }
    try {
      if (next.kind === 'parallel-plan') {
        reply = {
          ok: true,
          value: await dispatchPlan({
            kind: next.kind,
            step: next.step,
            pc: next.pc,
            parallel: next.parallel,
            plan: next.plan,
            get locals() {
              return next.locals;
            },
            ...(callerState ? { activation: callerState } : {}),
          }),
        };
      } else {
        const pending = callerState
          ? { ...next, activation: callerState }
          : next;
        if (!validFrame(program, pending, realm))
          throw new Error('Invalid continuation state');
        reply = { ok: true, value: await dispatch(pending) };
      }
    } catch (error) {
      if (isControlSignal(error)) throw error;
      reply = { ok: false, error };
    }
    state = advance(active, next.pc, next.locals, reply);
  }
}

export interface AttachedHookCheckpoint {
  correlationId: string;
  token: string;
  deliveries: number;
  observed: number;
  creation: Extract<Event, { eventType: 'hook_created' }>['eventData'];
  resumeIds: string[];
  buffered: BufferedHookPayload[];
  disposed?: true;
  conflicted?: true;
  conflictingRunId?: string;
}

export interface NodeContinuation {
  bundleHash: string;
  prefixLength: number;
  prefixHash: string;
  clock: number;
  minted: number;
  firstMintDraw: number;
  randomDraws: number;
  frame: Uint8Array;
  liveHooks?: IteratorCheckpoint[];
  /** World cursor right after event `prefixLength - 1`, for O(1) delta loads. */
  eventsCursor?: string;
  /** Reattachment state for `liveHooks` so delta restores skip prefix scans. */
  attachedHooks?: AttachedHookCheckpoint[];
  /** Open step/wait correlation IDs held as live tracked Promises in the frame. */
  liveOps?: string[];
}

export interface IteratorCheckpoint {
  correlationId: string;
  token: string;
  deliveries: number;
  isAbort?: true;
  isRaw?: true;
  disposed?: true;
  conflicted?: true;
}

const structural = new Set(['run_created', 'run_started']);
const durableEvents = new Set([
  'step_created',
  'step_started',
  'step_retrying',
  'step_completed',
  'step_failed',
  'wait_created',
  'wait_completed',
  'rate_created',
  'rate_acquired',
  'rate_failed',
  'attr_set',
]);
const hookEvents = new Set([
  'hook_created',
  'hook_received',
  'hook_disposed',
  'hook_conflict',
]);

const structuralEvent = (event: Event) =>
  structural.has(event.eventType) ||
  (event.eventType === 'attr_set' && event.eventData.writer.type === 'step');

// These operations can commit a terminal event in place of a creation.
const singleEventOperation = (event: Event) =>
  event.eventType === 'rate_acquired' ||
  event.eventType === 'rate_failed' ||
  event.eventType === 'attr_set';

const terminalOperation = (event: Event) =>
  singleEventOperation(event) ||
  event.eventType === 'step_completed' ||
  event.eventType === 'step_failed' ||
  event.eventType === 'wait_completed';

function hookPrefix(
  events: Event[],
  hooks: IteratorCheckpoint[],
  startHook?: RunStartHook
) {
  const expected = new Map(hooks.map((hook) => [hook.correlationId, hook]));
  if (expected.size !== hooks.length) return;
  const current: AttachedHookMap = new Map();
  // Admission provides the start hook's creation. Binding it still
  // consumes one deterministic operation ID, just like a normal hook.
  const savedStart = startHook && expected.get(startHook.hookId);
  if (startHook && savedStart) {
    if (
      savedStart.token !== startHook.token ||
      !Number.isSafeInteger(savedStart.deliveries) ||
      savedStart.deliveries < 0
    )
      return;
    current.set(startHook.hookId, {
      creation: {
        token: startHook.token,
        tokenRetentionUntil: startHook.tokenRetentionUntil,
      },
      observed: 0,
      delivered: savedStart.deliveries,
      resumeIds: new Set(),
      buffered: [],
    });
  }
  for (const [index, event] of events.entries()) {
    if (event.eventType === 'hook_created') {
      const saved = expected.get(event.correlationId);
      if (
        !saved ||
        !Number.isSafeInteger(saved.deliveries) ||
        saved.deliveries < 0 ||
        current.has(event.correlationId) ||
        saved.token !== event.eventData.token
      )
        return;
      current.set(event.correlationId, {
        creation: event.eventData,
        observed: 0,
        delivered: saved.deliveries,
        resumeIds: new Set(),
        buffered: [],
      });
    } else if (event.eventType === 'hook_conflict') {
      const saved = expected.get(event.correlationId);
      if (
        !saved ||
        !saved.conflicted ||
        current.has(event.correlationId) ||
        saved.token !== event.eventData.token
      )
        return;
      current.set(event.correlationId, {
        creation: { token: event.eventData.token },
        observed: 0,
        delivered: saved.deliveries,
        resumeIds: new Set(),
        buffered: [],
        conflicted: true,
        conflictingRunId: event.eventData.conflictingRunId,
      });
    } else if (event.eventType === 'hook_disposed') {
      const hook = current.get(event.correlationId);
      if (!hook || hook.disposed) return;
      hook.disposed = true;
    } else if (event.eventType === 'hook_received') {
      const hook = current.get(event.correlationId);
      if (!hook) return;
      if (typeof event.resumeId === 'string') {
        if (hook.resumeIds.has(event.resumeId)) continue;
        hook.resumeIds.add(event.resumeId);
      }
      if (++hook.observed > hook.delivered) {
        // The event consumer starts the suffix at zero. Retain the prefix
        // order for delivery barriers in that same coordinate space.
        hook.buffered.push({ event, eventIndex: index - events.length });
      }
    } else if (hookEvents.has(event.eventType)) {
      return;
    }
  }
  if (current.size !== expected.size) return;
  for (const [id, hook] of current.entries()) {
    const saved = expected.get(id)!;
    if (hook.observed < hook.delivered) return;
    if (Boolean(hook.disposed) !== Boolean(saved.disposed)) return;
    if (Boolean(hook.conflicted) !== Boolean(saved.conflicted)) return;
  }
  return current;
}

export function continuationPrefix(
  events: Event[],
  length: number,
  hooks: IteratorCheckpoint[] = [],
  startHook?: RunStartHook,
  liveOps: string[] = []
) {
  if (
    !Number.isSafeInteger(length) ||
    length < 0 ||
    length > events.length ||
    !Array.isArray(hooks) ||
    !Array.isArray(liveOps)
  )
    return;
  const seen = events.slice(0, length);
  const attached = hookPrefix(seen, hooks, startHook);
  if (!attached) return;
  const expectedOpen = new Set(liveOps);
  if (expectedOpen.size !== liveOps.length) return;
  const closed = new Set<string>();
  const open = new Set<string>();
  const hash = createHash('sha256');
  for (const event of seen) {
    hash.update(event.eventId).update('\n');
    if (structuralEvent(event) || hookEvents.has(event.eventType)) continue;
    const id = event.correlationId;
    if (!durableEvents.has(event.eventType) || !id || closed.has(id)) return;
    if (!terminalOperation(event)) {
      open.add(id);
      continue;
    }
    if (!open.delete(id) && !singleEventOperation(event)) return;
    closed.add(id);
  }
  if (open.size !== expectedOpen.size) return;
  for (const id of open) {
    if (!expectedOpen.has(id)) return;
  }
  if (
    events
      .slice(length)
      .some(
        (event) =>
          !structuralEvent(event) &&
          (closed.has(event.correlationId ?? '') ||
            !(
              durableEvents.has(event.eventType) ||
              hookEvents.has(event.eventType)
            ))
      )
  )
    return;
  const abortCount = hooks.filter((h) => h.isAbort).length;
  return {
    hash: hash.digest('hex'),
    completedOperations: closed.size + attached.size + open.size + abortCount,
    attached,
  };
}

export type AttachedHookMap = Map<
  string,
  {
    creation: Extract<Event, { eventType: 'hook_created' }>['eventData'];
    observed: number;
    delivered: number;
    resumeIds: Set<string>;
    buffered: BufferedHookPayload[];
    disposed?: boolean;
    conflicted?: boolean;
    conflictingRunId?: string;
  }
>;

export function serializeAttachedHooks(
  attached: AttachedHookMap,
  hooks: IteratorCheckpoint[]
): AttachedHookCheckpoint[] | undefined {
  if (hooks.length === 0) return [];
  const out: AttachedHookCheckpoint[] = [];
  for (const hook of hooks) {
    const entry = attached.get(hook.correlationId);
    if (!entry) return;
    out.push({
      correlationId: hook.correlationId,
      token: hook.token,
      deliveries: hook.deliveries,
      observed: entry.observed,
      creation: entry.creation,
      resumeIds: [...entry.resumeIds],
      buffered: entry.buffered,
      ...(entry.disposed ? { disposed: true as const } : {}),
      ...(entry.conflicted ? { conflicted: true as const } : {}),
      ...(entry.conflictingRunId !== undefined
        ? { conflictingRunId: entry.conflictingRunId }
        : {}),
    });
  }
  return out;
}

export function hydrateAttachedHooks(
  saved: AttachedHookCheckpoint[] | undefined,
  hooks: IteratorCheckpoint[] = []
): AttachedHookMap | undefined {
  if (!Array.isArray(hooks)) return;
  if (hooks.length === 0) {
    if (saved && saved.length > 0) return;
    return new Map();
  }
  if (!Array.isArray(saved) || saved.length !== hooks.length) return;
  const byId = new Map(saved.map((entry) => [entry.correlationId, entry]));
  if (byId.size !== hooks.length) return;
  const current: AttachedHookMap = new Map();
  for (const hook of hooks) {
    const entry = byId.get(hook.correlationId);
    if (
      !entry ||
      entry.token !== hook.token ||
      !Number.isSafeInteger(hook.deliveries) ||
      hook.deliveries < 0 ||
      !Number.isSafeInteger(entry.observed) ||
      entry.observed < hook.deliveries ||
      !Array.isArray(entry.resumeIds) ||
      !Array.isArray(entry.buffered)
    )
      return;
    current.set(hook.correlationId, {
      creation: entry.creation,
      observed: entry.observed,
      delivered: hook.deliveries,
      resumeIds: new Set(entry.resumeIds),
      buffered: entry.buffered.map((item) => ({ ...item })),
      ...(entry.disposed ? { disposed: true } : {}),
      ...(entry.conflicted ? { conflicted: true } : {}),
      ...(entry.conflictingRunId !== undefined
        ? { conflictingRunId: entry.conflictingRunId }
        : {}),
    });
  }
  return current;
}

/**
 * Validates that a delta suffix (events after a cursor-restored continuation)
 * contains only event kinds a continuation can safely consume.
 */
export function validateDeltaSuffix(deltaEvents: Event[]): boolean {
  return !deltaEvents.some(
    (event) =>
      !structuralEvent(event) &&
      !(durableEvents.has(event.eventType) || hookEvents.has(event.eventType))
  );
}

/**
 * Advances a cursor-restored continuation prefix across `consumeCount` newly
 * consumed delta events without needing the historical prefix.
 */
export function continuationSuffix(
  deltaEvents: Event[],
  consumeCount: number,
  basePrefixHash: string,
  baseAttached: AttachedHookMap,
  hooks: IteratorCheckpoint[] = [],
  baseOpenOps: string[] = [],
  liveOps: string[] = []
) {
  if (
    !Number.isSafeInteger(consumeCount) ||
    consumeCount < 0 ||
    consumeCount > deltaEvents.length ||
    !Array.isArray(hooks) ||
    !Array.isArray(baseOpenOps) ||
    !Array.isArray(liveOps)
  )
    return;
  const seen = deltaEvents.slice(0, consumeCount);
  const expected = new Map(hooks.map((hook) => [hook.correlationId, hook]));
  if (expected.size !== hooks.length) return;

  const current: AttachedHookMap = new Map();
  for (const [id, prev] of baseAttached.entries()) {
    const saved = expected.get(id);
    if (!saved) return;
    if (
      !Number.isSafeInteger(saved.deliveries) ||
      saved.deliveries < prev.delivered
    )
      return;
    // Drop previously buffered items that have now been delivered.
    const newlyDeliveredFromBuffer = Math.min(
      prev.buffered.length,
      saved.deliveries - prev.delivered
    );
    const remainingBuffered = prev.buffered
      .slice(newlyDeliveredFromBuffer)
      .map((item) => ({
        event: item.event,
        eventIndex: item.eventIndex - consumeCount,
      }));
    current.set(id, {
      creation: prev.creation,
      observed: prev.observed,
      delivered: saved.deliveries,
      resumeIds: new Set(prev.resumeIds),
      buffered: remainingBuffered,
      ...(prev.disposed ? { disposed: true } : {}),
      ...(prev.conflicted ? { conflicted: true } : {}),
      ...(prev.conflictingRunId !== undefined
        ? { conflictingRunId: prev.conflictingRunId }
        : {}),
    });
  }

  let newlyAttachedHooks = 0;
  let newlyAttachedAborts = 0;
  for (const [index, event] of seen.entries()) {
    if (event.eventType === 'hook_created') {
      const saved = expected.get(event.correlationId);
      if (
        !saved ||
        !Number.isSafeInteger(saved.deliveries) ||
        saved.deliveries < 0 ||
        current.has(event.correlationId) ||
        saved.token !== event.eventData.token
      )
        return;
      current.set(event.correlationId, {
        creation: event.eventData,
        observed: 0,
        delivered: saved.deliveries,
        resumeIds: new Set(),
        buffered: [],
      });
      newlyAttachedHooks++;
      if (saved.isAbort) newlyAttachedAborts++;
    } else if (event.eventType === 'hook_conflict') {
      const saved = expected.get(event.correlationId);
      if (
        !saved ||
        !saved.conflicted ||
        current.has(event.correlationId) ||
        saved.token !== event.eventData.token
      )
        return;
      current.set(event.correlationId, {
        creation: { token: event.eventData.token },
        observed: 0,
        delivered: saved.deliveries,
        resumeIds: new Set(),
        buffered: [],
        conflicted: true,
        conflictingRunId: event.eventData.conflictingRunId,
      });
      newlyAttachedHooks++;
    } else if (event.eventType === 'hook_disposed') {
      const hook = current.get(event.correlationId);
      if (!hook || hook.disposed) return;
      hook.disposed = true;
    } else if (event.eventType === 'hook_received') {
      const hook = current.get(event.correlationId);
      if (!hook) return;
      if (typeof event.resumeId === 'string') {
        if (hook.resumeIds.has(event.resumeId)) continue;
        hook.resumeIds.add(event.resumeId);
      }
      if (++hook.observed > hook.delivered) {
        hook.buffered.push({ event, eventIndex: index - seen.length });
      }
    } else if (hookEvents.has(event.eventType)) {
      return;
    }
  }
  if (current.size !== expected.size) return;
  for (const [id, hook] of current.entries()) {
    const saved = expected.get(id)!;
    if (hook.observed < hook.delivered) return;
    if (Boolean(hook.disposed) !== Boolean(saved.disposed)) return;
    if (Boolean(hook.conflicted) !== Boolean(saved.conflicted)) return;
  }

  const expectedOpen = new Set(liveOps);
  if (expectedOpen.size !== liveOps.length) return;
  const baseOpenSet = new Set(baseOpenOps);
  const closed = new Set<string>();
  const open = new Set<string>(baseOpenSet);
  const newlyMintedOps = new Set<string>();
  const hash = createHash('sha256').update(basePrefixHash).update('\n');
  for (const event of seen) {
    hash.update(event.eventId).update('\n');
    if (structuralEvent(event) || hookEvents.has(event.eventType)) continue;
    const id = event.correlationId;
    if (!durableEvents.has(event.eventType) || !id || closed.has(id)) return;
    if (!baseOpenSet.has(id)) newlyMintedOps.add(id);
    if (!terminalOperation(event)) {
      open.add(id);
      continue;
    }
    if (!open.delete(id) && !singleEventOperation(event)) return;
    closed.add(id);
  }
  if (open.size !== expectedOpen.size) return;
  for (const id of open) {
    if (!expectedOpen.has(id)) return;
  }
  if (
    deltaEvents
      .slice(consumeCount)
      .some(
        (event) =>
          !structuralEvent(event) &&
          (closed.has(event.correlationId ?? '') ||
            !(
              durableEvents.has(event.eventType) ||
              hookEvents.has(event.eventType)
            ))
      )
  )
    return;
  return {
    hash: consumeCount === 0 ? basePrefixHash : hash.digest('hex'),
    deltaCompletedOperations:
      newlyMintedOps.size + newlyAttachedHooks + newlyAttachedAborts,
    attached: current,
  };
}

interface SavedObjectShape {
  nullPrototype: boolean;
  extensible: boolean;
  properties: Record<string, PropertyDescriptor>;
}

type TypedArrayKind =
  | 'Uint8Array'
  | 'Int8Array'
  | 'Uint8ClampedArray'
  | 'Int16Array'
  | 'Uint16Array'
  | 'Int32Array'
  | 'Uint32Array'
  | 'Float32Array'
  | 'Float64Array'
  | 'BigInt64Array'
  | 'BigUint64Array';

type ViewKind = TypedArrayKind | 'DataView';

type CheckpointPrototype =
  | 'Array'
  | 'Object'
  | 'Date'
  | 'Map'
  | 'Set'
  | 'RegExp'
  | 'ArrayBuffer'
  | ViewKind;

interface SavedGraph {
  data: unknown;
  guestObjects: Map<CheckpointPrototype, object[]>;
  shapes: Map<object, SavedObjectShape>;
}

const NEEDS_RICH = Symbol('needs-rich-graph');

const WELL_KNOWN_SYMBOLS = new Map<symbol, string>();
const WELL_KNOWN_SYMBOLS_BY_NAME = new Map<string, symbol>();
for (const name of Object.getOwnPropertyNames(Symbol)) {
  const sym = (Symbol as unknown as Record<string, unknown>)[name];
  if (typeof sym === 'symbol') {
    WELL_KNOWN_SYMBOLS.set(sym, name);
    WELL_KNOWN_SYMBOLS_BY_NAME.set(name, sym);
  }
}

function getViewKind(value: unknown): ViewKind | undefined {
  if (types.isDataView(value)) return 'DataView';
  if (!types.isTypedArray(value)) return undefined;
  if (types.isUint8Array(value)) return 'Uint8Array';
  if (types.isInt8Array(value)) return 'Int8Array';
  if (types.isUint8ClampedArray(value)) return 'Uint8ClampedArray';
  if (types.isInt16Array(value)) return 'Int16Array';
  if (types.isUint16Array(value)) return 'Uint16Array';
  if (types.isInt32Array(value)) return 'Int32Array';
  if (types.isUint32Array(value)) return 'Uint32Array';
  if (types.isFloat32Array(value)) return 'Float32Array';
  if (types.isFloat64Array(value)) return 'Float64Array';
  if (types.isBigInt64Array(value)) return 'BigInt64Array';
  if (types.isBigUint64Array(value)) return 'BigUint64Array';
  return undefined;
}

function isTypedArrayIndexKey(key: string, length: number): boolean {
  if (!key) return false;
  const code = key.charCodeAt(0);
  if (code < 48 || code > 57) return false;
  const index = Number(key);
  return (
    Number.isInteger(index) &&
    index >= 0 &&
    index < length &&
    String(index) === key
  );
}

// V8 owns the graph and its references for plain-data fast-path checkpoints.
// The side tables record the observables V8 drops: allocation realm, unusual
// data descriptors, nonextensibility, null prototypes, and RegExp.lastIndex.
// If any reachable value needs custom encoding (closures, symbols, Errors,
// Web APIs, WORKFLOW_SERIALIZE classes, or local classes), returns NEEDS_RICH
// so encodeContinuationFrame switches to the rich graph codec.
function checkpointData(
  data: unknown,
  realm: typeof globalThis
): SavedGraph | typeof NEEDS_RICH | undefined {
  const seen = new Set<object>();
  const guestObjects = new Map<CheckpointPrototype, object[]>();
  const shapes = new Map<object, SavedObjectShape>();
  const host: Record<CheckpointPrototype, object> = {
    Array: Array.prototype,
    Object: Object.prototype,
    Date: Date.prototype,
    Map: Map.prototype,
    Set: Set.prototype,
    RegExp: RegExp.prototype,
    ArrayBuffer: ArrayBuffer.prototype,
    DataView: DataView.prototype,
    Uint8Array: Uint8Array.prototype,
    Int8Array: Int8Array.prototype,
    Uint8ClampedArray: Uint8ClampedArray.prototype,
    Int16Array: Int16Array.prototype,
    Uint16Array: Uint16Array.prototype,
    Int32Array: Int32Array.prototype,
    Uint32Array: Uint32Array.prototype,
    Float32Array: Float32Array.prototype,
    Float64Array: Float64Array.prototype,
    BigInt64Array: BigInt64Array.prototype,
    BigUint64Array: BigUint64Array.prototype,
  };
  const guest: Record<CheckpointPrototype, object> = {
    Array: realm.Array.prototype,
    Object: realm.Object.prototype,
    Date: realm.Date.prototype,
    Map: realm.Map.prototype,
    Set: realm.Set.prototype,
    RegExp: realm.RegExp.prototype,
    ArrayBuffer: realm.ArrayBuffer.prototype,
    DataView: realm.DataView.prototype,
    Uint8Array: realm.Uint8Array.prototype,
    Int8Array: realm.Int8Array.prototype,
    Uint8ClampedArray: realm.Uint8ClampedArray.prototype,
    Int16Array: realm.Int16Array.prototype,
    Uint16Array: realm.Uint16Array.prototype,
    Int32Array: realm.Int32Array.prototype,
    Uint32Array: realm.Uint32Array.prototype,
    Float32Array: realm.Float32Array.prototype,
    Float64Array: realm.Float64Array.prototype,
    BigInt64Array: realm.BigInt64Array.prototype,
    BigUint64Array: realm.BigUint64Array.prototype,
  };
  // An explicit worklist avoids recursive calls for every field and
  // keeps validation independent of the nesting depth of the graph.
  const pending: object[] = [];
  let needsRich = false;
  function enqueue(value: unknown): boolean {
    const type = typeof value;
    if (type === 'object' && value !== null) {
      pending.push(value as object);
      return true;
    }
    if (type === 'function' || type === 'symbol') {
      needsRich = true;
      return false;
    }
    return true;
  }
  if (!enqueue(data)) return needsRich ? NEEDS_RICH : undefined;
  while (pending.length > 0) {
    const value = pending.pop()!;
    if (seen.has(value)) continue;
    if (types.isProxy(value)) return undefined;
    if (types.isSharedArrayBuffer(value)) return undefined;
    const proto = Object.getPrototypeOf(value);
    seen.add(value);
    const array = Array.isArray(value);
    const viewKind = array ? undefined : getViewKind(value);
    if (
      viewKind &&
      types.isSharedArrayBuffer(viewInfo(value as ArrayBufferView).buffer)
    ) {
      return undefined;
    }
    const isBuffer = !array && !viewKind && types.isArrayBuffer(value);
    if (types.isNativeError(value)) return NEEDS_RICH;
    // Arrays have their own positive brand check. None of the other builtin
    // classes can be an array, even if its prototype has been changed.
    const expected: CheckpointPrototype = array
      ? 'Array'
      : viewKind
        ? viewKind
        : isBuffer
          ? 'ArrayBuffer'
          : types.isDate(value)
            ? 'Date'
            : types.isMap(value)
              ? 'Map'
              : types.isSet(value)
                ? 'Set'
                : types.isRegExp(value)
                  ? 'RegExp'
                  : 'Object';
    const nullPrototype = proto === null && expected === 'Object';
    if (!nullPrototype && proto !== host[expected]) {
      if (proto !== guest[expected]) return NEEDS_RICH;
      const objects = guestObjects.get(expected);
      if (objects) objects.push(value);
      else guestObjects.set(expected, [value]);
    }
    if (viewKind) {
      // TypedArray/DataView views need the rich graph codec so backing
      // ArrayBuffer identity, shared overlaps, and byte offsets survive restore.
      return NEEDS_RICH;
    }
    if (expected === 'Map') {
      for (const [key, entry] of Map.prototype.entries.call(value)) {
        if (!enqueue(key) || !enqueue(entry)) {
          return needsRich ? NEEDS_RICH : undefined;
        }
      }
    }
    if (expected === 'Set') {
      for (const entry of Set.prototype.values.call(value)) {
        if (!enqueue(entry)) return needsRich ? NEEDS_RICH : undefined;
      }
    }
    const extensible = Object.isExtensible(value);
    let needsShape = nullPrototype || !extensible;
    const builtin = !array && expected !== 'Object';
    const typedLen =
      viewKind && viewKind !== 'DataView'
        ? (value as ArrayBufferView & { length: number }).length
        : 0;
    const keys = Reflect.ownKeys(value);
    for (let index = 0; index < keys.length; index++) {
      const key = keys[index];
      if (typeof key !== 'string') return NEEDS_RICH;
      if (typedLen > 0 && isTypedArrayIndexKey(key, typedLen)) continue;
      const property = Object.getOwnPropertyDescriptor(value, key)!;
      if (!Object.hasOwn(property, 'value')) return undefined;
      const entry: unknown = property.value;
      const type = typeof entry;
      if (type === 'object' && entry !== null) pending.push(entry as object);
      else if (type === 'function' || type === 'symbol') return NEEDS_RICH;
      if (array && key === 'length') {
        needsShape ||= !property.writable;
      } else {
        needsShape ||=
          builtin ||
          !property.enumerable ||
          !property.writable ||
          !property.configurable;
      }
    }
    if (needsShape) {
      if (typedLen > 0) return NEEDS_RICH;
      shapes.set(value, {
        nullPrototype,
        extensible,
        properties: Object.getOwnPropertyDescriptors(value),
      });
    }
  }
  return { data, guestObjects, shapes };
}

// ---- Rich / Non-serializable Graph Codec ----
// Handles symbols, compiled closures (including shared mutable boxes and
// cycles), local classes without WORKFLOW_SERIALIZE, WORKFLOW_SERIALIZE
// classes, step function references, Error subclasses, DOMException, URL,
// URLSearchParams, Headers, TypedArrays, ArrayBuffer, and DataView.

type RichSymRef =
  | { $s: 'w'; k: string }
  | { $s: 'g'; k: string }
  | { $s: 'l'; id: number };

type RichVal =
  | null
  | undefined
  | boolean
  | number
  | string
  | bigint
  | { $r: number }
  | RichSymRef;

interface RichProp {
  key: string | RichSymRef;
  value: RichVal;
  writable: boolean;
  enumerable: boolean;
  configurable: boolean;
}

type RichErrorKind =
  | 'Error'
  | 'TypeError'
  | 'RangeError'
  | 'SyntaxError'
  | 'ReferenceError'
  | 'URIError'
  | 'EvalError'
  | 'AggregateError'
  | 'FatalError'
  | 'RetryableError'
  | 'HookConflictError'
  | 'HookForceClaimedError'
  | 'RateLimitMaxWaitError'
  | 'WorkflowStartError'
  | 'RuntimeDecryptionError'
  | 'StreamError'
  | 'DOMException';

type RichNode =
  | {
      kind: 'object';
      proto: 'host' | 'guest' | 'null';
      props: RichProp[];
      extensible: boolean;
    }
  | {
      kind: 'array';
      guest: boolean;
      length: number;
      lengthWritable: boolean;
      props: RichProp[];
      extensible: boolean;
    }
  | {
      kind: 'date';
      guest: boolean;
      time: number;
      props: RichProp[];
      extensible: boolean;
    }
  | {
      kind: 'regexp';
      guest: boolean;
      source: string;
      flags: string;
      lastIndex: RichVal;
      props: RichProp[];
      extensible: boolean;
    }
  | {
      kind: 'map';
      guest: boolean;
      entries: [RichVal, RichVal][];
      props: RichProp[];
      extensible: boolean;
    }
  | {
      kind: 'set';
      guest: boolean;
      values: RichVal[];
      props: RichProp[];
      extensible: boolean;
    }
  | {
      kind: 'arraybuffer';
      guest: boolean;
      bytes: Uint8Array;
      props: RichProp[];
      extensible: boolean;
    }
  | {
      kind: 'view';
      viewKind: ViewKind;
      guest: boolean;
      buffer: number;
      byteOffset: number;
      byteLength: number;
      props: RichProp[];
      extensible: boolean;
    }
  | {
      kind: 'error';
      errorKind: RichErrorKind;
      guest: boolean;
      name: string;
      message: string;
      stack?: string;
      hasCause: boolean;
      cause?: RichVal;
      errors?: RichVal;
      extra?: Record<string, RichVal>;
      props: RichProp[];
      extensible: boolean;
    }
  | {
      kind: 'url';
      guest: boolean;
      href: string;
      props: RichProp[];
      extensible: boolean;
    }
  | {
      kind: 'url-search-params';
      guest: boolean;
      query: string;
      props: RichProp[];
      extensible: boolean;
    }
  | {
      kind: 'headers';
      guest: boolean;
      entries: [string, string][];
      props: RichProp[];
      extensible: boolean;
    }
  | {
      kind: 'workflow-class';
      classId: string;
      payload: RichVal;
    }
  | {
      kind: 'local-class';
      name: string;
      props: RichProp[];
      extensible: boolean;
    }
  | {
      kind: 'step-fn';
      stepId: string;
      closureVars?: RichVal;
      hasBoundThis: boolean;
      boundThis?: RichVal;
      boundArgs?: RichVal;
    }
  | {
      kind: 'workflow-fn';
      workflowId: string;
    }
  | {
      kind: 'vm-request';
      hasRespondWith: boolean;
      props: RichProp[];
      extensible: boolean;
    }
  | {
      kind: 'vm-response';
      props: RichProp[];
      extensible: boolean;
    }
  | {
      kind: 'vm-readable-stream';
      props: RichProp[];
      extensible: boolean;
    }
  | {
      kind: 'vm-writable-stream';
      props: RichProp[];
      extensible: boolean;
    }
  | {
      kind: 'aborted-signal';
      streamName: string;
      hookToken: string;
      reason: RichVal;
    }
  | {
      kind: 'live-abort-controller';
      correlationId: string;
      streamName: string;
      hookToken: string;
      aborted: boolean;
      reason: RichVal;
      listeners: RichVal[];
      onabort: RichVal;
    }
  | {
      kind: 'live-abort-signal';
      correlationId: string;
      streamName: string;
      hookToken: string;
      aborted: boolean;
      reason: RichVal;
      listeners: RichVal[];
      onabort: RichVal;
    }
  | {
      kind: 'tracked-promise';
      correlationId: string;
      opKind:
        | 'step'
        | 'wait'
        | 'hook-next'
        | 'hook-iter-next'
        | 'hook-conflict';
      stepName?: string;
      resumeAtMs?: number;
      settled: boolean;
      ok: boolean;
      value: RichVal;
    }
  | {
      kind: 'settled-promise';
      ok: boolean;
      value: RichVal;
    }
  | {
      kind: 'derived-promise';
      parentRef: number;
      onFulfilled: RichVal;
      onRejected: RichVal;
    }
  | {
      kind: 'derived-finally-promise';
      parentRef: number;
      onFinally: RichVal;
    }
  | {
      kind: 'live-hook';
      correlationId: string;
    }
  | {
      kind: 'live-hook-iter';
      hookRef: number;
    }
  | {
      kind: 'zod-v4-schema';
      jsonSchema: RichVal;
    }
  | {
      kind: 'async-gen';
      stateRef: number;
    }
  | {
      kind: 'bound-fn';
      targetRef: number;
      thisArg: RichVal;
      args: RichVal[];
    }
  | {
      kind: 'closure';
      id: string;
      env: number;
      props: RichProp[];
      extensible: boolean;
    };

interface SavedRichGraph {
  __rich: true;
  root: RichVal;
  nodes: RichNode[];
  localSymbols: (string | undefined)[];
}

const BUILTIN_ERROR_KINDS = new Set<string>([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'ReferenceError',
  'URIError',
  'EvalError',
  'AggregateError',
]);

const SDK_ERROR_CTORS: Record<string, { sym: symbol; fallback: Function }> = {
  FatalError: {
    sym: Symbol.for('@workflow/errors//FatalError'),
    fallback: FatalError,
  },
  RetryableError: {
    sym: Symbol.for('@workflow/errors//RetryableError'),
    fallback: RetryableError,
  },
  HookConflictError: {
    sym: Symbol.for('@workflow/errors//HookConflictError'),
    fallback: HookConflictError,
  },
  HookForceClaimedError: {
    sym: Symbol.for('@workflow/errors//HookForceClaimedError'),
    fallback: HookForceClaimedError,
  },
  RateLimitMaxWaitError: {
    sym: Symbol.for('@workflow/errors//RateLimitMaxWaitError'),
    fallback: RateLimitMaxWaitError,
  },
  WorkflowStartError: {
    sym: Symbol.for('@workflow/errors//WorkflowStartError'),
    fallback: WorkflowStartError,
  },
  RuntimeDecryptionError: {
    sym: Symbol.for('@workflow/errors//RuntimeDecryptionError'),
    fallback: RuntimeDecryptionError,
  },
  StreamError: {
    sym: Symbol.for('@workflow/errors//StreamError'),
    fallback: StreamError,
  },
};

function readDataProp(
  obj: object,
  key: string | symbol
): PropertyDescriptor | undefined {
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  if (desc && Object.hasOwn(desc, 'value')) return desc;
  return undefined;
}

function findLocalClassName(
  proto: object | null,
  realm: typeof globalThis,
  program?: ContinuationProgram
): string | undefined {
  if (!proto) return undefined;
  if (program?.classes) {
    for (const [name, cls] of Object.entries(program.classes)) {
      if (typeof cls === 'function' && cls.prototype === proto) return name;
    }
  }
  const globalClasses = getGlobalClasses(realm);
  if (globalClasses) {
    for (const [name, cls] of globalClasses.entries()) {
      if (typeof cls === 'function' && cls.prototype === proto) return name;
    }
  }
  return undefined;
}

function resolveClosureFactory(
  id: string,
  realm: typeof globalThis,
  program?: ContinuationProgram
): ((env: unknown[]) => unknown) | undefined {
  if (program?.closures && Object.hasOwn(program.closures, id)) {
    return program.closures[id];
  }
  return getGlobalClosures(realm)?.get(id);
}

function resolveClassCtor(
  name: string,
  realm: typeof globalThis,
  program?: ContinuationProgram
  // biome-ignore lint/complexity/noBannedTypes: class constructors
): Function | undefined {
  if (program?.classes && Object.hasOwn(program.classes, name)) {
    return program.classes[name];
  }
  return getGlobalClasses(realm)?.get(name);
}

function isDOMExceptionInstance(
  value: object,
  realm: typeof globalThis
): boolean {
  const proto = Object.getPrototypeOf(value);
  if (!proto) return false;
  if (
    typeof globalThis.DOMException === 'function' &&
    proto === globalThis.DOMException.prototype
  ) {
    return true;
  }
  if (
    typeof realm.DOMException === 'function' &&
    proto === realm.DOMException.prototype
  ) {
    return true;
  }
  return false;
}

function classifyErrorKind(
  value: object,
  proto: object | null,
  realm: typeof globalThis
): { errorKind: RichErrorKind; guest: boolean } | undefined {
  if (isDOMExceptionInstance(value, realm)) {
    const guest =
      typeof realm.DOMException === 'function' &&
      proto === realm.DOMException.prototype;
    return { errorKind: 'DOMException', guest };
  }
  if (!types.isNativeError(value)) return undefined;
  for (const name of BUILTIN_ERROR_KINDS) {
    const hostCtor = (globalThis as Record<string, unknown>)[name] as
      | Function
      | undefined;
    const guestCtor = (realm as Record<string, unknown>)[name] as
      | Function
      | undefined;
    if (hostCtor && proto === hostCtor.prototype) {
      return { errorKind: name as RichErrorKind, guest: false };
    }
    if (guestCtor && proto === guestCtor.prototype) {
      return { errorKind: name as RichErrorKind, guest: true };
    }
  }
  for (const [name, entry] of Object.entries(SDK_ERROR_CTORS)) {
    const guestCtor = (realm as unknown as Record<symbol, unknown>)[
      entry.sym
    ] as Function | undefined;
    if (guestCtor && proto === guestCtor.prototype) {
      return { errorKind: name as RichErrorKind, guest: true };
    }
    if (proto === entry.fallback.prototype) {
      return { errorKind: name as RichErrorKind, guest: false };
    }
  }
  return undefined;
}

function encodeRichGraph(
  rootValue: unknown,
  realm: typeof globalThis,
  program?: ContinuationProgram
): SavedRichGraph | undefined {
  const nodes: RichNode[] = [];
  const nodeIds = new Map<object | Function, number>();
  const localSymbols: (string | undefined)[] = [];
  const debugRejects = process.env.WORKFLOW_NODE_CONTINUATIONS_DEBUG === '1';
  const debugPath: string[] = [];
  function reject(reason: string, val: unknown): typeof INVALID {
    if (debugRejects) {
      const desc =
        typeof val === 'function'
          ? `Function(${val.name || 'anonymous'})`
          : val && typeof val === 'object'
            ? `Object(${Object.getPrototypeOf(val)?.constructor?.name ?? 'null-proto'})`
            : String(val);
      console.error(
        `[node-cont:encode-reject] ${debugPath.join('.') || '<root>'}: ${reason} (${desc})`
      );
    }
    return INVALID;
  }
  const localSymbolIds = new Map<symbol, number>();

  function encodeSymbol(sym: symbol): RichSymRef {
    const wellKnown = WELL_KNOWN_SYMBOLS.get(sym);
    if (wellKnown !== undefined) return { $s: 'w', k: wellKnown };
    const globalKey = Symbol.keyFor(sym);
    if (globalKey !== undefined) return { $s: 'g', k: globalKey };
    let id = localSymbolIds.get(sym);
    if (id === undefined) {
      id = localSymbols.length;
      localSymbolIds.set(sym, id);
      localSymbols.push(sym.description);
    }
    return { $s: 'l', id };
  }

  function encodeProps(
    obj: object | Function,
    skipKeys?: ReadonlySet<string | symbol>,
    typedLen = 0
  ): RichProp[] | undefined {
    const props: RichProp[] = [];
    const keys = Reflect.ownKeys(obj);
    for (const key of keys) {
      if (skipKeys?.has(key)) continue;
      if (
        typeof key === 'string' &&
        typedLen > 0 &&
        isTypedArrayIndexKey(key, typedLen)
      ) {
        continue;
      }
      const desc = Object.getOwnPropertyDescriptor(obj, key);
      if (!desc || !Object.hasOwn(desc, 'value')) {
        if (debugRejects) {
          console.error(
            `[node-cont:encode-reject] ${[...debugPath, String(key)].join('.')}: accessor property`
          );
        }
        return undefined;
      }
      if (debugRejects)
        debugPath.push(typeof key === 'symbol' ? String(key) : key);
      const encoded = encodeVal(desc.value);
      if (debugRejects) debugPath.pop();
      if (encoded === INVALID) return undefined;
      props.push({
        key: typeof key === 'symbol' ? encodeSymbol(key) : key,
        value: encoded,
        writable: Boolean(desc.writable),
        enumerable: Boolean(desc.enumerable),
        configurable: Boolean(desc.configurable),
      });
    }
    return props;
  }

  const INVALID = Symbol('invalid');

  function encodeVal(value: unknown): RichVal | typeof INVALID {
    if (value === null || value === undefined) return value;
    const type = typeof value;
    if (
      type === 'boolean' ||
      type === 'number' ||
      type === 'string' ||
      type === 'bigint'
    ) {
      return value as RichVal;
    }
    if (type === 'symbol') return encodeSymbol(value as symbol);
    if (type !== 'object' && type !== 'function') return INVALID;

    const target = value as object | Function;
    if (types.isProxy(target)) return INVALID;
    const existing = nodeIds.get(target);
    if (existing !== undefined) return { $r: existing };

    if (type === 'function') {
      const fn = target as Function;
      const closureDesc = readDataProp(fn, NODE_CONTINUATION_CLOSURE);
      if (
        closureDesc &&
        closureDesc.value &&
        typeof closureDesc.value === 'object'
      ) {
        const meta = closureDesc.value as { id?: unknown; env?: unknown };
        if (
          typeof meta.id === 'string' &&
          Array.isArray(meta.env) &&
          resolveClosureFactory(meta.id, realm, program)
        ) {
          const id = nodes.length;
          nodeIds.set(fn, id);
          // Reserve slot before encoding env/props so cycles work.
          nodes.push(null as unknown as RichNode);
          const envRef = encodeVal(meta.env);
          if (
            envRef === INVALID ||
            typeof envRef !== 'object' ||
            envRef === null ||
            !('$r' in envRef)
          ) {
            return INVALID;
          }
          const skip = new Set<string | symbol>([
            'length',
            'name',
            'prototype',
            NODE_CONTINUATION_CLOSURE,
          ]);
          const props = encodeProps(fn, skip);
          if (!props) return INVALID;
          nodes[id] = {
            kind: 'closure',
            id: meta.id,
            env: envRef.$r,
            props,
            extensible: Object.isExtensible(fn),
          };
          return { $r: id };
        }
      }
      // Bound lifted closure (`fn.bind(thisArg, ...args)`)
      const boundDesc = readDataProp(fn, NODE_CONTINUATION_BOUND);
      if (boundDesc && boundDesc.value && typeof boundDesc.value === 'object') {
        const meta = boundDesc.value as {
          target: Function;
          thisArg: unknown;
          args: unknown[];
        };
        const id = nodes.length;
        nodeIds.set(fn, id);
        nodes.push(null as unknown as RichNode);
        const encTarget = encodeVal(meta.target);
        const encThis = encodeVal(meta.thisArg);
        if (
          encTarget === INVALID ||
          typeof encTarget !== 'object' ||
          encTarget === null ||
          !('$r' in encTarget) ||
          encThis === INVALID
        ) {
          return INVALID;
        }
        const encArgs: RichVal[] = [];
        for (const arg of meta.args) {
          const ea = encodeVal(arg);
          if (ea === INVALID) return INVALID;
          encArgs.push(ea);
        }
        nodes[id] = {
          kind: 'bound-fn',
          targetRef: encTarget.$r,
          thisArg: encThis,
          args: encArgs,
        };
        return { $r: id };
      }
      // Step function reference created by WORKFLOW_USE_STEP
      const stepIdDesc = readDataProp(fn, 'stepId');
      if (stepIdDesc && typeof stepIdDesc.value === 'string') {
        const id = nodes.length;
        nodeIds.set(fn, id);
        nodes.push(null as unknown as RichNode);
        let closureVars: RichVal | undefined;
        const cvDesc = readDataProp(fn, '__closureVarsFn');
        if (cvDesc && typeof cvDesc.value === 'function') {
          if (!isUseStepClosureFn(cvDesc.value)) return INVALID;
          const rawVars = (cvDesc.value as () => Record<string, unknown>)();
          const encVars = encodeVal(rawVars);
          if (encVars === INVALID) return INVALID;
          closureVars = encVars;
        }
        const boundThisDesc = readDataProp(fn, '__boundThis');
        let boundThis: RichVal | undefined;
        if (boundThisDesc) {
          const encThis = encodeVal(boundThisDesc.value);
          if (encThis === INVALID) return INVALID;
          boundThis = encThis;
        }
        const boundArgsDesc = readDataProp(fn, '__boundArgs');
        let boundArgs: RichVal | undefined;
        if (boundArgsDesc && Array.isArray(boundArgsDesc.value)) {
          const encArgs = encodeVal(boundArgsDesc.value);
          if (encArgs === INVALID) return INVALID;
          boundArgs = encArgs;
        }
        nodes[id] = {
          kind: 'step-fn',
          stepId: stepIdDesc.value,
          ...(closureVars !== undefined ? { closureVars } : {}),
          hasBoundThis: Boolean(boundThisDesc),
          ...(boundThis !== undefined ? { boundThis } : {}),
          ...(boundArgs !== undefined ? { boundArgs } : {}),
        };
        return { $r: id };
      }
      // Workflow function reference created by SWC (has `.workflowId`)
      const workflowIdDesc = readDataProp(fn, 'workflowId');
      if (workflowIdDesc && typeof workflowIdDesc.value === 'string') {
        const id = nodes.length;
        nodeIds.set(fn, id);
        nodes.push({
          kind: 'workflow-fn',
          workflowId: workflowIdDesc.value,
        });
        return { $r: id };
      }
      return reject('unserializable-function', fn);
    }

    const obj = target as object;
    if (types.isSharedArrayBuffer(obj)) return INVALID;
    const proto = Object.getPrototypeOf(obj);

    // 1. WORKFLOW_SERIALIZE custom classes (takes precedence, matching workflow serde)
    if (
      proto !== null &&
      proto !== Object.prototype &&
      proto !== realm.Object.prototype
    ) {
      const ctorDesc = readDataProp(proto, 'constructor');
      const ctor = ctorDesc?.value as
        | (Function & {
            classId?: unknown;
            [WORKFLOW_SERIALIZE]?: unknown;
            [WORKFLOW_DESERIALIZE]?: unknown;
          })
        | undefined;
      if (
        typeof ctor === 'function' &&
        typeof ctor.classId === 'string' &&
        typeof ctor[WORKFLOW_SERIALIZE] === 'function' &&
        typeof ctor[WORKFLOW_DESERIALIZE] === 'function' &&
        getSerializationClass(ctor.classId, realm)
      ) {
        const id = nodes.length;
        nodeIds.set(obj, id);
        nodes.push(null as unknown as RichNode);
        const rawPayload = (
          ctor[WORKFLOW_SERIALIZE] as (v: unknown) => unknown
        )(obj);
        const payload = encodeVal(rawPayload);
        if (payload === INVALID) return INVALID;
        nodes[id] = {
          kind: 'workflow-class',
          classId: ctor.classId,
          payload,
        };
        return { $r: id };
      }
    }

    // 2. Arrays
    if (Array.isArray(obj)) {
      if (proto !== Array.prototype && proto !== realm.Array.prototype) {
        return INVALID;
      }
      const id = nodes.length;
      nodeIds.set(obj, id);
      nodes.push(null as unknown as RichNode);
      const lenDesc = Object.getOwnPropertyDescriptor(obj, 'length');
      const skip = new Set<string | symbol>(['length']);
      const props = encodeProps(obj, skip);
      if (!props) return INVALID;
      nodes[id] = {
        kind: 'array',
        guest: proto === realm.Array.prototype,
        length: obj.length,
        lengthWritable: lenDesc ? Boolean(lenDesc.writable) : true,
        props,
        extensible: Object.isExtensible(obj),
      };
      return { $r: id };
    }

    // 3. ArrayBuffer
    if (types.isArrayBuffer(obj)) {
      if (
        proto !== ArrayBuffer.prototype &&
        proto !== realm.ArrayBuffer.prototype
      ) {
        return INVALID;
      }
      const id = nodes.length;
      nodeIds.set(obj, id);
      nodes.push(null as unknown as RichNode);
      const len = arrayBufferByteLength(obj);
      const bytes = new Uint8Array(len);
      bytes.set(new Uint8Array(obj));
      const props = encodeProps(obj);
      if (!props) return INVALID;
      nodes[id] = {
        kind: 'arraybuffer',
        guest: proto === realm.ArrayBuffer.prototype,
        bytes,
        props,
        extensible: Object.isExtensible(obj),
      };
      return { $r: id };
    }

    // 4. TypedArray / DataView
    const viewKind = getViewKind(obj);
    if (viewKind) {
      const hostProto = (
        globalThis as unknown as Record<string, { prototype: object }>
      )[viewKind].prototype;
      const guestProto = (
        realm as unknown as Record<string, { prototype: object }>
      )[viewKind].prototype;
      if (proto !== hostProto && proto !== guestProto) return INVALID;
      const info = viewInfo(obj as ArrayBufferView);
      if (types.isSharedArrayBuffer(info.buffer)) return INVALID;
      const id = nodes.length;
      nodeIds.set(obj, id);
      nodes.push(null as unknown as RichNode);
      const bufRef = encodeVal(info.buffer);
      if (
        bufRef === INVALID ||
        typeof bufRef !== 'object' ||
        bufRef === null ||
        !('$r' in bufRef)
      ) {
        return INVALID;
      }
      const typedLen =
        viewKind !== 'DataView'
          ? (obj as ArrayBufferView & { length: number }).length
          : 0;
      const props = encodeProps(obj, undefined, typedLen);
      if (!props) return INVALID;
      nodes[id] = {
        kind: 'view',
        viewKind,
        guest: proto === guestProto,
        buffer: bufRef.$r,
        byteOffset: info.byteOffset,
        byteLength: info.byteLength,
        props,
        extensible: Object.isExtensible(obj),
      };
      return { $r: id };
    }

    // 5. Date
    if (types.isDate(obj)) {
      if (proto !== Date.prototype && proto !== realm.Date.prototype) {
        return INVALID;
      }
      const id = nodes.length;
      nodeIds.set(obj, id);
      nodes.push(null as unknown as RichNode);
      const props = encodeProps(obj);
      if (!props) return INVALID;
      nodes[id] = {
        kind: 'date',
        guest: proto === realm.Date.prototype,
        time: dateGetTime(obj),
        props,
        extensible: Object.isExtensible(obj),
      };
      return { $r: id };
    }

    // 6. RegExp
    if (types.isRegExp(obj)) {
      if (proto !== RegExp.prototype && proto !== realm.RegExp.prototype) {
        return INVALID;
      }
      const id = nodes.length;
      nodeIds.set(obj, id);
      nodes.push(null as unknown as RichNode);
      const lastIndexDesc = readDataProp(obj, 'lastIndex');
      const lastIndex = encodeVal(lastIndexDesc ? lastIndexDesc.value : 0);
      if (lastIndex === INVALID) return INVALID;
      const skip = new Set<string | symbol>(['lastIndex']);
      const props = encodeProps(obj, skip);
      if (!props) return INVALID;
      nodes[id] = {
        kind: 'regexp',
        guest: proto === realm.RegExp.prototype,
        source: regExpSource(obj),
        flags: regExpFlags(obj),
        lastIndex,
        props,
        extensible: Object.isExtensible(obj),
      };
      return { $r: id };
    }

    // 7. Map
    if (types.isMap(obj)) {
      if (proto !== Map.prototype && proto !== realm.Map.prototype) {
        return INVALID;
      }
      const id = nodes.length;
      nodeIds.set(obj, id);
      nodes.push(null as unknown as RichNode);
      const entries: [RichVal, RichVal][] = [];
      for (const [k, v] of Map.prototype.entries.call(obj)) {
        const ek = encodeVal(k);
        const ev = encodeVal(v);
        if (ek === INVALID || ev === INVALID) return INVALID;
        entries.push([ek, ev]);
      }
      const props = encodeProps(obj);
      if (!props) return INVALID;
      nodes[id] = {
        kind: 'map',
        guest: proto === realm.Map.prototype,
        entries,
        props,
        extensible: Object.isExtensible(obj),
      };
      return { $r: id };
    }

    // 8. Set
    if (types.isSet(obj)) {
      if (proto !== Set.prototype && proto !== realm.Set.prototype) {
        return INVALID;
      }
      const id = nodes.length;
      nodeIds.set(obj, id);
      nodes.push(null as unknown as RichNode);
      const values: RichVal[] = [];
      for (const v of Set.prototype.values.call(obj)) {
        const ev = encodeVal(v);
        if (ev === INVALID) return INVALID;
        values.push(ev);
      }
      const props = encodeProps(obj);
      if (!props) return INVALID;
      nodes[id] = {
        kind: 'set',
        guest: proto === realm.Set.prototype,
        values,
        props,
        extensible: Object.isExtensible(obj),
      };
      return { $r: id };
    }

    // 9. Error / DOMException
    const errInfo = classifyErrorKind(obj, proto, realm);
    if (errInfo) {
      const id = nodes.length;
      nodeIds.set(obj, id);
      nodes.push(null as unknown as RichNode);
      let name: string;
      let message: string;
      let stack: string | undefined;
      if (errInfo.errorKind === 'DOMException') {
        name = String((obj as DOMException).name);
        message = String((obj as DOMException).message);
        const stackDesc = Object.getOwnPropertyDescriptor(obj, 'stack');
        stack =
          stackDesc && Object.hasOwn(stackDesc, 'value')
            ? (stackDesc.value as string | undefined)
            : (obj as Error).stack;
      } else {
        const nameDesc = readDataProp(obj, 'name');
        name =
          nameDesc && typeof nameDesc.value === 'string'
            ? nameDesc.value
            : errInfo.errorKind;
        const msgDesc = readDataProp(obj, 'message');
        message =
          msgDesc && typeof msgDesc.value === 'string' ? msgDesc.value : '';
        const stackDesc = Object.getOwnPropertyDescriptor(obj, 'stack');
        if (stackDesc && Object.hasOwn(stackDesc, 'value')) {
          stack = stackDesc.value as string | undefined;
        } else if (stackDesc?.get) {
          stack = stackDesc.get.call(obj) as string | undefined;
        }
      }
      const causeDesc = readDataProp(obj, 'cause');
      let cause: RichVal | undefined;
      if (causeDesc) {
        const ec = encodeVal(causeDesc.value);
        if (ec === INVALID) return INVALID;
        cause = ec;
      }
      let errorsVal: RichVal | undefined;
      if (errInfo.errorKind === 'AggregateError') {
        const errsDesc = readDataProp(obj, 'errors');
        if (errsDesc) {
          const ee = encodeVal(errsDesc.value);
          if (ee === INVALID) return INVALID;
          errorsVal = ee;
        }
      }
      const skip = new Set<string | symbol>([
        'name',
        'message',
        'stack',
        'cause',
        ...(errInfo.errorKind === 'AggregateError' ? ['errors'] : []),
      ]);
      const props = encodeProps(obj, skip);
      if (!props) return INVALID;
      nodes[id] = {
        kind: 'error',
        errorKind: errInfo.errorKind,
        guest: errInfo.guest,
        name,
        message,
        ...(stack !== undefined ? { stack } : {}),
        hasCause: Boolean(causeDesc),
        ...(cause !== undefined ? { cause } : {}),
        ...(errorsVal !== undefined ? { errors: errorsVal } : {}),
        props,
        extensible: Object.isExtensible(obj),
      };
      return { $r: id };
    }

    // 10. URL / URLSearchParams / Headers
    if (
      isInstanceOfPrototype(obj, URL.prototype) &&
      (proto === URL.prototype || proto === realm.URL?.prototype)
    ) {
      const id = nodes.length;
      nodeIds.set(obj, id);
      nodes.push(null as unknown as RichNode);
      const props = encodeProps(obj);
      if (!props) return INVALID;
      nodes[id] = {
        kind: 'url',
        guest: proto === realm.URL?.prototype,
        href: urlHref(obj as URL),
        props,
        extensible: Object.isExtensible(obj),
      };
      return { $r: id };
    }
    if (
      isInstanceOfPrototype(obj, URLSearchParams.prototype) &&
      (proto === URLSearchParams.prototype ||
        proto === realm.URLSearchParams?.prototype)
    ) {
      const id = nodes.length;
      nodeIds.set(obj, id);
      nodes.push(null as unknown as RichNode);
      const props = encodeProps(obj);
      if (!props) return INVALID;
      nodes[id] = {
        kind: 'url-search-params',
        guest: proto === realm.URLSearchParams?.prototype,
        query: urlSearchParamsToString(obj as URLSearchParams),
        props,
        extensible: Object.isExtensible(obj),
      };
      return { $r: id };
    }
    if (
      isInstanceOfPrototype(obj, Headers.prototype) &&
      (proto === Headers.prototype || proto === realm.Headers?.prototype)
    ) {
      const id = nodes.length;
      nodeIds.set(obj, id);
      nodes.push(null as unknown as RichNode);
      const props = encodeProps(obj);
      if (!props) return INVALID;
      nodes[id] = {
        kind: 'headers',
        guest: proto === realm.Headers?.prototype,
        entries: headersToEntries(obj as Headers),
        props,
        extensible: Object.isExtensible(obj),
      };
      return { $r: id };
    }

    // 10b. Workflow VM Request / Response / ReadableStream / WritableStream / aborted AbortSignal
    if (
      typeof realm.Request === 'function' &&
      proto === realm.Request.prototype
    ) {
      const id = nodes.length;
      nodeIds.set(obj, id);
      nodes.push(null as unknown as RichNode);
      const rwDesc = readDataProp(obj, 'respondWith');
      const hasRespondWith = Boolean(
        rwDesc && typeof rwDesc.value === 'function'
      );
      const skip = hasRespondWith
        ? new Set<string | symbol>(['respondWith'])
        : undefined;
      const props = encodeProps(obj, skip);
      if (!props) return INVALID;
      nodes[id] = {
        kind: 'vm-request',
        hasRespondWith,
        props,
        extensible: Object.isExtensible(obj),
      };
      return { $r: id };
    }
    if (
      typeof realm.Response === 'function' &&
      proto === realm.Response.prototype
    ) {
      const id = nodes.length;
      nodeIds.set(obj, id);
      nodes.push(null as unknown as RichNode);
      const props = encodeProps(obj);
      if (!props) return INVALID;
      nodes[id] = {
        kind: 'vm-response',
        props,
        extensible: Object.isExtensible(obj),
      };
      return { $r: id };
    }
    if (
      typeof realm.ReadableStream === 'function' &&
      proto === realm.ReadableStream.prototype
    ) {
      const id = nodes.length;
      nodeIds.set(obj, id);
      nodes.push(null as unknown as RichNode);
      const props = encodeProps(obj);
      if (!props) return INVALID;
      nodes[id] = {
        kind: 'vm-readable-stream',
        props,
        extensible: Object.isExtensible(obj),
      };
      return { $r: id };
    }
    if (
      typeof realm.WritableStream === 'function' &&
      proto === realm.WritableStream.prototype
    ) {
      const id = nodes.length;
      nodeIds.set(obj, id);
      nodes.push(null as unknown as RichNode);
      const props = encodeProps(obj);
      if (!props) return INVALID;
      nodes[id] = {
        kind: 'vm-writable-stream',
        props,
        extensible: Object.isExtensible(obj),
      };
      return { $r: id };
    }
    if (types.isPromise(obj)) {
      const trackedDesc = readDataProp(obj, WORKFLOW_TRACKED_PROMISE);
      if (
        trackedDesc &&
        trackedDesc.value &&
        typeof trackedDesc.value === 'object'
      ) {
        const meta = trackedDesc.value as TrackedPromiseMeta;
        const id = nodes.length;
        nodeIds.set(obj, id);
        nodes.push(null as unknown as RichNode);
        if (meta.kind === 'derived') {
          if (meta.settled) {
            const encVal = encodeVal(meta.value);
            if (encVal === INVALID) return INVALID;
            nodes[id] = { kind: 'settled-promise', ok: meta.ok, value: encVal };
            return { $r: id };
          }
          const parentDesc = readDataProp(
            meta.parent,
            WORKFLOW_TRACKED_PROMISE
          );
          const parentMeta = parentDesc?.value as
            | TrackedPromiseMeta
            | undefined;
          if (
            parentMeta?.settled &&
            ((parentMeta.ok && typeof meta.onFulfilled !== 'function') ||
              (!parentMeta.ok && typeof meta.onRejected !== 'function'))
          ) {
            const encVal = encodeVal(parentMeta.value);
            if (encVal === INVALID) return INVALID;
            nodes[id] = {
              kind: 'settled-promise',
              ok: parentMeta.ok,
              value: encVal,
            };
            return { $r: id };
          }
          const encParent = encodeVal(meta.parent);
          const encFulfilled = encodeVal(meta.onFulfilled);
          const encRejected = encodeVal(meta.onRejected);
          if (
            encParent === INVALID ||
            typeof encParent !== 'object' ||
            encParent === null ||
            !('$r' in encParent) ||
            encFulfilled === INVALID ||
            encRejected === INVALID
          ) {
            return INVALID;
          }
          nodes[id] = {
            kind: 'derived-promise',
            parentRef: encParent.$r,
            onFulfilled: encFulfilled,
            onRejected: encRejected,
          };
          return { $r: id };
        }
        if (meta.kind === 'derived-finally') {
          if (meta.settled) {
            const encVal = encodeVal(meta.value);
            if (encVal === INVALID) return INVALID;
            nodes[id] = { kind: 'settled-promise', ok: meta.ok, value: encVal };
            return { $r: id };
          }
          const encParent = encodeVal(meta.parent);
          const encFinally = encodeVal(meta.onFinally);
          if (
            encParent === INVALID ||
            typeof encParent !== 'object' ||
            encParent === null ||
            !('$r' in encParent) ||
            encFinally === INVALID
          ) {
            return INVALID;
          }
          nodes[id] = {
            kind: 'derived-finally-promise',
            parentRef: encParent.$r,
            onFinally: encFinally,
          };
          return { $r: id };
        }
        const encVal = meta.settled ? encodeVal(meta.value) : undefined;
        if (encVal === INVALID) return INVALID;
        nodes[id] = {
          kind: 'tracked-promise',
          correlationId: meta.correlationId,
          opKind: meta.kind,
          ...(meta.kind === 'step' && meta.stepName !== undefined
            ? { stepName: meta.stepName }
            : {}),
          ...(meta.kind === 'wait' && meta.resumeAtMs !== undefined
            ? { resumeAtMs: meta.resumeAtMs }
            : {}),
          settled: meta.settled,
          ok: meta.ok,
          value: encVal,
        };
        return { $r: id };
      }
      return INVALID;
    }

    // Live raw Hook instance (`createHook(...)`)
    const trackedHookDesc = readDataProp(obj, WORKFLOW_TRACKED_HOOK);
    if (
      trackedHookDesc &&
      trackedHookDesc.value &&
      typeof trackedHookDesc.value === 'object'
    ) {
      const hookMeta = trackedHookDesc.value as TrackedHookMeta;
      const id = nodes.length;
      nodeIds.set(obj, id);
      nodes.push({ kind: 'live-hook', correlationId: hookMeta.correlationId });
      return { $r: id };
    }

    // Live raw Hook async iterator (`hook[Symbol.asyncIterator]()`)
    const trackedHookIterDesc = readDataProp(obj, WORKFLOW_TRACKED_HOOK_ITER);
    if (
      trackedHookIterDesc &&
      trackedHookIterDesc.value &&
      typeof trackedHookIterDesc.value === 'object'
    ) {
      const iterMeta = trackedHookIterDesc.value as { hook: object };
      const id = nodes.length;
      nodeIds.set(obj, id);
      nodes.push(null as unknown as RichNode);
      const encHook = encodeVal(iterMeta.hook);
      if (
        encHook === INVALID ||
        typeof encHook !== 'object' ||
        encHook === null ||
        !('$r' in encHook)
      ) {
        return INVALID;
      }
      nodes[id] = { kind: 'live-hook-iter', hookRef: encHook.$r };
      return { $r: id };
    }

    // Resumable async generator instance
    const asyncGenDesc = readDataProp(obj, NODE_CONTINUATION_ASYNC_GEN);
    if (
      asyncGenDesc &&
      asyncGenDesc.value &&
      typeof asyncGenDesc.value === 'object'
    ) {
      const gen = asyncGenDesc.value as ResumableAsyncGenState;
      if (getProgramRegistry(realm)?.has(gen.id)) {
        const id = nodes.length;
        nodeIds.set(obj, id);
        nodes.push(null as unknown as RichNode);
        const encState = encodeVal(gen);
        if (
          encState === INVALID ||
          typeof encState !== 'object' ||
          encState === null ||
          !('$r' in encState)
        ) {
          return INVALID;
        }
        nodes[id] = {
          kind: 'async-gen',
          stateRef: encState.$r,
        };
        return { $r: id };
      }
    }

    // Live WorkflowAbortController
    if (
      typeof (realm as unknown as { AbortController?: unknown })
        .AbortController === 'function' &&
      proto ===
        (realm as unknown as { AbortController: { prototype: object } })
          .AbortController.prototype
    ) {
      const corrDesc = readDataProp(obj, ABORT_CORRELATION_ID);
      const sigDesc = readDataProp(obj, 'signal');
      if (
        corrDesc &&
        typeof corrDesc.value === 'string' &&
        sigDesc &&
        isWorkflowAbortSignal(sigDesc.value)
      ) {
        const sig = sigDesc.value;
        const id = nodes.length;
        nodeIds.set(obj, id);
        nodes.push(null as unknown as RichNode);
        const encReason = encodeVal(sig.reason);
        const encOnabort = encodeVal(sig.onabort);
        if (encReason === INVALID || encOnabort === INVALID) return INVALID;
        const encListeners: RichVal[] = [];
        for (const listener of sig._getListeners()) {
          const el = encodeVal(listener);
          if (el === INVALID) return INVALID;
          encListeners.push(el);
        }
        nodes[id] = {
          kind: 'live-abort-controller',
          correlationId: corrDesc.value,
          streamName: sig[ABORT_STREAM_NAME],
          hookToken: sig[ABORT_HOOK_TOKEN],
          aborted: sig.aborted,
          reason: encReason,
          listeners: encListeners,
          onabort: encOnabort,
        };
        return { $r: id };
      }
    }

    if (isWorkflowAbortSignal(obj)) {
      const corrId = obj[ABORT_CORRELATION_ID];
      if (typeof corrId === 'string') {
        const id = nodes.length;
        nodeIds.set(obj, id);
        nodes.push(null as unknown as RichNode);
        const encReason = encodeVal(obj.reason);
        const encOnabort = encodeVal(obj.onabort);
        if (encReason === INVALID || encOnabort === INVALID) return INVALID;
        const encListeners: RichVal[] = [];
        for (const listener of obj._getListeners()) {
          const el = encodeVal(listener);
          if (el === INVALID) return INVALID;
          encListeners.push(el);
        }
        nodes[id] = {
          kind: 'live-abort-signal',
          correlationId: corrId,
          streamName: obj[ABORT_STREAM_NAME],
          hookToken: obj[ABORT_HOOK_TOKEN],
          aborted: obj.aborted,
          reason: encReason,
          listeners: encListeners,
          onabort: encOnabort,
        };
        return { $r: id };
      }
      if (obj.aborted) {
        const id = nodes.length;
        nodeIds.set(obj, id);
        nodes.push(null as unknown as RichNode);
        const reason = encodeVal(obj.reason);
        if (reason === INVALID) return INVALID;
        nodes[id] = {
          kind: 'aborted-signal',
          streamName: obj[ABORT_STREAM_NAME],
          hookToken: obj[ABORT_HOOK_TOKEN],
          reason,
        };
        return { $r: id };
      }
    }

    // Zod v4 schema instance (standard JSON-Schema-representable schemas used
    // in AI SDK tool definitions, e.g. `z.object(...)`, `z.unknown()`).
    const zodDesc = readDataProp(obj, '_zod');
    if (
      zodDesc &&
      zodDesc.value &&
      typeof zodDesc.value === 'object' &&
      typeof (obj as { toJSONSchema?: unknown }).toJSONSchema === 'function' &&
      typeof (realm as unknown as Record<symbol, unknown>)[
        WORKFLOW_ZOD_FROM_JSON_SCHEMA
      ] === 'function'
    ) {
      try {
        const zType = readDataProp(obj, 'type')?.value;
        const rawJsonSchema = (
          obj as { toJSONSchema: (opts?: object) => unknown }
        ).toJSONSchema({
          unrepresentable:
            zType === 'unknown' || zType === 'any' ? 'any' : 'throw',
        });
        // Strip non-enumerable metadata (such as Zod v4's `~standard` property)
        // so the JSON Schema document is pure JSON data.
        const jsonSchema = JSON.parse(JSON.stringify(rawJsonSchema));
        const id = nodes.length;
        nodeIds.set(obj, id);
        nodes.push(null as unknown as RichNode);
        const encSchema = encodeVal(jsonSchema);
        if (encSchema === INVALID) return INVALID;
        nodes[id] = { kind: 'zod-v4-schema', jsonSchema: encSchema };
        return { $r: id };
      } catch {
        return reject('unrepresentable-zod-schema', obj);
      }
    }

    // 11. Local workflow class registered on ContinuationProgram.classes or global registry
    const localClass = findLocalClassName(proto, realm, program);
    if (localClass) {
      const id = nodes.length;
      nodeIds.set(obj, id);
      nodes.push(null as unknown as RichNode);
      const props = encodeProps(obj);
      if (!props) return INVALID;
      nodes[id] = {
        kind: 'local-class',
        name: localClass,
        props,
        extensible: Object.isExtensible(obj),
      };
      return { $r: id };
    }

    // 12. Plain objects (host, guest, or null-prototype)
    if (
      proto === Object.prototype ||
      proto === realm.Object.prototype ||
      proto === null
    ) {
      const id = nodes.length;
      nodeIds.set(obj, id);
      nodes.push(null as unknown as RichNode);
      const props = encodeProps(obj);
      if (!props) return INVALID;
      nodes[id] = {
        kind: 'object',
        proto:
          proto === null
            ? 'null'
            : proto === realm.Object.prototype
              ? 'guest'
              : 'host',
        props,
        extensible: Object.isExtensible(obj),
      };
      return { $r: id };
    }

    return reject('unsupported-object-prototype', obj);
  }

  const root = encodeVal(rootValue);
  if (root === INVALID) return undefined;
  return { __rich: true, root, nodes, localSymbols };
}

function restoreRichGraph(
  graph: SavedRichGraph,
  realm: typeof globalThis,
  program?: ContinuationProgram,
  reattach?: ContinuationReattachCallbacks
): unknown {
  const localSyms = graph.localSymbols.map((desc) => Symbol(desc));
  const instances = new Array<unknown>(graph.nodes.length);
  const allocated = new Array<boolean>(graph.nodes.length).fill(false);
  const reattachedAborts = new Map<
    string,
    { controller: object; signal: WorkflowAbortSignal }
  >();
  const reattachedPromises = new Map<string, Promise<unknown>>();
  const reattachedHooks = new Map<string, object>();

  function decodeSymbol(ref: RichSymRef): symbol {
    if (ref.$s === 'w') {
      const sym = WELL_KNOWN_SYMBOLS_BY_NAME.get(ref.k);
      if (!sym) throw new Error(`Unknown well-known symbol: ${ref.k}`);
      return sym;
    }
    if (ref.$s === 'g') return Symbol.for(ref.k);
    return localSyms[ref.id];
  }

  function decodeVal(val: RichVal): unknown {
    if (val === null || val === undefined || typeof val !== 'object') {
      return val;
    }
    if ('$s' in val) return decodeSymbol(val);
    if ('$r' in val) return ensureAllocated(val.$r);
    return val;
  }

  const freezeLater: object[] = [];

  function applyProps(
    target: object | Function,
    props: RichProp[],
    extensible: boolean,
    deferFreeze = false
  ) {
    for (const prop of props) {
      const key =
        typeof prop.key === 'string' ? prop.key : decodeSymbol(prop.key);
      Object.defineProperty(target, key, {
        value: decodeVal(prop.value),
        writable: prop.writable,
        enumerable: prop.enumerable,
        configurable: deferFreeze ? true : prop.configurable,
      });
    }
    if (!extensible) {
      if (deferFreeze) freezeLater.push(target);
      else Object.preventExtensions(target);
    }
  }

  function ensureAllocated(id: number): unknown {
    if (allocated[id]) return instances[id];
    const node = graph.nodes[id];
    allocated[id] = true;
    switch (node.kind) {
      case 'object': {
        instances[id] =
          node.proto === 'null'
            ? Object.create(null)
            : node.proto === 'guest'
              ? new realm.Object()
              : {};
        break;
      }
      case 'array': {
        instances[id] = node.guest
          ? new realm.Array(node.length)
          : new Array(node.length);
        break;
      }
      case 'date': {
        instances[id] = node.guest
          ? new realm.Date(node.time)
          : new Date(node.time);
        break;
      }
      case 'regexp': {
        instances[id] = node.guest
          ? new realm.RegExp(node.source, node.flags)
          : new RegExp(node.source, node.flags);
        break;
      }
      case 'map': {
        instances[id] = node.guest ? new realm.Map() : new Map();
        break;
      }
      case 'set': {
        instances[id] = node.guest ? new realm.Set() : new Set();
        break;
      }
      case 'arraybuffer': {
        const ab = node.guest
          ? new realm.ArrayBuffer(node.bytes.byteLength)
          : new ArrayBuffer(node.bytes.byteLength);
        new Uint8Array(ab).set(node.bytes);
        instances[id] = ab;
        break;
      }
      case 'view': {
        const buf = ensureAllocated(node.buffer) as ArrayBuffer;
        const Ctor = (
          node.guest
            ? (realm as Record<string, unknown>)[node.viewKind]
            : (globalThis as Record<string, unknown>)[node.viewKind]
        ) as new (
          buffer: ArrayBuffer,
          byteOffset: number,
          length: number
        ) => ArrayBufferView;
        if (node.viewKind === 'DataView') {
          instances[id] = new Ctor(buf, node.byteOffset, node.byteLength);
        } else {
          const bpe = (Ctor as unknown as { BYTES_PER_ELEMENT: number })
            .BYTES_PER_ELEMENT;
          instances[id] = new Ctor(buf, node.byteOffset, node.byteLength / bpe);
        }
        break;
      }
      case 'url': {
        instances[id] =
          node.guest && realm.URL
            ? new realm.URL(node.href)
            : new URL(node.href);
        break;
      }
      case 'url-search-params': {
        instances[id] =
          node.guest && realm.URLSearchParams
            ? new realm.URLSearchParams(node.query)
            : new URLSearchParams(node.query);
        break;
      }
      case 'headers': {
        instances[id] =
          node.guest && realm.Headers
            ? new realm.Headers(node.entries)
            : new Headers(node.entries);
        break;
      }
      case 'local-class': {
        const cls = resolveClassCtor(node.name, realm, program);
        if (typeof cls !== 'function') {
          throw new Error(`Missing continuation class: ${node.name}`);
        }
        instances[id] = Object.create(cls.prototype);
        break;
      }
      case 'closure': {
        const factory = resolveClosureFactory(node.id, realm, program);
        if (typeof factory !== 'function') {
          throw new Error(`Missing continuation closure: ${node.id}`);
        }
        const env = ensureAllocated(node.env) as unknown[];
        instances[id] = factory(env);
        break;
      }
      case 'error': {
        if (node.errorKind === 'DOMException') {
          const Ctor =
            node.guest && realm.DOMException
              ? realm.DOMException
              : globalThis.DOMException;
          instances[id] = new Ctor(node.message, node.name);
        } else if (BUILTIN_ERROR_KINDS.has(node.errorKind)) {
          const Ctor = (
            node.guest
              ? (realm as Record<string, unknown>)[node.errorKind]
              : (globalThis as Record<string, unknown>)[node.errorKind]
          ) as new (
            ...args: unknown[]
          ) => Error;
          instances[id] =
            node.errorKind === 'AggregateError'
              ? new Ctor([], node.message)
              : new Ctor(node.message);
        } else {
          const entry = SDK_ERROR_CTORS[node.errorKind];
          const Ctor = (
            node.guest
              ? ((realm as unknown as Record<symbol, unknown>)[entry.sym] ??
                entry.fallback)
              : entry.fallback
          ) as Function;
          const err = Object.create(Ctor.prototype) as Error;
          Object.defineProperty(err, 'message', {
            value: node.message,
            writable: true,
            enumerable: false,
            configurable: true,
          });
          instances[id] = err;
        }
        break;
      }
      case 'workflow-class': {
        // Hydrated in Pass 2 after its payload nodes are populated; if referenced
        // synchronously here we throw only if cyclic.
        instances[id] = undefined;
        break;
      }
      case 'step-fn': {
        instances[id] = undefined;
        break;
      }
      case 'workflow-fn': {
        const fn = () => {
          throw new SerializationError(
            'Workflow functions cannot be called directly. Use start() to invoke them.',
            {
              hint: 'Wrap the workflow with `start(workflowFn, { ... })` from `workflow` to begin a run instead of invoking it like a normal function.',
            }
          );
        };
        (fn as { workflowId?: string }).workflowId = node.workflowId;
        instances[id] = fn;
        break;
      }
      case 'vm-request': {
        const req = Object.create(realm.Request.prototype) as Record<
          string,
          unknown
        >;
        if (node.hasRespondWith) {
          req.respondWith = () => {
            throw new SerializationError(
              '`respondWith()` must be called from within a step function.',
              {
                hint: 'Move the `respondWith(...)` call inside a `"use step"` function — it cannot be invoked from a workflow context.',
              }
            );
          };
        }
        instances[id] = req;
        break;
      }
      case 'vm-response': {
        instances[id] = Object.create(realm.Response.prototype);
        break;
      }
      case 'vm-readable-stream': {
        instances[id] = Object.create(realm.ReadableStream.prototype);
        break;
      }
      case 'vm-writable-stream': {
        instances[id] = Object.create(realm.WritableStream.prototype);
        break;
      }
      case 'aborted-signal': {
        instances[id] = new WorkflowAbortSignal(
          node.streamName,
          node.hookToken
        );
        break;
      }
      case 'live-abort-controller':
      case 'live-abort-signal': {
        let pair = reattachedAborts.get(node.correlationId);
        if (!pair) {
          if (!reattach?.reattachAbort) {
            throw new Error(
              `Missing abort controller reattachment for ${node.correlationId}`
            );
          }
          pair = reattach.reattachAbort({
            correlationId: node.correlationId,
            streamName: node.streamName,
            hookToken: node.hookToken,
            aborted: node.aborted,
            reason: undefined,
            listeners: [],
            onabort: null,
          });
          reattachedAborts.set(node.correlationId, pair);
        }
        instances[id] =
          node.kind === 'live-abort-controller' ? pair.controller : pair.signal;
        break;
      }
      case 'tracked-promise': {
        if (!node.settled) {
          const cacheKey = `${node.opKind}:${node.correlationId}`;
          let promise = reattachedPromises.get(cacheKey);
          if (!promise) {
            if (!reattach?.reattachPromise) {
              throw new Error(
                `Missing promise reattachment for ${node.correlationId}`
              );
            }
            promise = reattach.reattachPromise({
              correlationId: node.correlationId,
              opKind: node.opKind,
              stepName: node.stepName,
              resumeAtMs: node.resumeAtMs,
            });
            reattachedPromises.set(cacheKey, promise);
          }
          instances[id] = promise;
        } else {
          // Deferred until value is hydrated in Pass 2
          instances[id] = undefined;
        }
        break;
      }
      case 'settled-promise':
      case 'derived-promise':
      case 'derived-finally-promise':
      case 'bound-fn':
      case 'zod-v4-schema': {
        // Materialized in Pass 2 after closures and parent promises exist.
        instances[id] = undefined;
        break;
      }
      case 'live-hook': {
        let hook = reattachedHooks.get(node.correlationId);
        if (!hook) {
          if (!reattach?.reattachHook) {
            throw new Error(
              `Missing hook reattachment for ${node.correlationId}`
            );
          }
          hook = reattach.reattachHook(node.correlationId);
          reattachedHooks.set(node.correlationId, hook);
        }
        instances[id] = hook;
        break;
      }
      case 'live-hook-iter': {
        const hook = ensureAllocated(node.hookRef) as AsyncIterable<unknown>;
        instances[id] = hook[Symbol.asyncIterator]();
        break;
      }
      case 'async-gen': {
        const state = ensureAllocated(node.stateRef) as ResumableAsyncGenState;
        instances[id] = reattach?.createAsyncGen
          ? reattach.createAsyncGen(state)
          : createResumableAsyncGenerator(state, realm);
        break;
      }
    }
    return instances[id];
  }

  // Pass 1: allocate all shell objects (except workflow-class and step-fn which
  // need hydrated payloads).
  for (let i = 0; i < graph.nodes.length; i++) {
    ensureAllocated(i);
  }

  // Pass 2a: hydrate step-fn and workflow-class instances (in order, after
  // container shells exist). Wait until after containers are filled if a
  // workflow-class payload contains objects/arrays.
  // First populate all basic containers & closures' env arrays.
  function populateNode(id: number, deferFreeze: boolean) {
    const node = graph.nodes[id];
    const target = instances[id];
    switch (node.kind) {
      case 'object':
      case 'local-class':
      case 'date':
      case 'url':
      case 'url-search-params':
      case 'headers':
      case 'vm-request':
      case 'vm-response':
      case 'vm-readable-stream':
      case 'vm-writable-stream':
      case 'arraybuffer':
      case 'view':
      case 'closure': {
        applyProps(target as object, node.props, node.extensible, deferFreeze);
        break;
      }
      case 'aborted-signal': {
        (target as WorkflowAbortSignal)._setAborted(decodeVal(node.reason));
        break;
      }
      case 'live-abort-controller':
      case 'live-abort-signal': {
        const pair = reattachedAborts.get(node.correlationId);
        if (pair) {
          const listeners = node.listeners.map(
            (l) => decodeVal(l) as () => void
          );
          const onabort = decodeVal(node.onabort) as
            | ((this: WorkflowAbortSignal) => void)
            | null;
          if (node.aborted) {
            pair.signal.reason = decodeVal(node.reason);
          } else {
            pair.signal._restoreListeners(listeners, onabort);
          }
        }
        break;
      }
      case 'async-gen':
      case 'tracked-promise':
      case 'settled-promise':
      case 'derived-promise':
      case 'derived-finally-promise':
      case 'bound-fn':
      case 'zod-v4-schema':
      case 'live-hook':
      case 'live-hook-iter':
      case 'workflow-fn':
        break;
      case 'array': {
        applyProps(target as object, node.props, node.extensible, deferFreeze);
        if (!node.lengthWritable && !deferFreeze) {
          Object.defineProperty(target as object, 'length', {
            writable: false,
          });
        }
        break;
      }
      case 'regexp': {
        (target as RegExp).lastIndex = decodeVal(node.lastIndex) as number;
        applyProps(target as object, node.props, node.extensible, deferFreeze);
        break;
      }
      case 'map': {
        const map = target as Map<unknown, unknown>;
        for (const [k, v] of node.entries) {
          map.set(decodeVal(k), decodeVal(v));
        }
        applyProps(map, node.props, node.extensible, deferFreeze);
        break;
      }
      case 'set': {
        const set = target as Set<unknown>;
        for (const v of node.values) {
          set.add(decodeVal(v));
        }
        applyProps(set, node.props, node.extensible, deferFreeze);
        break;
      }
      case 'error': {
        const err = target as Error & { cause?: unknown; errors?: unknown };
        if (node.stack !== undefined) {
          Object.defineProperty(err, 'stack', {
            value: node.stack,
            writable: true,
            enumerable: false,
            configurable: true,
          });
        }
        if (node.errorKind !== 'DOMException' && node.name !== err.name) {
          Object.defineProperty(err, 'name', {
            value: node.name,
            writable: true,
            enumerable: false,
            configurable: true,
          });
        }
        if (node.hasCause) {
          Object.defineProperty(err, 'cause', {
            value: decodeVal(node.cause),
            writable: true,
            enumerable: false,
            configurable: true,
          });
        }
        if (node.errorKind === 'AggregateError' && node.errors !== undefined) {
          Object.defineProperty(err, 'errors', {
            value: decodeVal(node.errors),
            writable: true,
            enumerable: false,
            configurable: true,
          });
        }
        applyProps(err, node.props, node.extensible, deferFreeze);
        break;
      }
      case 'workflow-class':
      case 'step-fn':
        break;
    }
  }

  // Populate non-deferred nodes first, then hydrate workflow-class & step-fn
  // (which read their already-populated payload objects), then re-link any
  // references to them in containers that referenced them.
  const isDeferredNode = (n: RichNode) =>
    n.kind === 'workflow-class' ||
    n.kind === 'step-fn' ||
    n.kind === 'bound-fn' ||
    n.kind === 'zod-v4-schema' ||
    n.kind === 'settled-promise' ||
    n.kind === 'derived-promise' ||
    n.kind === 'derived-finally-promise' ||
    (n.kind === 'tracked-promise' && n.settled);
  const hasDeferred = graph.nodes.some(isDeferredNode);
  if (!hasDeferred) {
    for (let i = 0; i < graph.nodes.length; i++) populateNode(i, false);
  } else {
    const deferredIds = new Set<number>();
    for (let i = 0; i < graph.nodes.length; i++) {
      const n = graph.nodes[i];
      if (isDeferredNode(n)) {
        deferredIds.add(i);
      } else {
        populateNode(i, true);
      }
    }
    const materialized = new Set<number>();
    function materializeDeferred(id: number): unknown {
      if (!deferredIds.has(id) || materialized.has(id)) return instances[id];
      materialized.add(id);
      const node = graph.nodes[id];
      if (node.kind === 'settled-promise') {
        const val = decodeVal(node.value);
        const settledPromise = node.ok
          ? realm.Promise.resolve(val)
          : realm.Promise.reject(val);
        if (!node.ok) settledPromise.catch(() => {});
        decorateTrackedPromise(settledPromise, {
          kind: 'derived',
          parent: settledPromise,
          onFulfilled: undefined,
          onRejected: undefined,
          settled: true,
          ok: node.ok,
          value: val,
        });
        instances[id] = settledPromise;
      } else if (node.kind === 'zod-v4-schema') {
        const fromJson = (realm as unknown as Record<symbol, unknown>)[
          WORKFLOW_ZOD_FROM_JSON_SCHEMA
        ] as ((schema: unknown) => unknown) | undefined;
        if (typeof fromJson !== 'function') {
          throw new Error('Missing WORKFLOW_ZOD_FROM_JSON_SCHEMA in realm');
        }
        instances[id] = fromJson(decodeVal(node.jsonSchema));
      } else if (node.kind === 'bound-fn') {
        const targetFn = materializeDeferred(node.targetRef) as Function;
        const thisArg = decodeVal(node.thisArg);
        const args = node.args.map((a) => decodeVal(a));
        instances[id] = targetFn.bind(thisArg, ...args);
      } else if (node.kind === 'derived-promise') {
        const parent = materializeDeferred(node.parentRef) as Promise<unknown>;
        const onFulfilled = decodeVal(node.onFulfilled) as
          | ((v: unknown) => unknown)
          | undefined;
        const onRejected = decodeVal(node.onRejected) as
          | ((e: unknown) => unknown)
          | undefined;
        instances[id] = parent.then(onFulfilled, onRejected);
      } else if (node.kind === 'derived-finally-promise') {
        const parent = materializeDeferred(node.parentRef) as Promise<unknown>;
        const onFinally = decodeVal(node.onFinally) as
          | (() => unknown)
          | undefined;
        instances[id] = parent.finally(onFinally);
      } else if (node.kind === 'tracked-promise' && node.settled) {
        const val = decodeVal(node.value);
        const settledPromise = node.ok
          ? realm.Promise.resolve(val)
          : realm.Promise.reject(val);
        if (!node.ok) settledPromise.catch(() => {});
        const meta: TrackedPromiseMeta =
          node.opKind === 'step' || node.opKind === 'wait'
            ? {
                correlationId: node.correlationId,
                kind: node.opKind,
                stepName: node.stepName,
                resumeAtMs: node.resumeAtMs,
                settled: true,
                ok: node.ok,
                value: val,
              }
            : {
                correlationId: node.correlationId,
                kind: node.opKind,
                settled: true,
                ok: node.ok,
                value: val,
              };
        decorateTrackedPromise(settledPromise, meta);
        instances[id] = settledPromise;
      } else if (node.kind === 'workflow-class') {
        const cls = getSerializationClass(node.classId, realm) as
          | (Function & { [WORKFLOW_DESERIALIZE]?: (data: unknown) => unknown })
          | undefined;
        if (!cls || typeof cls[WORKFLOW_DESERIALIZE] !== 'function') {
          throw new Error(
            `Missing WORKFLOW_DESERIALIZE class: ${node.classId}`
          );
        }
        instances[id] = cls[WORKFLOW_DESERIALIZE](decodeVal(node.payload));
      } else if (node.kind === 'step-fn') {
        const useStepFn = (realm as unknown as Record<symbol, unknown>)[
          WORKFLOW_USE_STEP
        ] as
          | ((
              stepId: string,
              closureVarsFn?: () => Record<string, unknown>
            ) => Function)
          | undefined;
        if (typeof useStepFn !== 'function') {
          throw new Error('Missing WORKFLOW_USE_STEP in realm');
        }
        const cv =
          node.closureVars !== undefined
            ? (decodeVal(node.closureVars) as Record<string, unknown>)
            : undefined;
        let fn = useStepFn(node.stepId, cv ? () => cv : undefined);
        const boundArgs =
          node.boundArgs !== undefined
            ? (decodeVal(node.boundArgs) as unknown[])
            : [];
        if (node.hasBoundThis || boundArgs.length > 0) {
          fn = fn.bind(
            node.hasBoundThis ? decodeVal(node.boundThis) : undefined,
            ...boundArgs
          );
        }
        instances[id] = fn;
      }
      return instances[id];
    }
    for (const id of deferredIds) {
      materializeDeferred(id);
    }
    // Re-populate containers so any references to deferred nodes get the real
    // hydrated instances, and restore final configurable/length/extensible flags.
    for (let i = 0; i < graph.nodes.length; i++) {
      const node = graph.nodes[i];
      if (node.kind === 'map') {
        const map = instances[i] as Map<unknown, unknown>;
        map.clear();
        for (const [k, v] of node.entries) {
          map.set(decodeVal(k), decodeVal(v));
        }
      } else if (node.kind === 'set') {
        const set = instances[i] as Set<unknown>;
        set.clear();
        for (const v of node.values) {
          set.add(decodeVal(v));
        }
      } else if (node.kind === 'error') {
        const err = instances[i] as Error & {
          cause?: unknown;
          errors?: unknown;
        };
        if (node.hasCause) {
          Object.defineProperty(err, 'cause', {
            value: decodeVal(node.cause),
            writable: true,
            enumerable: false,
            configurable: true,
          });
        }
        if (node.errorKind === 'AggregateError' && node.errors !== undefined) {
          Object.defineProperty(err, 'errors', {
            value: decodeVal(node.errors),
            writable: true,
            enumerable: false,
            configurable: true,
          });
        }
      }
      if ('props' in node) {
        const target = instances[i] as object;
        for (const prop of node.props) {
          const isDeferredRef =
            typeof prop.value === 'object' &&
            prop.value !== null &&
            '$r' in prop.value &&
            deferredIds.has(prop.value.$r);
          if (isDeferredRef || !prop.configurable) {
            const key =
              typeof prop.key === 'string' ? prop.key : decodeSymbol(prop.key);
            Object.defineProperty(target, key, {
              value: decodeVal(prop.value),
              writable: prop.writable,
              enumerable: prop.enumerable,
              configurable: prop.configurable,
            });
          }
        }
        if (node.kind === 'array' && !node.lengthWritable) {
          Object.defineProperty(target, 'length', { writable: false });
        }
      }
    }
    for (const target of freezeLater) Object.preventExtensions(target);
  }

  return decodeVal(graph.root);
}

export interface FrameEncodeTimings {
  validationMs: number;
  serializationMs: number;
}

export function encodeContinuationFrame(
  frame: ContinuationFrame,
  realm: typeof globalThis,
  timings?: FrameEncodeTimings,
  program?: ContinuationProgram
): Uint8Array | undefined {
  const start = timings ? performance.now() : 0;
  const graph = checkpointData(frame, realm);
  if (graph === NEEDS_RICH) {
    const rich = encodeRichGraph(frame, realm, program);
    const validated = timings ? performance.now() : 0;
    if (timings) timings.validationMs += validated - start;
    if (!rich) return;
    const encoded = serialize(rich);
    if (timings) timings.serializationMs += performance.now() - validated;
    return encoded;
  }
  const validated = timings ? performance.now() : 0;
  if (timings) timings.validationMs += validated - start;
  if (!graph) return;
  const encoded = serialize(graph);
  if (timings) timings.serializationMs += performance.now() - validated;
  return encoded;
}

function copyContinuationArgs(
  args: unknown[],
  realm: typeof globalThis,
  program?: ContinuationProgram
) {
  const graph = checkpointData(args, realm);
  if (graph === NEEDS_RICH) {
    const rich = encodeRichGraph(args, realm, program);
    if (rich) {
      return restoreRichGraph(
        deserialize(serialize(rich)) as SavedRichGraph,
        realm,
        program
      ) as unknown[];
    }
    return;
  }
  if (graph)
    return restoreData(deserialize(serialize(graph)), realm) as unknown[];
}

export function decodeContinuationFrame(
  encoded: Uint8Array,
  realm: typeof globalThis,
  program?: ContinuationProgram,
  reattach?: ContinuationReattachCallbacks
): ContinuationFrame {
  const decoded = deserialize(encoded) as SavedGraph | SavedRichGraph;
  if (
    decoded &&
    typeof decoded === 'object' &&
    '__rich' in decoded &&
    decoded.__rich
  ) {
    return restoreRichGraph(
      decoded,
      realm,
      program,
      reattach
    ) as ContinuationFrame;
  }
  return restoreData(decoded as SavedGraph, realm) as ContinuationFrame;
}

function restoreData(
  { data, guestObjects, shapes }: SavedGraph,
  realm: typeof globalThis
): unknown {
  // V8 already reconstructs references. Only visit objects that need
  // their guest prototype or unusual property descriptors restored.
  for (const [kind, objects] of guestObjects) {
    const prototype = realm[kind].prototype;
    for (const value of objects) Object.setPrototypeOf(value, prototype);
  }
  for (const [value, shape] of shapes) {
    if (shape.nullPrototype) Object.setPrototypeOf(value, null);
    for (const key of Object.keys(value)) Reflect.deleteProperty(value, key);
    Object.defineProperties(value, shape.properties);
    if (!shape.extensible) Object.preventExtensions(value);
  }
  return data;
}

export function bundleHash(code: string) {
  return createHash('sha256').update(code).digest('hex');
}

export function nodeContinuationStore(
  world: World,
  runId: string,
  encryptionKey: PayloadKey | undefined
) {
  const storage = world.experimental_snapshots;
  if (
    process.env.WORKFLOW_NODE_CONTINUATIONS !== '1' ||
    !storage ||
    (encryptionKey !== undefined && !isRunPayloadKeys(encryptionKey)) ||
    (!encryptionKey && process.env.WORKFLOW_SNAPSHOT_ALLOW_UNENCRYPTED !== '1')
  )
    return;

  return {
    async load(): Promise<NodeContinuation | undefined> {
      const saved = await storage.load(runId);
      if (!saved || saved.metadata.engineVersion !== codec) return;
      const bytes = await openSnapshot({
        runId,
        stored: saved.data,
        metadata: saved.metadata,
        encryptionKey,
      });
      if (bytes.byteLength > MAX_SNAPSHOT_PLAINTEXT_BYTES) return;
      return deserialize(bytes) as NodeContinuation;
    },
    async save(checkpoint: NodeContinuation) {
      const heap = serialize(checkpoint);
      if (heap.byteLength > MAX_SNAPSHOT_PLAINTEXT_BYTES) return;
      const metadata = {
        eventsCursor: checkpoint.eventsCursor ?? null,
        createdAt: new Date(),
        eventCount: checkpoint.prefixLength,
        engineVersion: codec,
      };
      const data = await sealSnapshot({
        runId,
        heap,
        metadata,
        encryptionKey,
        zstdLevel: 1,
      });
      await storage.save(runId, data, metadata);
      return data.byteLength;
    },
    async delete() {
      const saved = await storage.load(runId);
      if (saved?.metadata.engineVersion === codec) await storage.delete(runId);
    },
  };
}
