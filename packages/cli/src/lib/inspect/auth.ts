import {
  type Credentials,
  CredentialsStore,
} from '@vercel/cli-auth/credentials-store.js';
import { OAuth } from '@vercel/cli-auth/oauth.js';
import { getUserAgent } from '@vercel/cli-auth/user-agent.js';
import { getGlobalPathConfig } from '@vercel/cli-config/paths';
import { logger } from '../config/log.js';

const VERCEL_ISSUER = new URL('https://vercel.com');
const VERCEL_CLI_CLIENT_ID = 'cl_HYyOPBNtFMfHhaUn9L4QPfTZz6TP47bp';

/**
 * What to log about a failure to read the login: its code or name. The message
 * of a JSON syntax error quotes the text around it, which here is a token.
 */
function describeError(error: unknown): string {
  if (typeof error !== 'object' || error === null) return String(error);
  const { code, name } = error as { code?: unknown; name?: unknown };
  return String(code ?? name ?? 'unknown error');
}

/**
 * The store the Vercel CLI keeps its login in: `auth.json` in its global
 * directory, or the OS keyring when its `credStorage` setting (or
 * `VERCEL_TOKEN_STORAGE`) says so.
 *
 * Opened on each call rather than at module scope: reading that setting
 * throws on a `config.json` that doesn't parse or a storage it doesn't know,
 * and this module is loaded by commands that never need a Vercel login. When
 * it throws, `auth.json` is read, as it was before the setting existed.
 */
function openCredentialsStore() {
  const vercelDir = getGlobalPathConfig();
  try {
    return CredentialsStore(vercelDir);
  } catch (error) {
    // This message names the setting and its value; it carries no credentials.
    logger.debug(
      `Could not read the Vercel CLI credential storage setting, reading auth.json: ${error instanceof Error ? error.message : String(error)}`
    );
    return CredentialsStore(vercelDir, { credStorage: 'file' });
  }
}

/**
 * Reads the Vercel CLI's auth token, refreshing it via OAuth if expired.
 *
 * Uses `@vercel/cli-auth` to:
 * 1. Read the credentials the Vercel CLI saved (`auth.json` or the OS keyring)
 * 2. Check if the access token is expired
 * 3. If expired, use the refresh token to obtain a new access token
 * 4. Save the updated credentials back where they were read from
 *
 * Returns the valid access token, or `null` if credentials are
 * missing or the refresh fails.
 */
export async function getAuthToken(): Promise<string | null> {
  let store: ReturnType<typeof CredentialsStore>;
  let credentials: Credentials;
  try {
    store = openCredentialsStore();
    credentials = store.get();
  } catch (error) {
    logger.debug(
      `Could not read the Vercel CLI credentials (${describeError(error)})`
    );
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
