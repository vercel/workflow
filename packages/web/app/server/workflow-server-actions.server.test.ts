import type { Hook, World } from '@workflow/world';
import { decode, encode } from 'cbor-x';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { mockWorld, createVercelWorldMock } = vi.hoisted(() => {
  const world = {
    runs: {
      list: vi.fn(),
      get: vi.fn(),
    },
    getEncryptionKeyForRun: vi.fn(),
    cancellationJobs: { start: vi.fn(), get: vi.fn(), stream: vi.fn() },
  };
  return {
    mockWorld: world,
    createVercelWorldMock: vi.fn(() => world as unknown as World),
  };
});

vi.mock('@workflow/world-vercel', () => ({
  createWorld: createVercelWorldMock,
}));

import { loader as jobStream } from '../routes/api.cancellation-jobs.$jobId.stream';
import { action as rpcAction } from '../routes/api.rpc';
import {
  fetchRuns,
  getEncryptionKeyForRun,
  getPublicServerConfig,
  hookToListItem,
} from './workflow-server-actions.server';

describe('hookToListItem', () => {
  it('strips the secret token from runtime hook rows', () => {
    const hook: Hook = {
      hookId: 'hook-1',
      runId: 'run-1',
      token: 'secret-token',
      ownerId: 'owner-1',
      projectId: 'project-1',
      environment: 'production',
      createdAt: new Date('2026-06-30T00:00:00.000Z'),
      specVersion: 2,
    };

    const listItem = hookToListItem(hook);

    expect(listItem).toEqual({
      hookId: 'hook-1',
      runId: 'run-1',
      ownerId: 'owner-1',
      projectId: 'project-1',
      environment: 'production',
      createdAt: new Date('2026-06-30T00:00:00.000Z'),
      specVersion: 2,
    });
    expect('token' in listItem).toBe(false);
  });
});

