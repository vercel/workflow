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
  cachedUser: { id: 'user_123', username: 'nish' },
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

  /** `auth.ts` is loaded after the environment points at the temp directory. */
  async function getAuthToken(): Promise<string | null> {
    vi.resetModules();
    const auth = await import('./auth.js');
    return auth.getAuthToken();
  }

  beforeEach(() => {
    dataHome = mkdtempSync(join(tmpdir(), 'workflow-cli-auth-'));
    vercelDir = join(dataHome, 'com.vercel.cli');
    mkdirSync(vercelDir);
    authFile = join(vercelDir, 'auth.json');
    process.env = { ...originalEnv, XDG_DATA_HOME: dataHome };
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
    });

    it('returns null when auth.json has no token', async () => {
      saveLogin(SAVED_BY_VERCEL_CLI);

      expect(await getAuthToken()).toBeNull();
    });

    it('returns null when auth.json is not valid JSON', async () => {
      writeFileSync(authFile, '{ "token": ');

      expect(await getAuthToken()).toBeNull();
    });

    it('returns null when auth.json has a field of the wrong type', async () => {
      saveLogin({ token: 'valid-token', expiresAt: 'tomorrow' });

      expect(await getAuthToken()).toBeNull();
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

    it('returns null when the keyring is unavailable', async () => {
      process.env.VERCEL_TOKEN_STORAGE = 'keyring';
      saveLoginInKeyring({ token: 'keyring-token' });
      process.env.VERCEL_TEST_KEYRING_UNAVAILABLE = '1';

      expect(await getAuthToken()).toBeNull();
    });
  });

  describe('with a storage setting it cannot use', () => {
    // The login is read from auth.json, as it was before the Vercel CLI had
    // a storage setting.
    it('reads auth.json for an unknown VERCEL_TOKEN_STORAGE', async () => {
      process.env.VERCEL_TOKEN_STORAGE = 'vault';
      saveLogin({ token: 'valid-token' });

      expect(await getAuthToken()).toBe('valid-token');
    });

    it('reads auth.json for an unknown credStorage in config.json', async () => {
      writeFileSync(
        join(vercelDir, 'config.json'),
        JSON.stringify({ credStorage: 'vault' })
      );
      saveLogin({ token: 'valid-token' });

      expect(await getAuthToken()).toBe('valid-token');
    });

    it('reads auth.json when config.json is not valid JSON', async () => {
      writeFileSync(join(vercelDir, 'config.json'), '{ "credStorage": ');
      saveLogin({ token: 'valid-token' });

      expect(await getAuthToken()).toBe('valid-token');
    });

    it('loads when the setting is unusable and there is no login', async () => {
      process.env.VERCEL_TOKEN_STORAGE = 'vault';

      expect(await getAuthToken()).toBeNull();
    });
  });
});
