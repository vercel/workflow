/**
 * The queue client's request deadline ends the caller's wait by itself. The
 * real `@vercel/queue` client, which calls global `fetch` with the dispatcher
 * it is given and nothing else, runs over the production wiring (the deadline
 * interceptor inside a RetryAgent) on top of a dispatcher that holds every
 * request the two ways an abort cannot end: never reaching a connection, and
 * on a connection whose abort does nothing.
 */
import { QueueClient } from '@vercel/queue';
import { Agent, type Dispatcher, RetryAgent } from 'undici';
import { afterEach, describe, expect, it } from 'vitest';
import { deadlineInterceptor } from './http-client.js';
import { getTransientTransportCode } from './http-core.js';
import { QUEUE_REQUEST_DEADLINE_CODE } from './queue-request-deadline.js';
import { queueSendRetryDelayMs } from './queue-send-retry.js';

const DEADLINE_MS = 200;

type Interceptor = (dispatch: Dispatcher['dispatch']) => Dispatcher['dispatch'];

/** Never hands the request to a connection: no `onRequestStart`, no controller. */
const heldInPool: Interceptor = () => () => true;

/** Puts the request on a "connection" that ignores abort and never answers. */
const heldOnConnection: Interceptor = () => (_opts, handler) => {
  let aborted = false;
  handler.onRequestStart?.(
    {
      get aborted() {
        return aborted;
      },
      paused: false,
      reason: null,
      // Inert: records the call and reports nothing back.
      abort() {
        aborted = true;
      },
      pause() {},
      resume() {},
    } as Dispatcher.DispatchController,
    {}
  );
  return true;
};

const agents: Agent[] = [];

/** The queue dispatcher's wiring (see createQueueDispatcher) over `hold`. */
function queueDispatcherOver(hold: Interceptor): RetryAgent {
  const agent = new Agent();
  agents.push(agent);
  return new RetryAgent(
    agent.compose(hold, deadlineInterceptor(DEADLINE_MS)),
    {}
  );
}

interface QueueApi {
  sendMessage(options: Record<string, unknown>): Promise<unknown>;
  acknowledgeMessage(options: Record<string, unknown>): Promise<unknown>;
  changeVisibility(options: Record<string, unknown>): Promise<unknown>;
}

function queueApi(dispatcher: unknown): QueueApi {
  const client = new QueueClient({
    region: 'iad1',
    token: 'test-token',
    deploymentId: 'dpl_test',
    resolveBaseUrl: () => new URL('http://127.0.0.1:8089'),
    dispatcher,
  } as ConstructorParameters<typeof QueueClient>[0]);
  return (client as unknown as Record<symbol, unknown>)[
    Symbol.for('@vercel/queue.apiClient')
  ] as QueueApi;
}

const MESSAGE = {
  queueName: 'topic',
  consumerGroup: 'group',
  messageId: 'msg_1',
  receiptHandle: 'handle',
};

const CALLS: [string, (api: QueueApi) => Promise<unknown>][] = [
  [
    'send',
    (api) =>
      api.sendMessage({
        queueName: 'topic',
        payload: { hello: 'world' },
        idempotencyKey: 'key_1',
      }),
  ],
  ['ack', (api) => api.acknowledgeMessage(MESSAGE)],
  [
    'changeVisibility',
    (api) => api.changeVisibility({ ...MESSAGE, visibilityTimeoutSeconds: 30 }),
  ],
];

afterEach(async () => {
  await Promise.all(agents.splice(0).map((agent) => agent.destroy()));
});

describe.each([
  ['held before it reaches a connection', heldInPool],
  ['on a connection that ignores the abort', heldOnConnection],
])('a queue request %s', (_label, hold) => {
  it.each(CALLS)('ends a %s at the deadline', async (_name, call) => {
    const api = queueApi(queueDispatcherOver(hold));
    const started = Date.now();
    const error = await Promise.race([
      call(api).then(
        () => 'resolved',
        (rejection: unknown) => rejection
      ),
      new Promise((resolve) =>
        setTimeout(() => resolve('still pending'), 5_000)
      ),
    ]);
    expect(error).not.toBe('still pending');
    expect(error).not.toBe('resolved');
    expect(Date.now() - started).toBeGreaterThanOrEqual(DEADLINE_MS - 20);
    // What the transport classifier and a send's retry policy key on.
    expect(getTransientTransportCode(error)).toBe(QUEUE_REQUEST_DEADLINE_CODE);
    expect(queueSendRetryDelayMs(error, 0)).toBeTypeOf('number');
  });
});

describe('a queue request that is answered', () => {
  it('is left alone once its response has ended', async () => {
    const calls: string[] = [];
    const answered: Interceptor = () => (_opts, handler) => {
      const controller = {
        aborted: false,
        paused: false,
        reason: null,
        abort: () => calls.push('abort'),
        pause() {},
        resume() {},
      } as unknown as Dispatcher.DispatchController;
      handler.onRequestStart?.(controller, {});
      handler.onResponseStart?.(controller, 204, {}, 'No Content');
      handler.onResponseEnd?.(controller, {});
      return true;
    };
    const api = queueApi(queueDispatcherOver(answered));
    await api.acknowledgeMessage(MESSAGE);
    await new Promise((resolve) => setTimeout(resolve, DEADLINE_MS + 50));
    expect(calls).toEqual([]);
  });
});
