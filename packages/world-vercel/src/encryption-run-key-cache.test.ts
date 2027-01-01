import { MockAgent } from 'undici';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createGetEncryptionKeyForRun,
  deriveRunKey,
  RUN_KEY_CACHE_MAX_ENTRIES,
} from './encryption.js';
import { getVercelApiUrl } from './utils.js';

const ORIGIN = getVercelApiUrl();
const projectId = 'prj_cache';
const currentDeployment = 'dpl_current';
const otherDeployment = 'dpl_other';
const deploymentKey = new Uint8Array(32).map((_, i) => i);

/** The key the API returns for a run: a distinct 32 bytes per run id. */
function keyFor(runId: string): Buffer {
  return Buffer.from(
    new Uint8Array(32).map((_, i) => runId.charCodeAt(i % runId.length))
  );
}

/**
 * Mock the run-key endpoint for `deploymentId`, counting requests per run.
 * `respond` can override the reply for a given request.
 */
function mockRunKeyApi(
  deploymentId = otherDeployment,
  respond?: (
    runId: string,
    attempt: number
  ) =>
    | { statusCode: number; data: unknown; headers?: Record<string, string> }
    | undefined
) {
  const agent = new MockAgent();
  agent.disableNetConnect();
  const requests = new Map<string, number>();
  agent
    .get(ORIGIN)
    .intercept({
      path: (path) => path.startsWith(`/v1/workflow/run-key/${deploymentId}?`),
      method: 'GET',
    })
    .reply((opts) => {
      const runId = new URL(opts.path, ORIGIN).searchParams.get('runId') ?? '';
      const attempt = (requests.get(runId) ?? 0) + 1;
      requests.set(runId, attempt);
      const { statusCode, data, headers } = respond?.(runId, attempt) ?? {
        statusCode: 200,
        data: { key: keyFor(runId).toString('base64') },
      };
      return {
        statusCode,
        data,
        responseOptions: {
          headers: { 'content-type': 'application/json', ...headers },
        },
      };
    })
    .persist();
  const total = () => [...requests.values()].reduce((a, b) => a + b, 0);
  return { agent, requests, total };
}

function createGetKey(agent: MockAgent) {
  const getKey = createGetEncryptionKeyForRun(
    projectId,
    undefined,
    'tok',
    agent
  );
  if (!getKey) throw new Error('expected getEncryptionKeyForRun to exist');
  return getKey;
}

