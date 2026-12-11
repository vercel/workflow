import {
  type Credentials,
  CredentialsStore,
} from '@vercel/cli-auth/credentials-store.js';
import {
  getAuthConfigFilePath,
  readAuthFileConfig,
  writeAuthConfigFile,
} from '@vercel/cli-config';
import { getGlobalPathConfig } from '@vercel/cli-config/paths';
import { logger } from '../config/log.js';

const VERCEL_ISSUER = new URL('https://vercel.com');
const VERCEL_CLI_CLIENT_ID = 'cl_HYyOPBNtFMfHhaUn9L4QPfTZz6TP47bp';

/** Where the Vercel CLI's login is read from and saved to. */
interface LoginStore {
  get(): Credentials;
  update(credentials: Credentials): unknown;
}

/**
 * What can be logged about a failure to read the login or its storage
 * setting, without quoting what was read.
 */
function describeReadError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  // The message of a JSON syntax error quotes the text around it, which in
  // `auth.json` or a keyring entry is a token.
  if (error.name === 'SyntaxError') return 'it is not valid JSON';
  // A schema error: name the fields, not what they hold.
  const issues = (error as { issues?: unknown }).issues;
  if (Array.isArray(issues)) {
    const fields = issues.map((issue) =>
      Array.isArray(issue?.path) ? issue.path.join('.') : ''
    );
    return `unexpected value for ${[...new Set(fields)].map((field) => `\`${field}\``).join(', ')}`;
  }
  return error.message;
}

function isMissingFile(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'ENOENT';
}

/** `auth.json` alone, read and written without looking at the OS keyring. */
function authFileStore(vercelDir: string): LoginStore {
  const authFile = getAuthConfigFilePath(vercelDir);
  return {
    get: () => readAuthFileConfig(authFile),
    update: (credentials) => {
      // As the store does: a login marked `skipWrite` is never saved.
      if (!credentials.skipWrite) writeAuthConfigFile(authFile, credentials);
    },
  };
}

/**
 * The store the Vercel CLI keeps its login in: `auth.json` in its global
 * directory, or the OS keyring when its `credStorage` setting (or
 * `VERCEL_TOKEN_STORAGE`) says so. The store follows the Vercel CLI's rules,
 * which move a login found in the other place: into the keyring with
 * `keyring`, into `auth.json` with `file` (the default).
 *
 * Reading that setting throws on a `config.json` that doesn't parse or a
 * storage this version doesn't know. Then only `auth.json` is used, directly:
 * the store's `file` mode would move a keyring login into that file, on a
 * guess about a setting that couldn't be read.
 */
function openLoginStore(): LoginStore {
  const vercelDir = getGlobalPathConfig();
  try {
    return CredentialsStore(vercelDir);
  } catch (error) {
    logger.warn(
      `Could not read the Vercel CLI credential storage setting (${describeReadError(error)}). Reading auth.json only.`
    );
    return authFileStore(vercelDir);
  }
}

/**
 * Reads the Vercel CLI's auth token, refreshing it via OAuth if expired.
 *
 * Uses `@vercel/cli-auth` to:
 * 1. Read the credentials the Vercel CLI saved (`auth.json` or the OS keyring)
 * 2. Check if the access token is expired
 * 3. If expired, use the refresh token to obtain a new access token
 * 4. Save the updated credentials through the same store
 *
 * Returns the valid access token, or `null` if credentials are
 * missing or the refresh fails.
 */
export async function getAuthToken(): Promise<string | null> {
  let store: LoginStore;
  let credentials: Credentials;
  try {
    store = openLoginStore();
    credentials = store.get();
  } catch (error) {
    if (isMissingFile(error)) {
      logger.debug('No Vercel CLI login found');
    } else {
      // There is a login, or a place for one, that can't be read. Say why:
      // the caller's "run `vc login`" doesn't fix a keyring that is
      // unavailable or a file in a shape this version doesn't know.
      logger.warn(
        `Could not read the Vercel CLI login: ${describeReadError(error)}`
      );
    }
    return null;
  }
  if (!credentials?.token) {
    return null;
  }

  // If there's no expiration info, assume the token is valid
  // (e.g. legacy tokens without OAuth)
  if (typeof credentials.expiresAt !== 'number') {
    return credentials.token;
  }

  const nowInSeconds = Math.floor(Date.now() / 1000);
  if (credentials.expiresAt >= nowInSeconds) {
    // Token is still valid
    return credentials.token;
  }

  // Token is expired, so attempt refresh
  if (!credentials.refreshToken) {
    logger.debug('Auth token expired and no refresh token available');
    return null;
  }

  logger.debug('Auth token expired, refreshing via OAuth...');
  try {
    // Loaded here: a login that hasn't expired, the usual case, never needs
    // the OAuth client, which takes longer to load than the store.
    const [{ OAuth }, { getUserAgent }] = await Promise.all([
      import('@vercel/cli-auth/oauth.js'),
      import('@vercel/cli-auth/user-agent.js'),
    ]);
    const userAgent = getUserAgent({
      name: '@workflow/cli',
      version: '0.0.0',
    });

    const oauth = OAuth({
      issuer: VERCEL_ISSUER,
      clientId: VERCEL_CLI_CLIENT_ID,
      userAgent,
    });
    const client = await oauth.init();
    const tokenSet = await client.refreshToken(credentials.refreshToken);

    const updatedCredentials = {
      ...credentials,
      token: tokenSet.access_token,
      expiresAt: Math.floor(Date.now() / 1000) + tokenSet.expires_in,
      ...(tokenSet.refresh_token
        ? { refreshToken: tokenSet.refresh_token }
        : {}),
    };

    store.update(updatedCredentials);
    logger.debug('Auth token refreshed successfully');

    return tokenSet.access_token;
  } catch (error) {
    logger.debug('Failed to refresh auth token:', error);
    return null;
  }
}
