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
  };
  return {
    mockWorld: world,
    createVercelWorldMock: vi.fn(() => world as unknown as World),
  };
});

vi.mock('@workflow/world-vercel', () => ({
  createWorld: createVercelWorldMock,
}));

import { action as rpcAction } from '../routes/api.rpc';
import {
  fetchHooks,
  fetchRuns,
  getEncryptionKeyForRun,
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

describe('fetchHooks', () => {
  const pageInfo = {
    currentLookbackDays: 7,
    maxLookbackDays: 30,
    currentWindowStart: new Date('2026-06-23T00:00:00.000Z'),
    maxWindowStart: new Date('2026-06-01T00:00:00.000Z'),
    upgradeAvailable: true,
  };
  const analyticsHook = {
    runId: 'wrun_1',
    hookId: 'hook_1',
    status: 'created',
    createdAt: new Date('2026-06-30T00:00:00.000Z'),
    updatedAt: new Date('2026-06-30T00:00:00.000Z'),
  };
  const world = mockWorld as unknown as Record<string, unknown>;
  let analyticsList: ReturnType<typeof vi.fn>;
  let storageList: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('WORKFLOW_TARGET_WORLD', 'vercel');
    vi.stubEnv('WORKFLOW_VERCEL_AUTH_TOKEN', 'server-auth-token');
    analyticsList = vi.fn().mockResolvedValue({
      data: [analyticsHook],
      cursor: 'next',
      hasMore: true,
      pageInfo,
    });
    storageList = vi.fn();
    world.analytics = { hooks: { list: analyticsList } };
    world.hooks = { list: storageList };
  });

  afterEach(() => {
    delete world.analytics;
    delete world.hooks;
    vi.unstubAllEnvs();
  });

  it("lists the project's hooks through analytics when no run is given", async () => {
    const result = await fetchHooks({}, { sortOrder: 'asc', limit: 20 });

    expect(analyticsList).toHaveBeenCalledWith({
      pagination: { cursor: undefined, limit: 20, sortOrder: 'asc' },
    });
    expect(storageList).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      success: true,
      data: {
        data: [{ hookId: 'hook_1' }],
        cursor: 'next',
        hasMore: true,
        pageInfo,
      },
    });
  });

  it("scopes the analytics listing to a run's hooks when one is given", async () => {
    await fetchHooks({}, { runId: 'wrun_1', cursor: 'c1' });

    expect(analyticsList).toHaveBeenCalledWith({
      runId: 'wrun_1',
      pagination: { cursor: 'c1', limit: 10, sortOrder: 'desc' },
    });
    expect(storageList).not.toHaveBeenCalled();
  });

  it('falls back to storage when the World has no analytics', async () => {
    delete world.analytics;
    storageList.mockResolvedValue({
      data: [{ ...analyticsHook, token: 'secret-token' }],
      cursor: null,
      hasMore: false,
    });

    const result = await fetchHooks({}, {});

    expect(storageList).toHaveBeenCalledWith({
      pagination: { cursor: undefined, limit: 10, sortOrder: 'desc' },
      resolveData: 'none',
    });
    expect(JSON.stringify(result)).not.toContain('secret-token');
  });
});
