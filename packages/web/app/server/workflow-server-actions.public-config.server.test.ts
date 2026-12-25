import { afterEach, describe, expect, it, vi } from 'vitest';
import { getPublicServerConfig } from './workflow-server-actions.server';

describe('getPublicServerConfig', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('redacts the celld secrets while exposing connection metadata', async () => {
    const publicEnv = {
      WORKFLOW_TARGET_WORLD: '@ewhauser/world-celld',
      CELLD_FLEET_URL: 'http://fleet.internal:8080',
      WORKFLOW_BASE_URL: 'https://workflow.example.com',
    };
    const secretEnv = {
      CELLD_WORLD_SECRET: 'world-secret-value',
      CELLD_CALLBACK_SECRET: 'callback-secret-value',
    };
    for (const [key, value] of Object.entries({ ...publicEnv, ...secretEnv })) {
      vi.stubEnv(key, value);
    }

    const config = await getPublicServerConfig();

    expect(config).toMatchObject({
      backendDisplayName: 'world-celld',
      backendId: '@ewhauser/world-celld',
      publicEnv,
    });
    expect([...config.sensitiveEnvKeys].sort()).toEqual(
      Object.keys(secretEnv).sort()
    );
    for (const value of Object.values(secretEnv)) {
      expect(JSON.stringify(config)).not.toContain(value);
    }
  });
});
