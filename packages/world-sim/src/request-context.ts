import { AsyncLocalStorage } from 'node:async_hooks';
import { globalSingleton } from '@workflow/utils';

const REQUEST_CONTEXT = Symbol.for('@vercel/request-context');

interface SimRequestContext {
  waitUntil(promise: Promise<unknown>): void;
}

// The core runtime and a built flow entry can load separate copies of the
// simulator. They must still see the same originating request.
const requests = globalSingleton(
  '@workflow/world-sim//requestContext',
  1,
  () => {
    const storage = new AsyncLocalStorage<SimRequestContext>();
    return {
      storage,
      provider: { get: () => storage.getStore() },
      installations: 0,
      previous: undefined as PropertyDescriptor | undefined,
    };
  }
);

/** Publish the simulated host while scenarios run, restoring its predecessor. */
export function installRequestContext(): () => void {
  if (requests.installations === 0) {
    const previous = Object.getOwnPropertyDescriptor(
      globalThis,
      REQUEST_CONTEXT
    );
    Object.defineProperty(globalThis, REQUEST_CONTEXT, {
      configurable: previous?.configurable ?? true,
      enumerable: previous?.enumerable ?? false,
      value: requests.provider,
      writable: true,
    });
    requests.previous = previous;
  }
  requests.installations++;
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    if (--requests.installations !== 0) return;
    const previous = requests.previous;
    requests.previous = undefined;
    if (
      Object.getOwnPropertyDescriptor(globalThis, REQUEST_CONTEXT)?.value !==
      requests.provider
    ) {
      return;
    }
    if (previous) {
      Object.defineProperty(globalThis, REQUEST_CONTEXT, previous);
    } else {
      delete (globalThis as Record<symbol, unknown>)[REQUEST_CONTEXT];
    }
  };
}

/** One originating HTTP request, including work it schedules after responding. */
export function inRequest<T>(fn: () => T): T {
  return requests.storage.run(
    {
      waitUntil() {
        // The scheduler drains background deliveries; awaiting them here would
        // block start() before the script can release its parked world calls.
      },
    },
    fn
  );
}
