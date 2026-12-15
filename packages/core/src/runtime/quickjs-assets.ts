import { createHash } from 'node:crypto';
import { quickjsAssetDigests } from './quickjs-assets.generated.js';
import type { WorkflowAssetLoader } from './quickjs-runtime.js';

// Unbundled core (including the builder) resolves its own dependency.
// Dev servers can rebundle core into the app, so also follow the package
// chain from the app for strict pnpm layouts.
function installedLoader(): WorkflowAssetLoader {
  // Use Node's resolver only at runtime. Otherwise Turbopack tries to
  // bundle the .so files as JS modules even on routes with a loader.
  const { createRequire } = process.getBuiltinModule('node:module');
  const { readFile } = process.getBuiltinModule('node:fs/promises');
  let req: NodeJS.Require;
  const pkg = 'quickjs-wasi';
  try {
    req = createRequire(import.meta.url);
    req.resolve(pkg);
  } catch {
    req = createRequire(`${process.cwd()}/package.json`);
    try {
      req = createRequire(req.resolve('workflow'));
    } catch {
      // Apps may depend directly on core.
    }
    req = createRequire(req.resolve('@workflow/core'));
  }
  return (name) => readFile(req.resolve(`${pkg}/${name}`));
}

/** Read and verify the five binaries before compiling or shipping any of them. */
export async function readQuickJSAssets(
  loadAsset: WorkflowAssetLoader = installedLoader()
): Promise<Record<string, Uint8Array>> {
  const entries = await Promise.all(
    Object.entries(quickjsAssetDigests).map(async ([name, digest]) => {
      const bytes = await loadAsset(name);
      if (createHash('sha256').update(bytes).digest('hex') !== digest) {
        throw new Error(
          `QuickJS asset ${name} does not match the installed engine`
        );
      }
      return [name, bytes] as const;
    })
  );
  return Object.fromEntries(entries);
}
