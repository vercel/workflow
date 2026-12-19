// Pinned VQS wire fixture. A receive leases the original message; only a
// receipt-bearing DELETE removes it. Tests can force early deliveries.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { buffer } from 'node:stream/consumers';
import { decode, encode } from 'cbor-x';
import { importKey } from '../../packages/core/dist/encryption.js';
import { dehydrateStepReturnValue } from '../../packages/core/dist/serialization.js';

const require = createRequire(
  new URL('../../packages/world-vercel/package.json', import.meta.url)
);
const { PollingQueueClient, BufferTransport } = require('@vercel/queue');
const topic = (queue) => queue.replace(/[^A-Za-z0-9_-]/g, '-');

export function queueFixture({
  deploymentId,
  backend,
  encrypted,
  keyForRun,
  spec,
}) {
  const messages = [];
  const keys = new Set();
  const renewals = new Map();
  let lostStep;
  const counts = {
    received: 0,
    acked: 0,
    handoffs: 0,
    redeliveries: 0,
    renewed: 0,
    coalesced: 0,
    background: 0,
    repaired_steps: 0,
  };
  let sequence = 0;

  function checkStep(mode, payload, key, headers) {
    assert.ok(key.startsWith(`${payload.stepId}:`));
    assert.equal(headers['x-vercel-workflow-step-id'], payload.stepId);
    if (mode === 'ts-background') {
      assert.ok(payload.stepCreatedEventId?.startsWith('evnt_'));
      assert.equal(payload.stepAttempt, undefined);
      if (payload.stepResent) {
        assert.equal(key, lostStep.key);
        assert.equal(payload.stepCreatedEventId, lostStep.event);
        assert.equal(payload.stepInput, undefined);
        assert.equal(headers['vqs-retention-seconds'], '86400');
        counts.repaired_steps++;
      } else if (++counts.background === 2) {
        // Acknowledge the TS send to the producer, then lose this message
        // before it reaches the queue. A redelivered wake must repair it.
        lostStep = { key, event: payload.stepCreatedEventId };
        return false;
      }
    } else {
      assert.equal(headers['vqs-retention-seconds'], '604800');
      assert.equal(payload.stepAttempt, 2);
      if (mode === 'lost-retry') assert.equal(payload.stepResent, true);
    }
    return true;
  }

  function checkTimer(timer, key) {
    assert.ok(key.startsWith(`wait:${timer.correlationId}:`));
    if (timer.resumeAtMs !== undefined) {
      assert.equal(typeof timer.resumeAtMs, 'number');
      assert.ok(timer.hopAtMs < timer.resumeAtMs);
    }
  }

  function add(mode, wrapped, headers) {
    const key = headers['vqs-idempotency-key'];
    if (key && keys.has(key)) return;
    const { payload, queueName } = wrapped;
    if (payload.stepId && !checkStep(mode, payload, key, headers)) return;
    if (key) keys.add(key);
    if (payload.waitContinuation) checkTimer(payload.waitContinuation, key);
    // Pinned VQS IDs are opaque, unlike the Local World's msg_ ULIDs.
    const id = `1A-${String(++sequence).padStart(32, '0')}`;
    messages.push({
      id,
      mode,
      topic: topic(queueName),
      wrapped,
      delivery: mode === 'ts-background' && !payload.stepId ? 1 : 0,
      handoffs: 0,
      receipt: null,
    });
    return id;
  }

  function alterStep(item, payload) {
    if (item.mode === 'ts-retry' || item.mode === 'ts-background') {
      payload.stepInput = { input: new Uint8Array([0, 1]) };
    }
    if (
      item.mode === 'ts-background' &&
      !payload.stepResent &&
      item.delivery === 1
    ) {
      payload.stepCreatedEventId = 'evnt_00000000000000000000000002';
    }
  }

  function body(item) {
    const { mode } = item;
    const value = structuredClone(item.wrapped);
    if (mode === 'wrong-deployment') value.deploymentId = 'dpl_other';
    if (mode === 'wrong-env') value.payload.runInput.environment = 'production';
    if (mode === 'wrong-topic') value.queueName += 'bad';
    if (mode === 'wrong-spec') value.payload.runInput.specVersion = 8;
    if (mode === 'wrong-region')
      value.payload.runId = `wrun_0${value.payload.runId.slice(6)}`;
    if (mode === 'poison-copy')
      value.payload.runInput.input = new Uint8Array([0, 1]);
    if (value.payload.stepId) alterStep(item, value.payload);
    return encode(value);
  }

  function receive(req, res, route, mode) {
    assert.equal(req.headers.accept, 'multipart/mixed');
    assert.equal(req.headers['vqs-max-messages'], '1');
    assert.equal(req.headers['vqs-visibility-timeout-seconds'], '30');
    const item = messages.find(
      (m) => m.topic === route && !m.receipt && m.mode === mode
    );
    if (!item) {
      res.writeHead(204);
      res.end();
      return;
    }
    item.delivery++;
    item.receipt = `private/lease-${item.id}+${item.delivery}=`;
    counts.received++;
    const now = Date.now();
    const ttl =
      (mode === 'rotate' && item.wrapped.payload.runInput) ||
      (mode === 'expiry' && item.wrapped.payload.stepId)
        ? 60000
        : 86400000;
    const bytes = body(item);
    const boundary = 'workflow-vqs-fixture';
    res.setHeader('content-type', `multipart/mixed; boundary="${boundary}"`);
    res.write(
      `--${boundary}\r\nContent-Type: application/cbor\r\nVqs-Message-Id: ${item.id}\r\n`
    );
    res.write(
      `Vqs-Receipt-Handle: ${item.receipt}\r\nVqs-Timestamp: ${new Date(now).toISOString()}\r\n`
    );
    res.write(
      `Vqs-Expires-At: ${new Date(now + ttl).toISOString()}\r\nVqs-Delivery-Count: ${item.delivery}\r\n`
    );
    res.write(
      `Vqs-Experimental-Handoff-Count: ${item.handoffs}\r\nContent-Length: ${bytes.length}\r\n\r\n`
    );
    res.write(bytes);
    res.end(`\r\n--${boundary}--\r\n`);
  }

  async function resume(item, reverse) {
    const rid = item.wrapped.payload.runId;
    const { data } = await backend.events.list({
      runId: rid,
      resolveData: 'all',
      specVersion: spec,
    });
    const hooks = data.filter((e) => e.eventType === 'hook_created');
    assert.equal(hooks.length, reverse ? 2 : 1);
    const key = encrypted ? await importKey(keyForRun(rid)) : undefined;
    for (const [i, hook] of hooks.reverse().entries()) {
      const payload = await dehydrateStepReturnValue(
        reverse ? 2 - i : 42,
        rid,
        key
      );
      await backend.events.create(
        rid,
        {
          eventType: 'hook_received',
          specVersion: spec,
          correlationId: hook.correlationId,
          eventData: {
            token: hook.eventData.token,
            payload,
            workflowName: item.wrapped.payload.runInput.workflowName,
          },
        },
        { inBand: false }
      );
    }
  }

  async function beforeOutcome(mode, id, type, count) {
    if (
      !mode.startsWith('hook-join-') ||
      count !== 1 ||
      !['step_completed', 'step_failed', 'step_retrying'].includes(type)
    )
      return;
    const item = messages.find(
      (m) =>
        m.mode === mode &&
        m.receipt &&
        m.wrapped.payload.runInput &&
        m.wrapped.payload.runId === id
    );
    if (!item || item.resumed) return;
    item.resumed = true;
    await resume(item, true);
  }

  async function coalesce(req, res, item) {
    if (item.coalesced) {
      assert.equal(
        req.headers['vqs-experimental-if-coalesced'],
        item.handoffs ? undefined : '2'
      );
      return false;
    }
    await resume(item, false);
    counts.coalesced++;
    item.coalesced = true;
    res.setHeader('vqs-error-code', 'concurrency_coalesced_pending');
    if (item.mode === 'coalesced')
      res.setHeader('vqs-experimental-coalesced', '2');
    res.writeHead(409);
    res.end(item.mode === 'coalesced' ? '{}' : '{"coalescedCount":2}');
    return true;
  }

  async function change(req, res, item) {
    const { visibilityTimeoutSeconds: seconds } = JSON.parse(
      (await buffer(req)).toString()
    );
    if (seconds === 30) {
      counts.renewed++;
      if (item.mode === 'lost-lease') {
        item.receipt = null;
        res.writeHead(409);
        res.end('private lease error');
      } else {
        res.writeHead(204);
        res.end();
      }
      renewals.get(item.mode)?.end('renewed');
      return;
    }
    if (seconds === 0) {
      assert.notEqual(item.mode, 'rotate', 'a near-expiry message must rotate');
      assert.equal(req.headers['vqs-experimental-handoff'], '1');
      item.handoffs++;
      counts.handoffs++;
    } else {
      assert.ok(seconds > 0 && seconds <= 900);
      if (item.mode === 'throttled') assert.equal(seconds, 121);
      assert.equal(req.headers['vqs-experimental-handoff'], undefined);
      counts.redeliveries++;
    }
    item.receipt = null;
    res.writeHead(204);
    res.end();
  }

  async function consume(req, res, path, mode) {
    assert.equal(req.headers['vqs-deployment-id'], deploymentId);
    assert.equal(req.headers['x-vercel-queue-region'], 'fra1');
    const [route, consumer, group, lease, handle] = path.slice(4);
    assert.equal(consumer, 'consumer');
    assert.equal(group, mode === 'namespaced' ? 'python' : 'default');
    if (req.method === 'POST') return receive(req, res, route, mode);
    assert.equal(lease, 'lease');
    const item = messages.find((m) => m.receipt === decodeURIComponent(handle));
    assert.ok(item, 'settlement of an expired receipt');
    assert.equal(item.topic, route);
    if (req.method === 'PATCH') return change(req, res, item);
    assert.equal(req.method, 'DELETE');
    if (mode.startsWith('coalesced') && (await coalesce(req, res, item)))
      return;
    if (mode === 'lost-ack' && item.delivery === 1) {
      item.receipt = null;
      return res.destroy();
    }
    messages.splice(messages.indexOf(item), 1);
    counts.acked++;
    res.writeHead(204);
    res.end();
  }

  function client(origin, mode) {
    return new PollingQueueClient({
      deploymentId,
      region: 'fra1',
      token: 'fixture-token',
      transport: new BufferTransport(),
      resolveBaseUrl: () =>
        new URL(`${origin}/${mode}/v1/workflow/queues-proxy`),
      headers: {
        'x-vercel-queue-region': 'fra1',
        'x-vercel-project-id': 'prj_fixture',
        'x-vercel-team-id': 'team_fixture',
        'x-vercel-environment': 'preview',
      },
    });
  }

  async function handoff(origin, runId) {
    // The real JS polling client reads the very same MIME stream, then
    // hands the receipt back for Rust to consume the original message.
    const queue = client(origin, 'producer');
    const item = messages.find((m) => m.wrapped.payload.runId === runId);
    let observed;
    await queue.receive(
      item.topic,
      'default',
      async (bytes, meta) => {
        observed = decode(bytes);
        assert.equal(meta.messageId, item.id);
        throw new Error('handoff');
      },
      {
        limit: 1,
        visibilityTimeoutSeconds: 30,
        retry: () => ({ afterSeconds: 0, experimental_handoff: true }),
      }
    );
    assert.equal(observed.payload.runId, runId);
    assert.equal(item.handoffs, 1);
    return item.id;
  }

  async function finishRetry(origin, runId, local) {
    const item = messages.find((m) => m.wrapped.payload.runId === runId);
    assert.equal(item.wrapped.payload.stepAttempt, 2);
    await client(origin, 'py-retry').receive(
      item.topic,
      'default',
      async (bytes) => {
        const { queueName, payload } = decode(bytes);
        assert.equal(payload.runId, runId);
        await local.queue(queueName, payload, {
          deploymentId,
          specVersion: spec,
        });
      },
      { limit: 1, visibilityTimeoutSeconds: 30 }
    );
    assert.ok(!messages.includes(item));
  }

  return {
    add,
    consume,
    handoff,
    finishRetry,
    beforeOutcome,
    counts,
    renewals,
  };
}
