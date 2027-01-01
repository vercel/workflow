import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueue } from './queue.js';

// Exercises the real `@vercel/queue` callback path (no module mock): when VQS
// delivers a non-inline CloudEvent for a message sent with `routing: 'follow'`
// (retries, large payloads, v1beta), `createQueueHandler` tries the pinned
// queue first (`Vqs-Routing: pin`), gets a 404, and retries once against the
// follow queue (`Vqs-Routing: follow`) so the handler runs and responds 200.
describe('createQueueHandler: follow-routing fallback on non-inline callbacks', () => {
  const b64 = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  const fakeOidcToken = `${b64({ alg: 'none' })}.${b64({
    exp: Math.floor(Date.now() / 1000) + 3600,
  })}.sig`;

  beforeEach(() => {
    vi.stubEnv('VERCEL_OIDC_TOKEN', fakeOidcToken);
    vi.stubEnv('VERCEL_DEPLOYMENT_ID', 'dpl_test');
    vi.stubEnv('VERCEL_REGION', 'iad1');
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const callbackRequest = () =>
    new Request('http://localhost/.well-known/workflow/v1/flow', {
      method: 'POST',
      headers: { 'content-type': 'application/cloudevents+json' },
      body: JSON.stringify({
        type: 'com.vercel.queue.v1beta',
        source: '/topic/__wkf_workflow_test/consumer/default',
        id: 'evt-follow-1',
        data: {
          queueName: '__wkf_workflow_test',
          consumerGroup: 'default',
          messageId: 'msg-follow-123',
        },
      }),
    });

  const multipartMessageResponse = (wrapper: object) => {
    const boundary = 'vqs-follow-boundary';
    const body = [
      `--${boundary}`,
      'Vqs-Message-Id: msg-follow-123',
      'Vqs-Delivery-Count: 1',
      'Vqs-Timestamp: 2026-01-01T00:00:00.000Z',
      'Vqs-Receipt-Handle: rh-follow-123',
      'Content-Type: application/json',
      '',
      JSON.stringify(wrapper),
      `--${boundary}--`,
      '',
    ].join('\r\n');
    return new Response(body, {
      status: 200,
      headers: {
        'content-type': `multipart/mixed; boundary=${boundary}`,
      },
    });
  };

  it('retries with Vqs-Routing: follow when the initial Vqs-Routing: pin claim returns 404', async () => {
    const wrapper = {
      payload: { runId: 'wrun_follow_cb' },
      queueName: '__wkf_workflow_test',
      deploymentId: 'dpl_old',
      routing: 'follow',
    };
    const seenRoutingHeaders: (string | null)[] = [];
    const fetchMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        if (url.includes('/id/msg-follow-123')) {
          const routing = headers.get('Vqs-Routing');
          seenRoutingHeaders.push(routing);
          if (routing === 'pin') {
            return new Response(JSON.stringify({ error: 'Not found' }), {
              status: 404,
            });
          }
          if (routing === 'follow') {
            return multipartMessageResponse(wrapper);
          }
        }
        if (url.includes('/lease/rh-follow-123') && init?.method === 'DELETE') {
          return new Response(null, { status: 200 });
        }
        throw new Error(`Unexpected fetch: ${init?.method ?? 'GET'} ${url}`);
      }
    );
    vi.stubGlobal('fetch', fetchMock);
    const handler = vi.fn(async () => undefined);

    const route = createQueue().createQueueHandler('__wkf_workflow_', handler);
    const response = await route(callbackRequest());

    expect(response.status).toBe(200);
    expect(seenRoutingHeaders).toEqual(['pin', 'follow']);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith(
      { runId: 'wrun_follow_cb' },
      expect.objectContaining({
        queueName: '__wkf_workflow_test',
        messageId: 'msg-follow-123',
        attempt: 1,
        deliveryCount: 1,
      })
    );
    expect(console.error).not.toHaveBeenCalled();
  });
});
