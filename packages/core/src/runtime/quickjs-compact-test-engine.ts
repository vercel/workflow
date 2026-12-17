import { loadCompactQuickJSEngine } from './compact-quickjs.js';
import type { CompactQuickJSEngine } from './quickjs-precompiled.js';

// per-copy-ok: test-only cache, one per test file.
let engine: Promise<CompactQuickJSEngine> | undefined;

export function loadCompactTestEngine(): Promise<CompactQuickJSEngine> {
  engine ??= loadCompactQuickJSEngine();
  return engine;
}
