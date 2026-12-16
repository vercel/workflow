import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CredentialsStore,
  setLoadKeyringModuleForTesting,
} from '@vercel/cli-auth/credentials-store.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The token endpoint is the only part replaced: credentials are read and
// written by the real `@vercel/cli-auth` store, in a temporary data directory.
const { refreshToken } = vi.hoisted(() => ({ refreshToken: vi.fn() }));
vi.mock('@vercel/cli-auth/oauth.js', () => ({
  OAuth: () => ({ init: async () => ({ refreshToken }) }),
}));

/** An in-memory stand-in for the OS keyring. */
const keyring = new Map<string, string>();
class FakeKeyringEntry {
  readonly #key: string;
  constructor(service: string, account: string) {
    this.#key = `${service}/${account}`;
  }
  getPassword(): string | null {
    return keyring.get(this.#key) ?? null;
  }
  setPassword(password: string): void {
    keyring.set(this.#key, password);
  }
  deleteCredential(): boolean {
    return keyring.delete(this.#key);
  }
}

const nowInSeconds = () => Math.floor(Date.now() / 1000);

const SAVED_BY_VERCEL_CLI = {
  '// Note': 'This is your Vercel credentials file. DO NOT SHARE!',
  '// Docs':
    'https://vercel.com/docs/project-configuration#global-configuration/auth-json',
  userId: 'user_123',
  cachedUser: { id: 'user_123', username: 'someone' },
};

describe('getAuthToken', () => {
  const originalEnv = process.env;
  let dataHome: string;
  /** The Vercel CLI's global directory, where it keeps `auth.json`. */
  let vercelDir: string;
  let authFile: string;

  function saveLogin(credentials: Record<string, unknown>): void {
    writeFileSync(authFile, JSON.stringify(credentials, null, 2));
  }

  function savedLogin(): Record<string, unknown> {
    return JSON.parse(readFileSync(authFile, 'utf8'));
  }

  /** Everything the last `getAuthToken()` logged, at any level. */
  let logged = '';
  /** What the last `getAuthToken()` logged as warnings, which users see. */
  let warnings: string[] = [];

  /** `auth.ts` is loaded after the environment points at the temp directory. */
  async function getAuthToken(): Promise<string | null> {
    vi.resetModules();
    const { logger } = await import('../config/log.js');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const debug = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    const auth = await import('./auth.js');
    const token = await auth.getAuthToken();
    warnings = warn.mock.calls.map((args) => args.join(' '));
    logged = [...warn.mock.calls, ...debug.mock.calls]
      .map((args) => args.map(String).join(' '))
      .join('\n');
    return token;
  }

  beforeEach(() => {
    dataHome = mkdtempSync(join(tmpdir(), 'workflow-cli-auth-'));
    vercelDir = join(dataHome, 'com.vercel.cli');
    mkdirSync(vercelDir);
    authFile = join(vercelDir, 'auth.json');
    // The home directory too: with no Vercel CLI directory, the lookup falls
    // back to legacy ones under it.
    process.env = {
      ...originalEnv,
      XDG_DATA_HOME: dataHome,
      HOME: dataHome,
      USERPROFILE: dataHome,
    };
    delete process.env.VERCEL_TOKEN_STORAGE;
    delete process.env.VERCEL_TEST_KEYRING_UNAVAILABLE;
    keyring.clear();
    setLoadKeyringModuleForTesting(() => ({ Entry: FakeKeyringEntry }));
    refreshToken.mockReset();
  });

  afterEach(() => {
    process.env = originalEnv;
    setLoadKeyringModuleForTesting();
    rmSync(dataHome, { recursive: true, force: true });
  });

  describe('with a login the Vercel CLI saved in auth.json', () => {
    it('returns a token that has not expired', async () => {
      saveLogin({
        ...SAVED_BY_VERCEL_CLI,
        token: 'valid-token',
        refreshToken: 'refresh-token',
        expiresAt: nowInSeconds() + 3600,
      });
      const before = readFileSync(authFile, 'utf8');

      expect(await getAuthToken()).toBe('valid-token');
      expect(refreshToken).not.toHaveBeenCalled();
      expect(readFileSync(authFile, 'utf8')).toBe(before);
    });

    it('returns a token with no expiry, as a legacy login has', async () => {
      saveLogin({ token: 'legacy-token' });

      expect(await getAuthToken()).toBe('legacy-token');
      expect(refreshToken).not.toHaveBeenCalled();
    });

    it('refreshes an expired token and saves it without dropping the other fields', async () => {
      saveLogin({
        ...SAVED_BY_VERCEL_CLI,
        token: 'expired-token',
        refreshToken: 'old-refresh-token',
        expiresAt: nowInSeconds() - 60,
      });
      refreshToken.mockResolvedValue({
        access_token: 'new-token',
        refresh_token: 'new-refresh-token',
        expires_in: 3600,
      });

      expect(await getAuthToken()).toBe('new-token');
      expect(refreshToken).toHaveBeenCalledExactlyOnceWith('old-refresh-token');

      const { expiresAt, ...rest } = savedLogin();
      expect(rest).toEqual({
        ...SAVED_BY_VERCEL_CLI,
        token: 'new-token',
        refreshToken: 'new-refresh-token',
      });
      expect(expiresAt).toBeGreaterThan(nowInSeconds() + 3500);
      expect(expiresAt).toBeLessThanOrEqual(nowInSeconds() + 3600);
      if (process.platform !== 'win32') {
        expect(statSync(authFile).mode & 0o777).toBe(0o600);
      }
    });

    it('keeps a field written by a Vercel CLI newer than this one knows', async () => {
      saveLogin({
        token: 'expired-token',
        refreshToken: 'old-refresh-token',
        expiresAt: nowInSeconds() - 60,
        addedByANewerVercelCli: { enabled: true },
      });
      refreshToken.mockResolvedValue({
        access_token: 'new-token',
        expires_in: 3600,
      });

      expect(await getAuthToken()).toBe('new-token');
      expect(savedLogin()).toMatchObject({
        token: 'new-token',
        addedByANewerVercelCli: { enabled: true },
      });
    });

    it('refreshes with the real OS keyring module, whatever this machine has', async () => {
      // No stand-in: saving to auth.json also clears a keyring copy of the
      // login, which has to finish (and not fail the save) on a machine with
      // no keyring service, as a CI runner or a container is.
      setLoadKeyringModuleForTesting();
      saveLogin({
        token: 'expired-token',
        refreshToken: 'old-refresh-token',
        expiresAt: nowInSeconds() - 60,
      });
      refreshToken.mockResolvedValue({
        access_token: 'new-token',
        expires_in: 3600,
      });

      expect(await getAuthToken()).toBe('new-token');
      expect(savedLogin()).toMatchObject({ token: 'new-token' });
    });

    it('keeps the refresh token when the token endpoint returns no new one', async () => {
      saveLogin({
        token: 'expired-token',
        refreshToken: 'old-refresh-token',
        expiresAt: nowInSeconds() - 60,
      });
      refreshToken.mockResolvedValue({
        access_token: 'new-token',
        expires_in: 3600,
      });

      expect(await getAuthToken()).toBe('new-token');
      expect(savedLogin()).toMatchObject({
        token: 'new-token',
        refreshToken: 'old-refresh-token',
      });
    });

    it('returns null and leaves auth.json alone when the refresh fails', async () => {
      saveLogin({
        ...SAVED_BY_VERCEL_CLI,
        token: 'expired-token',
        refreshToken: 'revoked-refresh-token',
        expiresAt: nowInSeconds() - 60,
      });
      const before = readFileSync(authFile, 'utf8');
      refreshToken.mockRejectedValue(new Error('invalid_grant'));

      expect(await getAuthToken()).toBeNull();
      expect(readFileSync(authFile, 'utf8')).toBe(before);
    });

    it('returns null for an expired token with no refresh token', async () => {
      saveLogin({ token: 'expired-token', expiresAt: nowInSeconds() - 60 });

      expect(await getAuthToken()).toBeNull();
      expect(refreshToken).not.toHaveBeenCalled();
    });

    it('still works when the OS keyring is unavailable', async () => {
      process.env.VERCEL_TEST_KEYRING_UNAVAILABLE = '1';
      saveLogin({
        token: 'expired-token',
        refreshToken: 'old-refresh-token',
        expiresAt: nowInSeconds() - 60,
      });
      refreshToken.mockResolvedValue({
        access_token: 'new-token',
        expires_in: 3600,
      });

      expect(await getAuthToken()).toBe('new-token');
      expect(savedLogin()).toMatchObject({ token: 'new-token' });
    });
  });

  describe('without a usable login', () => {
    it('returns null when the Vercel CLI has never logged in', async () => {
      expect(await getAuthToken()).toBeNull();
      expect(warnings).toEqual([]);
    });

    it('returns null and creates nothing when the Vercel CLI has never run', async () => {
      rmSync(vercelDir, { recursive: true });

      expect(await getAuthToken()).toBeNull();
      expect(warnings).toEqual([]);
      expect(existsSync(vercelDir)).toBe(false);
    });

    it('returns null when auth.json has no token', async () => {
      saveLogin(SAVED_BY_VERCEL_CLI);

      expect(await getAuthToken()).toBeNull();
    });

    it('returns null for a DPoP login, which the Vercel CLI saves apart from auth.json', async () => {
      writeFileSync(
        join(vercelDir, 'credentials.json'),
        JSON.stringify({ token: 'dpop-bound-token' })
      );

      expect(await getAuthToken()).toBeNull();
    });

    it('says auth.json is not valid JSON without quoting it', async () => {
      writeFileSync(authFile, '{ "token": "secret-token-text');

      expect(await getAuthToken()).toBeNull();
      expect(warnings).toEqual([
        'Could not read the Vercel CLI login: it is not valid JSON',
      ]);
      expect(logged).not.toContain('secret-token-text');
    });

    it('names the field of auth.json it cannot read, without its value', async () => {
      saveLogin({
        token: 'secret-token-text',
        expiresAt: 'tomorrow',
        cachedUser: { id: 'user_123' },
      });

      expect(await getAuthToken()).toBeNull();
      expect(warnings).toEqual([
        'Could not read the Vercel CLI login: unexpected value for `cachedUser.username`, `expiresAt`',
      ]);
      expect(logged).not.toContain('secret-token-text');
      expect(logged).not.toContain('tomorrow');
    });
  });

  describe('with the login in the OS keyring', () => {
    /** Save a login the way the Vercel CLI does with `credStorage: "keyring"`. */
    function saveLoginInKeyring(credentials: Record<string, unknown>): void {
      CredentialsStore(vercelDir, { credStorage: 'keyring' }).update(
        credentials
      );
      expect(existsSync(authFile)).toBe(false);
    }

    it('reads it when config.json sets credStorage to keyring', async () => {
      writeFileSync(
        join(vercelDir, 'config.json'),
        JSON.stringify({ credStorage: 'keyring' })
      );
      saveLoginInKeyring({
        token: 'keyring-token',
        expiresAt: nowInSeconds() + 3600,
      });

      expect(await getAuthToken()).toBe('keyring-token');
    });

    it('reads it when VERCEL_TOKEN_STORAGE is keyring', async () => {
      process.env.VERCEL_TOKEN_STORAGE = 'keyring';
      saveLoginInKeyring({ token: 'keyring-token' });

      expect(await getAuthToken()).toBe('keyring-token');
    });

    it('saves a refreshed token back to the keyring, not to auth.json', async () => {
      process.env.VERCEL_TOKEN_STORAGE = 'keyring';
      saveLoginInKeyring({
        ...SAVED_BY_VERCEL_CLI,
        token: 'expired-token',
        refreshToken: 'old-refresh-token',
        expiresAt: nowInSeconds() - 60,
      });
      refreshToken.mockResolvedValue({
        access_token: 'new-token',
        refresh_token: 'new-refresh-token',
        expires_in: 3600,
      });

      expect(await getAuthToken()).toBe('new-token');
      expect(existsSync(authFile)).toBe(false);
      expect(
        CredentialsStore(vercelDir, { credStorage: 'keyring' }).get()
      ).toMatchObject({
        ...SAVED_BY_VERCEL_CLI,
        token: 'new-token',
        refreshToken: 'new-refresh-token',
      });
    });

    it('says the keyring is unavailable when it is', async () => {
      process.env.VERCEL_TOKEN_STORAGE = 'keyring';
      saveLoginInKeyring({ token: 'keyring-token' });
      process.env.VERCEL_TEST_KEYRING_UNAVAILABLE = '1';

      expect(await getAuthToken()).toBeNull();
      expect(warnings).toEqual([
        'Could not read the Vercel CLI login: OS keyring support is unavailable. Set `credStorage` to `auto` or `file` to store credentials in auth.json instead.',
      ]);
    });

    it('moves a login from auth.json into the keyring when that is the setting, as the Vercel CLI does', async () => {
      process.env.VERCEL_TOKEN_STORAGE = 'keyring';
      saveLogin({ token: 'file-token' });

      expect(await getAuthToken()).toBe('file-token');
      expect(existsSync(authFile)).toBe(false);
      expect(keyring.size).toBe(1);
    });

    it('moves a login from the keyring into auth.json when the setting is file, as the Vercel CLI does', async () => {
      saveLoginInKeyring({ token: 'keyring-token' });

      expect(await getAuthToken()).toBe('keyring-token');
      expect(savedLogin()).toEqual({ token: 'keyring-token' });
      expect(keyring.size).toBe(0);
    });

    it('with the auto setting, reads auth.json and saves a refreshed token to the keyring', async () => {
      process.env.VERCEL_TOKEN_STORAGE = 'auto';
      saveLogin({
        token: 'expired-token',
        refreshToken: 'old-refresh-token',
        expiresAt: nowInSeconds() - 60,
      });
      refreshToken.mockResolvedValue({
        access_token: 'new-token',
        expires_in: 3600,
      });

      expect(await getAuthToken()).toBe('new-token');
      expect(existsSync(authFile)).toBe(false);
      expect(
        CredentialsStore(vercelDir, { credStorage: 'keyring' }).get()
      ).toMatchObject({ token: 'new-token' });
    });
  });

  describe('with a storage setting it cannot use', () => {
    // Only auth.json is used, as it was before the Vercel CLI had a storage
    // setting, and the keyring is left alone.
    it.each([
      ['an unknown VERCEL_TOKEN_STORAGE', 'vault', undefined],
      [
        'an unknown credStorage in config.json',
        undefined,
        '{"credStorage":"vault"}',
      ],
      ['a config.json that is not valid JSON', undefined, '{ "credStorage": '],
      [
        'a config.json with another setting of the wrong type',
        undefined,
        '{"credStorage":"keyring","telemetry":"off"}',
      ],
    ])('reads auth.json for %s', async (_, env, config) => {
      if (env) process.env.VERCEL_TOKEN_STORAGE = env;
      if (config) writeFileSync(join(vercelDir, 'config.json'), config);
      saveLogin({ token: 'valid-token' });

      expect(await getAuthToken()).toBe('valid-token');
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(
        /^Could not read the Vercel CLI credential storage setting \(.+\)\. Reading auth\.json only\.$/
      );
    });

    it.each([
      ['VERCEL_TOKEN_STORAGE with the wrong case', 'Keyring', undefined],
      [
        'a config.json with another setting of the wrong type',
        undefined,
        '{"credStorage":"keyring","telemetry":"off"}',
      ],
    ])('leaves a keyring login in the keyring for %s', async (_, env, config) => {
      CredentialsStore(vercelDir, { credStorage: 'keyring' }).update({
        token: 'keyring-token',
      });
      if (env) process.env.VERCEL_TOKEN_STORAGE = env;
      if (config) writeFileSync(join(vercelDir, 'config.json'), config);

      expect(await getAuthToken()).toBeNull();
      expect(existsSync(authFile)).toBe(false);
      expect(keyring.size).toBe(1);
    });

    it('saves a refreshed token to auth.json without touching the keyring', async () => {
      process.env.VERCEL_TOKEN_STORAGE = 'vault';
      CredentialsStore(vercelDir, { credStorage: 'keyring' }).update({
        token: 'keyring-token',
      });
      saveLogin({
        ...SAVED_BY_VERCEL_CLI,
        token: 'expired-token',
        refreshToken: 'old-refresh-token',
        expiresAt: nowInSeconds() - 60,
      });
      refreshToken.mockResolvedValue({
        access_token: 'new-token',
        expires_in: 3600,
      });

      expect(await getAuthToken()).toBe('new-token');
      expect(savedLogin()).toMatchObject({
        ...SAVED_BY_VERCEL_CLI,
        token: 'new-token',
      });
      expect(keyring.size).toBe(1);
      if (process.platform !== 'win32') {
        expect(statSync(authFile).mode & 0o777).toBe(0o600);
      }
    });

    it('loads when the setting is unusable and there is no login', async () => {
      process.env.VERCEL_TOKEN_STORAGE = 'vault';

      expect(await getAuthToken()).toBeNull();
    });
  });
});