describe('getWorldFromEnv (world-vercel worldEnv handling)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('WORKFLOW_TARGET_WORLD', 'vercel');
    vi.stubEnv('WORKFLOW_VERCEL_AUTH_TOKEN', 'server-auth-token');
    vi.stubEnv('WORKFLOW_VERCEL_API_URL', '');
    vi.stubEnv('WORKFLOW_VERCEL_ENV', 'preview');
    vi.stubEnv('WORKFLOW_VERCEL_PROJECT', 'prj_server');
    vi.stubEnv('WORKFLOW_VERCEL_PROJECT_NAME', 'server-app');
    vi.stubEnv('WORKFLOW_VERCEL_TEAM', 'team_server');

    mockWorld.runs.list.mockResolvedValue({
      data: [],
      cursor: null,
      hasMore: false,
    });
    mockWorld.runs.get.mockResolvedValue({
      runId: 'wrun_1',
      deploymentId: 'dpl_1',
    });
    mockWorld.getEncryptionKeyForRun.mockResolvedValue(new Uint8Array(32));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('deferred cancellation', () => {
    const input = {
      workflowName: 'workflow//./orders//submit',
      idempotencyKey: 'e04a56ef-6bf0-494b-9bb2-5b0ad67e1028',
      target: 'preview (team_server/prj_server)',
    };
    const jobId = 'wrun_01K4BZQ5T2J8HXFM6WD3PNAVCE';
    const initial = {
      jobId,
      status: 'pending',
      sequence: 0,
      total: null,
      processed: 0,
      cancelled: 0,
      alreadyCancelled: 0,
      notCancellable: 0,
      notFound: 0,
      failed: 0,
      truncated: false,
    };
    const done = {
      ...initial,
      status: 'completed',
      sequence: 1,
      processed: 9000,
      total: 9000,
      cancelled: 9000,
    };
    const jobs = mockWorld.cancellationJobs;
    const submit = async (params: unknown, access = 'write') => {
      const request = new Request('http://localhost/api/rpc', {
        method: 'POST',
        headers: { 'Content-Type': 'application/cbor' },
        body: new Uint8Array(
          encode({ method: 'startCancellationJob', params })
        ),
      });
      const response = await rpcAction({
        request,
        params: {},
        context: { auth: { mode: 'local', access } },
      } as Parameters<typeof rpcAction>[0]);
      return {
        status: response.status,
        result: decode(new Uint8Array(await response.arrayBuffer())),
      };
    };
    const read = (id: string, signal?: AbortSignal) =>
      jobStream({
        request: new Request(
          `http://localhost/api/cancellation-jobs/${id}/stream`,
          { signal }
        ),
        params: { jobId: id },
        context: { auth: { mode: 'local', access: 'read' } },
      } as Parameters<typeof jobStream>[0]);

    it('requires write access, forwards only the confirmed name and submission key, and never enumerates runs', async () => {
      expect(
        (await getPublicServerConfig()).displayInfo?.[
          'vercel.cancellationTarget'
        ]
      ).toBe(input.target);
      expect((await submit(input, 'read')).status).toBe(403);
      expect(createVercelWorldMock).not.toHaveBeenCalled();
      jobs.start.mockResolvedValue(initial);
      expect((await submit(input)).result).toEqual({
        success: true,
        data: jobId,
      });
      expect(jobs.start).toHaveBeenCalledExactlyOnceWith({
        workflowName: input.workflowName,
        idempotencyKey: input.idempotencyKey,
        cancelReason: 'Cancelled via Workflow Web UI',
      });
      expect(mockWorld.runs.list).not.toHaveBeenCalled();
      expect(jobs.get).not.toHaveBeenCalled();
    });

    it.each([
      { target: 'production (team_server/prj_server)' },
      { target: undefined },
      { status: 'running' },
      { runIds: [jobId] },
      { limit: 10 },
      { worldEnv: { WORKFLOW_VERCEL_ENV: 'production' } },
      { attributes: { team: 'x' } },
      { workflowName: '  ' },
      { workflowName: 'x'.repeat(256) },
      { idempotencyKey: null },
    ])('refuses ambiguous targets and unsupported filters before creating a World (#%#)', async (change) => {
      expect((await submit({ ...input, ...change })).result.success).toBe(
        false
      );
      expect(createVercelWorldMock).not.toHaveBeenCalled();
    });

    it('does not create jobs on local or unknown targets', async () => {
      vi.stubEnv('WORKFLOW_TARGET_WORLD', 'local');
      expect((await submit(input)).result.success).toBe(false);
      expect((await read(jobId)).status).toBe(404);
      vi.stubEnv('WORKFLOW_TARGET_WORLD', 'vercel');
      vi.stubEnv('WORKFLOW_VERCEL_TEAM', '');
      expect(
        (await getPublicServerConfig()).displayInfo?.[
          'vercel.cancellationTarget'
        ]
      ).toBeUndefined();
      expect(jobs.start).not.toHaveBeenCalled();
    });

    it('confirms the deployment target, not production, with deployment authentication', async () => {
      vi.stubEnv('WORKFLOW_VERCEL_TEAM', '');
      vi.stubEnv('WORKFLOW_VERCEL_PROJECT', '');
      vi.stubEnv('WORKFLOW_VERCEL_AUTH_TOKEN', '');
      vi.stubEnv('VERCEL_DEPLOYMENT_ID', 'dpl_example');
      vi.stubEnv('VERCEL_TARGET_ENV', 'staging');
      const config = await getPublicServerConfig();
      expect(config.displayInfo?.['vercel.cancellationTarget']).toBe('staging');
      expect(config.publicEnv.WORKFLOW_VERCEL_ENV).toBe('staging');
    });

    it('serves the current snapshot then live updates as a read without resubmitting', async () => {
      jobs.get.mockResolvedValue(initial);
      jobs.stream.mockImplementation(async function* () {
        yield done;
      });
      const response = await read(jobId);
      expect(response.headers.get('content-type')).toBe('text/event-stream');
      expect(response.headers.get('cache-control')).toContain('no-store');
      expect(await response.text()).toEqual(
        [initial, done]
          .map((row) => `data: ${JSON.stringify(row)}\n\n`)
          .join('')
      );
      expect(jobs.stream).toHaveBeenCalledExactlyOnceWith(
        jobId,
        expect.objectContaining({ after: 0 })
      );
      expect(jobs.start).not.toHaveBeenCalled();
    });

    it('releases the SDK stream when the browser disconnects', async () => {
      const aborted = vi.fn();
      jobs.get.mockResolvedValue(initial);
      jobs.stream.mockImplementation(async function* (
        _: string,
        { signal }: { signal: AbortSignal }
      ) {
        signal.addEventListener('abort', aborted);
        yield { ...initial, sequence: 1, status: 'running' };
      });
      const response = await read(jobId);
      const reader = response.body?.getReader();
      await reader?.read();
      await reader?.read();
      await reader?.cancel();
      await vi.waitFor(() => expect(aborted).toHaveBeenCalledTimes(1));
    });

    it('returns a terminal status without opening a stream and rejects invalid IDs', async () => {
      jobs.get.mockResolvedValue(done);
      expect((await read('invalid')).status).toBe(400);
      expect(jobs.get).not.toHaveBeenCalled();
      expect(await (await read(jobId)).text()).toContain('completed');
      expect(jobs.stream).not.toHaveBeenCalled();
    });
  });

  it('ignores worldEnv overrides when caller does not supply WORKFLOW_VERCEL_AUTH_TOKEN', async () => {
    await fetchRuns(
      {
        WORKFLOW_VERCEL_ENV: 'production',
        WORKFLOW_VERCEL_PROJECT: 'prj_other',
        WORKFLOW_VERCEL_PROJECT_NAME: 'other-app',
        WORKFLOW_VERCEL_TEAM: 'team_other',
      },
      {}
    );

    expect(createVercelWorldMock).toHaveBeenCalledTimes(1);
    expect(createVercelWorldMock).toHaveBeenCalledWith({
      token: 'server-auth-token',
      vercelApiUrl: undefined,
      projectConfig: {
        environment: 'preview',
        projectId: 'prj_server',
        projectName: 'server-app',
        teamId: 'team_server',
      },
    });
  });

  it('ignores worldEnv overrides for /api/rpc getEncryptionKeyForRun calls without a caller token', async () => {
    const request = new Request('http://localhost/api/rpc', {
      method: 'POST',
      headers: { 'Content-Type': 'application/cbor' },
      body: new Uint8Array(
        encode({
          method: 'getEncryptionKeyForRun',
          params: {
            runId: 'wrun_1',
            worldEnv: {
              WORKFLOW_VERCEL_ENV: 'production',
              WORKFLOW_VERCEL_PROJECT: 'prj_other',
              WORKFLOW_VERCEL_PROJECT_NAME: 'other-app',
              WORKFLOW_VERCEL_TEAM: 'team_other',
            },
          },
        })
      ),
    });

    const response = await rpcAction({
      request,
      params: {},
      context: {
        auth: {
          mode: 'jwt',
          access: 'read',
          subject: 'readonly-user',
        },
      },
    } as Parameters<typeof rpcAction>[0]);

    expect(response.status).toBe(200);
    const decoded = decode(new Uint8Array(await response.arrayBuffer()));
    expect(decoded).toMatchObject({ success: true });
    expect(createVercelWorldMock).toHaveBeenCalledWith({
      token: 'server-auth-token',
      vercelApiUrl: undefined,
      projectConfig: {
        environment: 'preview',
        projectId: 'prj_server',
        projectName: 'server-app',
        teamId: 'team_server',
      },
    });
  });

  it('ignores worldEnv when server authenticates through WORKFLOW_VERCEL_API_URL proxy', async () => {
    vi.stubEnv('WORKFLOW_VERCEL_AUTH_TOKEN', '');
    vi.stubEnv('WORKFLOW_VERCEL_API_URL', 'http://127.0.0.1:4321');

    await getEncryptionKeyForRun(
      {
        WORKFLOW_VERCEL_ENV: 'production',
        WORKFLOW_VERCEL_PROJECT: 'prj_other',
        WORKFLOW_VERCEL_TEAM: 'team_other',
      },
      'wrun_1'
    );

    expect(createVercelWorldMock).toHaveBeenCalledWith({
      token: undefined,
      vercelApiUrl: 'http://127.0.0.1:4321',
      projectConfig: {
        environment: 'preview',
        projectId: 'prj_server',
        projectName: 'server-app',
        teamId: 'team_server',
      },
    });
  });

  it.each([
    ['empty string token', { WORKFLOW_VERCEL_AUTH_TOKEN: '' }],
    ['whitespace-only token', { WORKFLOW_VERCEL_AUTH_TOKEN: '   \t\n ' }],
    ['boolean token', { WORKFLOW_VERCEL_AUTH_TOKEN: true }],
    ['numeric token', { WORKFLOW_VERCEL_AUTH_TOKEN: 123 }],
    ['object token', { WORKFLOW_VERCEL_AUTH_TOKEN: {} }],
  ])('ignores worldEnv when caller provides an invalid %s', async (_label, tokenEnv) => {
    await fetchRuns(
      {
        ...(tokenEnv as Record<string, any>),
        WORKFLOW_VERCEL_ENV: 'production',
        WORKFLOW_VERCEL_PROJECT: 'prj_other',
        WORKFLOW_VERCEL_PROJECT_NAME: 'other-app',
        WORKFLOW_VERCEL_TEAM: 'team_other',
      },
      {}
    );

    expect(createVercelWorldMock).toHaveBeenCalledWith({
      token: 'server-auth-token',
      vercelApiUrl: undefined,
      projectConfig: {
        environment: 'preview',
        projectId: 'prj_server',
        projectName: 'server-app',
        teamId: 'team_server',
      },
    });
  });

  it('ignores inherited prototype properties on worldEnv', async () => {
    const protoEnv = Object.create({
      WORKFLOW_VERCEL_AUTH_TOKEN: 'inherited-token',
    });
    protoEnv.WORKFLOW_VERCEL_PROJECT = 'prj_other';
    protoEnv.WORKFLOW_VERCEL_TEAM = 'team_other';

    await fetchRuns(protoEnv, {});

    expect(createVercelWorldMock).toHaveBeenCalledWith({
      token: 'server-auth-token',
      vercelApiUrl: undefined,
      projectConfig: {
        environment: 'preview',
        projectId: 'prj_server',
        projectName: 'server-app',
        teamId: 'team_server',
      },
    });
  });

  it('applies caller worldEnv when caller also supplies WORKFLOW_VERCEL_AUTH_TOKEN and never uses server CLI proxy', async () => {
    vi.stubEnv('WORKFLOW_VERCEL_API_URL', 'http://127.0.0.1:4321');

    await fetchRuns(
      {
        WORKFLOW_VERCEL_AUTH_TOKEN: 'caller-token',
        WORKFLOW_VERCEL_ENV: 'production',
        WORKFLOW_VERCEL_PROJECT: 'prj_caller',
        WORKFLOW_VERCEL_PROJECT_NAME: 'caller-app',
        WORKFLOW_VERCEL_TEAM: 'team_caller',
      },
      {}
    );

    expect(createVercelWorldMock).toHaveBeenCalledWith({
      token: 'caller-token',
      vercelApiUrl: undefined,
      projectConfig: {
        environment: 'production',
        projectId: 'prj_caller',
        projectName: 'caller-app',
        teamId: 'team_caller',
      },
    });
  });

  it('uses caller token with server projectConfig fallback when caller omits optional target fields', async () => {
    await fetchRuns(
      {
        WORKFLOW_VERCEL_AUTH_TOKEN: 'caller-token',
        WORKFLOW_VERCEL_ENV: 'staging',
      },
      {}
    );

    expect(createVercelWorldMock).toHaveBeenCalledWith({
      token: 'caller-token',
      vercelApiUrl: undefined,
      projectConfig: {
        environment: 'staging',
        projectId: 'prj_server',
        projectName: 'server-app',
        teamId: 'team_server',
      },
    });
  });
});