describe('createGetEncryptionKeyForRun cross-deployment key cache', () => {
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    savedEnv = {
      VERCEL: process.env.VERCEL,
      VERCEL_DEPLOYMENT_ID: process.env.VERCEL_DEPLOYMENT_ID,
      VERCEL_DEPLOYMENT_KEY: process.env.VERCEL_DEPLOYMENT_KEY,
    };
    process.env.VERCEL = '1';
    process.env.VERCEL_DEPLOYMENT_ID = currentDeployment;
    process.env.VERCEL_DEPLOYMENT_KEY =
      Buffer.from(deploymentKey).toString('base64');
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('fetches a run key once across sequential reads', async () => {
    const { agent, total } = mockRunKeyApi();
    const getKey = createGetKey(agent);

    for (let i = 0; i < 5; i++) {
      expect(
        await getKey('wrun_seq', { deploymentId: otherDeployment })
      ).toEqual(keyFor('wrun_seq'));
    }
    expect(total()).toBe(1);
  });

  it('shares one request between concurrent reads', async () => {
    const { agent, total } = mockRunKeyApi();
    const getKey = createGetKey(agent);

    const keys = await Promise.all(
      Array.from({ length: 5 }, () =>
        getKey('wrun_concurrent', { deploymentId: otherDeployment })
      )
    );
    for (const key of keys) expect(key).toEqual(keyFor('wrun_concurrent'));
    expect(total()).toBe(1);
  });

  it('caches by run object as well as by run id', async () => {
    const { agent, total } = mockRunKeyApi();
    const getKey = createGetKey(agent);

    await getKey('wrun_obj', { deploymentId: otherDeployment });
    await getKey({
      runId: 'wrun_obj',
      deploymentId: otherDeployment,
    } as Parameters<typeof getKey>[0]);
    expect(total()).toBe(1);
  });

  it('returns a copy, so mutating one key does not change the next read', async () => {
    const { agent } = mockRunKeyApi();
    const getKey = createGetKey(agent);

    const first = await getKey('wrun_copy', { deploymentId: otherDeployment });
    first?.fill(0);
    expect(
      await getKey('wrun_copy', { deploymentId: otherDeployment })
    ).toEqual(keyFor('wrun_copy'));
  });

  // A 429 from the run-key limiter is retried inside fetchRunKey (see
  // run-key-retry.ts), so the 429 that reaches the cache as a rejection is the
  // firewall's, which carries `x-vercel-mitigated`.
  const firewall429 = { 'x-vercel-mitigated': 'deny' };

  it.each([
    [429, firewall429],
    [403, undefined],
    [500, undefined],
  ])('does not cache a failed fetch (HTTP %i)', async (statusCode, headers) => {
    const { agent, requests } = mockRunKeyApi(
      otherDeployment,
      (_runId, attempt) =>
        attempt === 1
          ? { statusCode, data: { error: 'nope' }, headers }
          : undefined
    );
    const getKey = createGetKey(agent);

    await expect(
      getKey('wrun_fail', { deploymentId: otherDeployment })
    ).rejects.toMatchObject({ status: statusCode });
    expect(
      await getKey('wrun_fail', { deploymentId: otherDeployment })
    ).toEqual(keyFor('wrun_fail'));
    expect(
      await getKey('wrun_fail', { deploymentId: otherDeployment })
    ).toEqual(keyFor('wrun_fail'));
    expect(requests.get('wrun_fail')).toBe(2);
  });

  it('retries from inside the failed caller’s catch handler', async () => {
    const { agent, requests } = mockRunKeyApi(
      otherDeployment,
      (_runId, attempt) =>
        attempt === 1
          ? { statusCode: 429, data: {}, headers: firewall429 }
          : undefined
    );
    const getKey = createGetKey(agent);

    const key = await getKey('wrun_retry', {
      deploymentId: otherDeployment,
    }).catch(() => getKey('wrun_retry', { deploymentId: otherDeployment }));
    expect(key).toEqual(keyFor('wrun_retry'));
    expect(requests.get('wrun_retry')).toBe(2);
  });

  it('caches a deployment without a key', async () => {
    const { agent, total } = mockRunKeyApi(otherDeployment, () => ({
      statusCode: 200,
      data: { key: null },
    }));
    const getKey = createGetKey(agent);

    for (let i = 0; i < 3; i++) {
      expect(
        await getKey('wrun_nokey', { deploymentId: otherDeployment })
      ).toBeUndefined();
    }
    expect(total()).toBe(1);
  });

  it('keeps runs and deployments apart', async () => {
    const other = mockRunKeyApi();
    const third = 'dpl_third';
    other.agent
      .get(ORIGIN)
      .intercept({
        path: (path) => path.startsWith(`/v1/workflow/run-key/${third}?`),
        method: 'GET',
      })
      .reply(200, { key: keyFor('third').toString('base64') });
    const getKey = createGetKey(other.agent);

    expect(await getKey('wrun_a', { deploymentId: otherDeployment })).toEqual(
      keyFor('wrun_a')
    );
    expect(await getKey('wrun_b', { deploymentId: otherDeployment })).toEqual(
      keyFor('wrun_b')
    );
    expect(await getKey('wrun_a', { deploymentId: third })).toEqual(
      keyFor('third')
    );
    expect(other.total()).toBe(2);
  });

  it('does not share entries between World instances', async () => {
    const { agent, total } = mockRunKeyApi();

    await createGetKey(agent)('wrun_iso', { deploymentId: otherDeployment });
    await createGetKey(agent)('wrun_iso', { deploymentId: otherDeployment });
    expect(total()).toBe(2);
  });

  it('derives same-deployment keys locally without a request', async () => {
    const { agent, total } = mockRunKeyApi(currentDeployment);
    const getKey = createGetKey(agent);

    for (let i = 0; i < 5; i++) {
      expect(
        await getKey('wrun_local', { deploymentId: currentDeployment })
      ).toEqual(await deriveRunKey(deploymentKey, projectId, 'wrun_local'));
    }
    expect(total()).toBe(0);
  });

  it('evicts the least recently used run once full', async () => {
    const { agent, requests } = mockRunKeyApi();
    const getKey = createGetKey(agent);
    const runIds = Array.from(
      { length: RUN_KEY_CACHE_MAX_ENTRIES },
      (_, i) => `wrun_${i}`
    );
    for (const runId of runIds) {
      await getKey(runId, { deploymentId: otherDeployment });
    }

    // Reading the oldest entry makes it the most recently used, so the next
    // new run evicts the second oldest instead.
    const [oldest, secondOldest] = runIds;
    await getKey(oldest, { deploymentId: otherDeployment });
    await getKey('wrun_overflow', { deploymentId: otherDeployment });

    await getKey(oldest, { deploymentId: otherDeployment });
    expect(requests.get(oldest)).toBe(1);
    await getKey(secondOldest, { deploymentId: otherDeployment });
    expect(requests.get(secondOldest)).toBe(2);
  });
});
