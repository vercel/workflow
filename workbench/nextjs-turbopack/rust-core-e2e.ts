import { pathToFileURL } from 'node:url';
import { getWorld } from 'workflow/runtime';

// Only the flow function carries this optional artifact. Register the
// loader at boot, but open the external ESM host only on a delivery.
export async function registerRustCore() {
  const key = Symbol.for('@workflow/core//experimentalCore/v1');
  if (!Reflect.has(globalThis, key)) {
    const url = pathToFileURL(`${process.cwd()}/.workflow-core/host.mjs`);
    Object.defineProperty(globalThis, key, {
      value: {
        name: 'rust-wasm',
        async load() {
          const host = await import(
            /* webpackIgnore: true */
            /* turbopackIgnore: true */
            url.href
          );
          return host.default;
        },
      },
    });
  }

  if (process.env.WORKFLOW_TARGET_WORLD === '@workflow/world-postgres') {
    // The Rust workbench's test processes only publish. Keep Graphile
    // alive for the full run, including when a Vitest worker exits.
    const world = await getWorld();
    await world.start?.();
  }
}
