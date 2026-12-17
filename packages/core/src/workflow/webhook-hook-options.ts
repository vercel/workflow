import type { HookOptions, WebhookOptions } from '../create-hook.js';

export function webhookHookOptions(options?: WebhookOptions): HookOptions {
  const { respondWith, token, ...rest } = (options ?? {}) as WebhookOptions & {
    token?: string;
  };

  if (token !== undefined) {
    throw new Error(
      '`createWebhook()` does not accept a `token` option. Webhook tokens are always generated for you. Use `createHook()` with `resumeHook()` for deterministic token patterns.'
    );
  }

  let metadata: Pick<WebhookOptions, 'respondWith'> | undefined;
  if (typeof respondWith !== 'undefined') {
    metadata = { respondWith };
  }

  return { ...rest, metadata, isWebhook: true };
}
