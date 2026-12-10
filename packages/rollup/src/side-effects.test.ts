import { type Plugin, rollup } from 'rollup';
import { describe, expect, it } from 'vitest';
import { workflowTransformPlugin } from './index.js';

const flowRoute = '/app/src/routes/.well-known/workflow/v1/flow/+server.js';
const stepRegistrations =
  '/app/src/routes/.well-known/workflow/v1/flow/__step_registrations.js';

// The generated flow route reads the step registrations module's sentinel
// export only through `void`, so the registrations it runs are the only
// reason to keep that module.
const files: Record<string, string> = {
  [flowRoute]: `import { __steps_registered } from './__step_registrations.js';
void __steps_registered;
export const POST = () => 'ok';
`,
  [stepRegistrations]: `globalThis.registeredSteps = ['step//./src/workflows/hello//greet'];
export const __steps_registered = true;
`,
};

const virtualFiles: Plugin = {
  name: 'virtual-files',
  resolveId(source, importer) {
    if (source in files) return source;
    if (importer && source.startsWith('./')) {
      return new URL(source, `file://${importer}`).pathname;
    }
    return null;
  },
  load(id) {
    return files[id] ?? null;
  },
};

async function bundleFlowRoute(plugins: Plugin[]): Promise<string> {
  const bundle = await rollup({
    input: flowRoute,
    plugins: [virtualFiles, ...plugins],
    // What a `"sideEffects": false` app `package.json` resolves to. A
    // plugin hook's `moduleSideEffects` takes precedence over both.
    treeshake: { moduleSideEffects: false },
  });
  const { output } = await bundle.generate({ format: 'esm' });
  await bundle.close();
  return output[0].code;
}

describe('workflowTransformPlugin generated files', () => {
  it('keeps the step registrations under a "sideEffects": false app', async () => {
    const code = await bundleFlowRoute([workflowTransformPlugin() as Plugin]);
    expect(code).toContain('step//./src/workflows/hello//greet');
  });

  it('drops them without the plugin (control)', async () => {
    const code = await bundleFlowRoute([]);
    expect(code).not.toContain('step//./src/workflows/hello//greet');
  });
});
