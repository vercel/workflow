import { afterEach, describe, expect, it, vi } from 'vitest';
import { inRequest, installRequestContext } from './request-context.js';

const REQUEST_CONTEXT = Symbol.for('@vercel/request-context');
const host = globalThis as Record<symbol, unknown>;
const restore: (() => void)[] = [];

function install() {
  const previous = Object.getOwnPropertyDescriptor(globalThis, REQUEST_CONTEXT);
  restore.push(() => {
    if (previous) Object.defineProperty(globalThis, REQUEST_CONTEXT, previous);
    else delete host[REQUEST_CONTEXT];
  });
  const uninstall = installRequestContext();
  restore.push(uninstall);
  return uninstall;
}

function provider() {
  return host[REQUEST_CONTEXT] as {
    get(): { waitUntil(promise: Promise<unknown>): void } | undefined;
  };
}

afterEach(() => {
  for (const uninstall of restore.splice(0).reverse()) uninstall();
});

describe('simulated originating requests', () => {
  it('keeps one stable identity across awaits and gives another request its own', async () => {
    install();
    const contexts: unknown[] = [];
    await Promise.all(
      [1, 2].map(() =>
        inRequest(async () => {
          const context = provider().get();
          contexts.push(context);
          expect(context).toBeDefined();
          expect(provider().get()).toBe(context);
          await Promise.resolve();
          expect(provider().get()).toBe(context);
        })
      )
    );
    expect(contexts[0]).not.toBe(contexts[1]);
    expect(provider().get()).toBeUndefined();
  });

  it('preserves the origin for background work after the request returns', async () => {
    install();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const background = inRequest(() => {
      const context = provider().get();
      const work = blocked.then(() => {
        expect(provider().get()).toBe(context);
      });
      context?.waitUntil(work);
      return work;
    });
    expect(provider().get()).toBeUndefined();
    release();
    await background;
  });

  it('shares the active origin with another module copy', async () => {
    install();
    vi.resetModules();
    const copy = await import('./request-context.js');
    const uninstall = copy.installRequestContext();
    restore.push(uninstall);
    copy.inRequest(() => {
      const context = provider().get();
      expect(context).toBeDefined();
      expect(provider().get()).toBe(context);
      inRequest(() => {
        expect(provider().get()).not.toBe(context);
      });
      expect(provider().get()).toBe(context);
    });
    expect(provider().get()).toBeUndefined();
  });

  it('restores an existing host provider after all installations end', () => {
    const previous = { get: () => ({}) };
    const descriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      REQUEST_CONTEXT
    );
    restore.push(() => {
      if (descriptor)
        Object.defineProperty(globalThis, REQUEST_CONTEXT, descriptor);
      else delete host[REQUEST_CONTEXT];
    });
    Object.defineProperty(globalThis, REQUEST_CONTEXT, {
      configurable: true,
      enumerable: true,
      value: previous,
      writable: false,
    });
    const expected = Object.getOwnPropertyDescriptor(
      globalThis,
      REQUEST_CONTEXT
    );
    const first = installRequestContext();
    const second = installRequestContext();
    restore.push(first, second);
    const current = host[REQUEST_CONTEXT];
    first();
    first();
    expect(host[REQUEST_CONTEXT]).toBe(current);
    second();
    expect(
      Object.getOwnPropertyDescriptor(globalThis, REQUEST_CONTEXT)
    ).toEqual(expected);
  });

  it('removes its provider when there was no host context', () => {
    const descriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      REQUEST_CONTEXT
    );
    restore.push(() => {
      if (descriptor)
        Object.defineProperty(globalThis, REQUEST_CONTEXT, descriptor);
      else delete host[REQUEST_CONTEXT];
    });
    delete host[REQUEST_CONTEXT];
    const uninstall = installRequestContext();
    restore.push(uninstall);
    expect(host[REQUEST_CONTEXT]).toBeDefined();
    uninstall();
    expect(Object.hasOwn(globalThis, REQUEST_CONTEXT)).toBe(false);
  });

  it('does not replace a host provider installed after it', () => {
    const uninstall = install();
    const next = { get: () => ({}) };
    host[REQUEST_CONTEXT] = next;
    uninstall();
    expect(host[REQUEST_CONTEXT]).toBe(next);
  });
});
