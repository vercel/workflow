// The SDK and each Rust binding must run the same compiler output. Only
// expose the private source binding in a temporary workbench bundle.
import assert from 'node:assert/strict';
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildSimBundle } from '../../packages/world-sim/dist/build.js';
import { loadFlowHandler } from '../../packages/world-sim/dist/index.js';
import { compileBundle } from './production.mjs';

const cwd = fileURLToPath(
  new URL('../../workbench/sim-world/', import.meta.url)
);

export async function withScenarios(run, { hostCodec = false } = {}) {
  // A scenario-only fix can be exercised directly from another checkout,
  // keeping this checkout's SDK and compiled workflows fixed.
  const book = process.env.WORKFLOW_SIM_SCENARIOS;
  const { scenarios, extraWorkflows } = await import(
    book
      ? pathToFileURL(book).href
      : '../../workbench/sim-world/scenarios/index.ts'
  );
  const args = process.argv.slice(2);
  const budget = args.find((arg) => arg.startsWith('--wall-ms='));
  const maxWallMs = budget && Number(budget.slice('--wall-ms='.length));
  if (budget) assert.ok(Number.isSafeInteger(maxWallMs) && maxWallMs > 0);
  const filters = args.filter((arg) => arg !== budget);
  const selected = scenarios.filter(
    (s) => !filters.length || filters.includes(s.id)
  );
  assert.ok(selected.length, 'No matching scenarios');
  for (const id of filters)
    assert.ok(
      selected.some((s) => s.id === id),
      `Unknown scenario ${id}`
    );
  process.env.WORKFLOW_VM ??= 'node';
  process.env.PORT ??= '3000';
  return withBundle(extraWorkflows, async (bundle) => {
    const handler = await loadFlowHandler(bundle.flowBundlePath);
    const { workflowCode } = await import(
      pathToFileURL(bundle.flowBundlePath).href
    );
    const program = compileBundle(workflowCode, process.env.WORKFLOW_VM, {
      hostCodec,
    });
    const options = { handler, workflowIds: bundle.workflowIds };
    const rows = [];
    // Each scenario installs a global clock and World.
    for (const spec of selected) {
      const setup = maxWallMs
        ? { ...spec, limits: { ...spec.limits, maxWallMs } }
        : spec;
      rows.push(await run(setup, options, program, workflowCode));
    }
    return rows;
  });
}

export async function withBundle(extraWorkflows, run) {
  const parent = join(cwd, '.workflow-sim');
  mkdirSync(parent, { recursive: true });
  const outDir = mkdtempSync(join(parent, 'rust-'));
  try {
    if (extraWorkflows) {
      // Compile experimental fixtures next to a copy of the workbench in
      // the temporary directory, never into the shipping scenario book.
      mkdirSync(join(outDir, 'workflows'));
      copyFileSync(
        join(cwd, 'workflows/index.ts'),
        join(outDir, 'workflows/index.ts')
      );
      copyFileSync(extraWorkflows, join(outDir, 'workflows/queue.ts'));
    }
    const bundle = await buildSimBundle({
      cwd: extraWorkflows ? outDir : cwd,
      dirs: ['workflows'],
      outDir,
    });
    appendFileSync(bundle.flowBundlePath, '\nexport { workflowCode };\n');
    return await run(bundle);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
}
