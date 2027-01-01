import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BaseBuilder, type DiscoveredEntries } from './base-builder.js';
import {
  importParents,
  parentHasChild,
} from './discover-entries-esbuild-plugin.js';
import type { StandaloneConfig } from './types.js';

class TestBuilder extends BaseBuilder {
  async build(): Promise<void> {
    // no-op
  }

  public discoverEntriesPublic(
    inputs: string[],
    outdir: string,
    tsconfigPath?: string
  ): Promise<DiscoveredEntries> {
    return this.discoverEntries(inputs, outdir, tsconfigPath);
  }

  public createRouteImportSpecifierPublic(
    file: string,
    routeDir: string
  ): string {
    return this.createRouteImportSpecifier(file, routeDir);
  }
}

const realTmpdir = realpathSync(tmpdir());

function normalize(path: string): string {
  return path.replace(/\\/g, '/');
}

function writeFile(path: string, contents: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, contents, 'utf-8');
}

function createBuilder(
  workingDir: string,
  overrides?: Partial<StandaloneConfig>
): TestBuilder {
  const config: StandaloneConfig = {
    buildTarget: 'standalone',
    workingDir,
    dirs: ['.'],
    stepsBundlePath: join(workingDir, 'steps.js'),
    workflowsBundlePath: join(workingDir, 'workflows.js'),
    webhookBundlePath: join(workingDir, 'webhook.js'),
    ...overrides,
  };
  return new TestBuilder(config);
}

describe('fast workflow discovery', () => {
  let testRoot: string;

  beforeEach(() => {
    testRoot = mkdtempSync(join(realTmpdir, 'workflow-fast-discovery-'));
    importParents.clear();
  });

  afterEach(() => {
    importParents.clear();
    rmSync(testRoot, { recursive: true, force: true });
  });

  it('discovers transitive relative step imports and tracks the parent chain', async () => {
    const entryFile = join(testRoot, 'src', 'entry.ts');
    const workflowFile = join(testRoot, 'src', 'workflow.ts');
    const stepFile = join(testRoot, 'src', 'step.ts');

    writeFile(entryFile, `import './workflow';\n`);
    writeFile(workflowFile, `import { doStep } from './step';\nvoid doStep;\n`);
    writeFile(
      stepFile,
      `export async function doStep() {
  'use step';
  return 1;
}
`
    );

    const discovered = await createBuilder(testRoot).discoverEntriesPublic(
      [entryFile],
      join(testRoot, 'out')
    );

    expect(discovered.discoveredSteps).toEqual(new Set([normalize(stepFile)]));
    expect(parentHasChild(normalize(entryFile), normalize(stepFile))).toBe(
      true
    );
  });

  it('records imported Markdown files in the graph without scanning them', async () => {
    const entryFile = join(testRoot, 'src', 'entry.ts');
    const promptFile = join(testRoot, 'src', 'prompt.md');

    // The Markdown quotes a directive and an import. Neither must register an
    // entry or extend the graph: the file is inlined as text.
    writeFile(
      promptFile,
      "Write `'use step'` and `import { x } from './missing'`.\n"
    );
    writeFile(
      entryFile,
      `import prompt from './prompt.md';
export async function run() {
  'use workflow';
  return prompt;
}
`
    );

    const discovered = await createBuilder(testRoot).discoverEntriesPublic(
      [entryFile],
      join(testRoot, 'out')
    );

    expect(discovered.discoveredFiles?.has(normalize(promptFile))).toBe(true);
    expect(discovered.discoveredSteps.size).toBe(0);
    expect(discovered.unresolvedImportCandidates?.size ?? 0).toBe(0);
    expect(parentHasChild(normalize(entryFile), normalize(promptFile))).toBe(
      true
    );
  });

  it('records Markdown from a workspace package with no workflow dependency', async () => {
    const entryFile = join(testRoot, 'src', 'entry.ts');
    const promptsPackageDir = join(testRoot, 'packages', 'prompts');
    const promptFile = join(promptsPackageDir, 'system.md');

    writeFile(
      join(promptsPackageDir, 'package.json'),
      JSON.stringify({ name: '@acme/prompts', version: '0.0.0' })
    );
    writeFile(promptFile, '# System prompt\n');
    // Linked into node_modules the way a package manager links a workspace.
    mkdirSync(join(testRoot, 'node_modules', '@acme'), { recursive: true });
    symlinkSync(
      promptsPackageDir,
      join(testRoot, 'node_modules', '@acme', 'prompts'),
      'junction'
    );
    writeFile(
      entryFile,
      `import prompt from '@acme/prompts/system.md';
export async function run() {
  'use workflow';
  return prompt;
}
`
    );

    const discovered = await createBuilder(testRoot).discoverEntriesPublic(
      [entryFile],
      join(testRoot, 'out')
    );

    expect(discovered.discoveredFiles?.has(normalize(promptFile))).toBe(true);
    expect(parentHasChild(normalize(entryFile), normalize(promptFile))).toBe(
      true
    );
  });

  it('watches the exact path of a Markdown import that does not exist yet', async () => {
    const entryFile = join(testRoot, 'src', 'entry.ts');
    writeFile(
      entryFile,
      `import prompt from './missing.md';
export async function run() {
  'use workflow';
  return prompt;
}
`
    );

    const discovered = await createBuilder(testRoot).discoverEntriesPublic(
      [entryFile],
      join(testRoot, 'out')
    );

    expect([...(discovered.unresolvedImportCandidates ?? [])]).toEqual([
      normalize(join(testRoot, 'src', 'missing.md')),
    ]);
  });

  it('exposes the result of the last finished discovery', async () => {
    const workflowFile = join(testRoot, 'src', 'workflow.ts');
    writeFile(
      workflowFile,
      `export async function run() {\n  'use workflow';\n}\n`
    );
    const builder = createBuilder(testRoot);

    expect(builder.getSettledDiscoveredEntries()).toBeUndefined();

    const discovered = await builder.discoverEntriesPublic(
      [workflowFile],
      join(testRoot, 'out')
    );

    expect(builder.getSettledDiscoveredEntries()).toBe(discovered);
    expect(discovered.discoveredWorkflows).toEqual(
      new Set([normalize(workflowFile)])
    );
  });

  it('discovers relative JS imports whose basename includes .step', async () => {
    const entryFile = join(testRoot, 'src', 'entry.ts');
    const workflowFile = join(testRoot, 'src', 'hello.step.js');

    writeFile(entryFile, `import './hello.step';\n`);
    writeFile(
      workflowFile,
      `export async function run() {
  'use workflow';
  return 'ok';
}
`
    );

    const discovered = await createBuilder(testRoot).discoverEntriesPublic(
      [entryFile],
      join(testRoot, 'out')
    );

    expect(discovered.discoveredWorkflows).toEqual(
      new Set([normalize(workflowFile)])
    );
    expect(parentHasChild(normalize(entryFile), normalize(workflowFile))).toBe(
      true
    );
  });

  it('discovers workflow files reached through an imported package re-export', async () => {
    const entryFile = join(testRoot, 'src', 'entry.ts');
    const packageRoot = join(testRoot, 'node_modules', 'workflow-pkg');
    const packageIndex = join(packageRoot, 'index.js');
    const packageWorkflow = join(packageRoot, 'workflow.js');

    writeFile(entryFile, `import { run } from 'workflow-pkg';\nvoid run;\n`);
    writeFile(
      join(packageRoot, 'package.json'),
      JSON.stringify({
        name: 'workflow-pkg',
        version: '1.0.0',
        main: 'index.js',
        dependencies: {
          workflow: '^1.0.0',
        },
      })
    );
    writeFile(packageIndex, `export { run } from './workflow.js';\n`);
    writeFile(
      packageWorkflow,
      `export async function run() {
  "use workflow";
  return "ok";
}
`
    );

    const discovered = await createBuilder(testRoot).discoverEntriesPublic(
      [entryFile],
      join(testRoot, 'out')
    );

    expect(discovered.discoveredWorkflows).toEqual(
      new Set([normalize(packageWorkflow)])
    );
    expect(
      parentHasChild(normalize(packageIndex), normalize(packageWorkflow))
    ).toBe(true);
  });

  it('does not descend into node_modules when discoverWorkflowsInNodeModules is false', async () => {
    const entryFile = join(testRoot, 'src', 'entry.ts');
    const localWorkflow = join(testRoot, 'src', 'local-workflow.ts');
    const packageRoot = join(testRoot, 'node_modules', 'workflow-pkg');
    const packageIndex = join(packageRoot, 'index.js');
    const packageWorkflow = join(packageRoot, 'workflow.js');
    const packageStep = join(packageRoot, 'step.js');

    writeFile(
      entryFile,
      `import './local-workflow';\nimport { run } from 'workflow-pkg';\nvoid run;\n`
    );
    writeFile(
      localWorkflow,
      `export async function localRun() {
  'use workflow';
  return 'ok';
}
`
    );
    writeFile(
      join(packageRoot, 'package.json'),
      JSON.stringify({
        name: 'workflow-pkg',
        version: '1.0.0',
        main: 'index.js',
        dependencies: {
          workflow: '^1.0.0',
        },
      })
    );
    writeFile(
      packageIndex,
      `export { run } from './workflow.js';\nexport { doWork } from './step.js';\n`
    );
    writeFile(
      packageWorkflow,
      `export async function run() {
  "use workflow";
  return "ok";
}
`
    );
    writeFile(
      packageStep,
      `export async function doWork() {
  "use step";
  return "done";
}
`
    );

    const discovered = await createBuilder(testRoot, {
      discoverWorkflowsInNodeModules: false,
    }).discoverEntriesPublic([entryFile], join(testRoot, 'out'));

    // Local (non-node_modules) workflow is still discovered.
    expect(discovered.discoveredWorkflows).toEqual(
      new Set([normalize(localWorkflow)])
    );
    // The node_modules workflow and step are not registered.
    expect(discovered.discoveredWorkflows.has(normalize(packageWorkflow))).toBe(
      false
    );
    expect(discovered.discoveredSteps.has(normalize(packageStep))).toBe(false);
    // The dependency's files are never read/scanned: the import graph is not
    // descended into at all, so none of them show up as discovered files and
    // the parent edge into the package is not recorded.
    for (const file of [packageIndex, packageWorkflow, packageStep]) {
      expect(discovered.discoveredFiles?.has(normalize(file))).toBe(false);
    }
    expect(parentHasChild(normalize(entryFile), normalize(packageIndex))).toBe(
      false
    );
  });

  it('still follows imports within node_modules so seeded package entries resolve their subtree', async () => {
    // Mirrors how the SDK seeds `@workflow/core/runtime/run` (a node_modules
    // file) as an entry point: descent is blocked from application code, but a
    // node_modules file may still reach its own transitive files.
    const entryFile = join(testRoot, 'src', 'entry.ts');
    const packageRoot = join(testRoot, 'node_modules', 'seeded-pkg');
    const packageIndex = join(packageRoot, 'index.js');
    const packageWorkflow = join(packageRoot, 'workflow.js');

    writeFile(entryFile, `export const noop = 1;\n`);
    writeFile(
      join(packageRoot, 'package.json'),
      JSON.stringify({
        name: 'seeded-pkg',
        version: '1.0.0',
        main: 'index.js',
        dependencies: { workflow: '^1.0.0' },
      })
    );
    writeFile(packageIndex, `export { run } from './workflow.js';\n`);
    writeFile(
      packageWorkflow,
      `export async function run() {
  "use workflow";
  return "ok";
}
`
    );

    // Seed the node_modules index directly as an entry point (as the builder
    // does for the SDK runtime serde entry).
    const discovered = await createBuilder(testRoot, {
      discoverWorkflowsInNodeModules: false,
    }).discoverEntriesPublic([entryFile, packageIndex], join(testRoot, 'out'));

    expect(discovered.discoveredWorkflows.has(normalize(packageWorkflow))).toBe(
      true
    );
    expect(
      parentHasChild(normalize(packageIndex), normalize(packageWorkflow))
    ).toBe(true);
  });

  describe('packages with no workflow dependency', () => {
    // The AI SDK provider shape from #4897: the package depends on nothing
    // from workflow, and its classes are keyed by symbols imported from
    // another package rather than from `@workflow/serde`.
    function writeProviderPackage(entrySource: string) {
      const packageRoot = join(testRoot, 'node_modules', 'model-provider');
      const packageIndex = join(packageRoot, 'dist', 'index.js');
      const packageHelper = join(packageRoot, 'dist', 'helper.js');
      writeFile(
        join(packageRoot, 'package.json'),
        JSON.stringify({
          name: 'model-provider',
          version: '1.0.0',
          type: 'module',
          sideEffects: false,
          exports: {
            './package.json': './package.json',
            '.': { import: './dist/index.js' },
          },
          dependencies: { 'provider-utils': '^1.0.0' },
        })
      );
      writeFile(packageIndex, entrySource);
      writeFile(
        packageHelper,
        `export class Helper {
  static [WORKFLOW_SERIALIZE](value) { return value; }
  static [WORKFLOW_DESERIALIZE](value) { return new Helper(value); }
}
`
      );
      return { packageIndex, packageHelper };
    }

    const providerEntry = `import { WORKFLOW_DESERIALIZE, WORKFLOW_SERIALIZE } from 'provider-utils';
import './helper.js';

export class ProviderModel {
  constructor(modelId) { this.modelId = modelId; }
  static [WORKFLOW_SERIALIZE](model) { return { modelId: model.modelId }; }
  static [WORKFLOW_DESERIALIZE](options) { return new this(options.modelId); }
}

export const provider = (modelId) => new ProviderModel(modelId);
`;

    // The model is only used inside the workflow body, so the step-mode
    // transform drops the import and only discovery can register the class.
    function writeWorkflowUsingProvider() {
      const entryFile = join(testRoot, 'src', 'entry.ts');
      const workflowFile = join(testRoot, 'src', 'workflow.ts');
      writeFile(entryFile, `import './workflow';\n`);
      writeFile(
        workflowFile,
        `import { provider } from 'model-provider';

export async function chat() {
  'use workflow';
  return provider('model-1');
}
`
      );
      return entryFile;
    }

    it('drops unrelated package and local classes but keeps step imports and the seeded Run', async () => {
      const { packageIndex } = writeProviderPackage(providerEntry);
      const app = join(testRoot, 'app.ts');
      const workflow = join(testRoot, 'workflow.ts');
      const step = join(testRoot, 'step.ts');
      const helper = join(testRoot, 'helper.ts');
      const local = join(testRoot, 'local.ts');
      const unused = join(testRoot, 'node_modules', 'unused');
      const core = join(testRoot, 'node_modules', '@workflow', 'core');
      const run = join(core, 'runtime', 'run.js');
      const serde = `export class Value { static [Symbol.for('workflow-serialize')](v) { return v; } }`;
      writeFile(
        join(core, 'package.json'),
        JSON.stringify({ name: '@workflow/core' })
      );
      writeFile(
        run,
        `export class Run { static [Symbol.for('workflow-serialize')](v) { return v.id; } }`
      );
      writeFile(
        join(unused, 'package.json'),
        JSON.stringify({
          name: 'unused',
          main: 'index.js',
          dependencies: { workflow: '*' },
        })
      );
      writeFile(join(unused, 'index.js'), serde);
      writeFile(local, serde);
      writeFile(
        app,
        `import 'unused'; import './local'; import 'model-provider';`
      );
      writeFile(
        workflow,
        `export async function wf() {
  'use workflow';
}`
      );
      writeFile(
        step,
        `import { provider } from './helper';
export async function load() {
  'use step';
  return provider('model');
}`
      );
      writeFile(helper, `export { provider } from 'model-provider';`);

      const builder = createBuilder(testRoot);
      const inputs = [app, workflow, step, helper, local];
      const discovered = await builder.discoverEntriesPublic(
        inputs,
        join(testRoot, 'out')
      );
      expect(discovered.discoveredSteps).toContain(normalize(step));
      expect(discovered.discoveredWorkflows).toContain(normalize(workflow));
      expect(discovered.discoveredFiles).toContain(
        normalize(join(unused, 'index.js'))
      );
      expect(discovered.discoveredSerdeFiles).toEqual(
        new Set([normalize(run), normalize(packageIndex)])
      );

      // A rebuild must not keep a provider through a stale import edge.
      writeFile(
        step,
        `export async function load() {
  'use step';
  return null;
}`
      );
      const rebuilt = await builder.discoverEntriesPublic(
        [...inputs],
        join(testRoot, 'out')
      );
      expect(rebuilt.discoveredSerdeFiles).toEqual(new Set([normalize(run)]));
    });

    describe('classes a workflow receives without importing them', () => {
      const serde = (name: string) =>
        `export class ${name} { static [Symbol.for('workflow-serialize')](v) { return v; } }`;

      // `page.ts` has nothing to do with workflows, so `Unused` is the control
      // that pruning still happens in every case below.
      async function discoverSerde(
        files: Record<string, string>,
        config: Record<string, unknown> = {}
      ): Promise<string[]> {
        const all: Record<string, string> = {
          'workflow.ts': `import type { Input } from './input';
export async function wf(input: Input) {
  'use workflow';
  return input;
}`,
          'input.ts': serde('Input'),
          'page.ts': `import { Unused } from './unused';
export const page = () => new Unused();`,
          'unused.ts': serde('Unused'),
          ...files,
        };
        for (const [name, source] of Object.entries(all)) {
          writeFile(join(testRoot, name), source);
        }
        const discovered = await createBuilder(
          testRoot,
          config
        ).discoverEntriesPublic(
          Object.keys(all).map((name) => join(testRoot, name)),
          join(testRoot, 'out')
        );
        return [...discovered.discoveredSerdeFiles].map((file) =>
          file.slice(normalize(testRoot).length + 1)
        );
      }

      it.each([
        [
          'a caller of the workflow',
          {
            'route.ts': `import { Input } from './input';
import { wf } from './workflow';
export const launch = () => [wf, new Input()];`,
          },
        ],
        [
          'a caller that imports the workflow through a barrel',
          {
            'index.ts': `export { wf } from './workflow';`,
            'route.ts': `import { Input } from './input';
import { wf } from './index';
export const launch = () => [wf, new Input()];`,
          },
        ],
        [
          'a file that passes the instance to a helper that starts the workflow',
          {
            'launch.ts': `import { start } from 'workflow/api';
import { wf } from './workflow';
export const launch = (input) => start(wf, [input]);`,
            'route.ts': `import { Input } from './input';
import { launch } from './launch';
export const POST = () => launch(new Input());`,
          },
        ],
        [
          'resumeHook() in a file that never imports the workflow',
          {
            'route.ts': `import { resumeHook } from 'workflow/api';
import { Input } from './input';
export const POST = () => resumeHook('token', new Input());`,
          },
        ],
        [
          'defineHook().resume() in a file that only imports the hook',
          {
            'hook.ts': `import { defineHook } from 'workflow';
export const approval = defineHook();`,
            'route.ts': `import { approval } from './hook';
import { Input } from './input';
export const POST = () => approval.resume('token', new Input());`,
          },
        ],
        ['a file with no visible import of the class', {}],
      ])('keeps one passed by %s', async (_, files) => {
        expect(await discoverSerde(files)).toEqual(['input.ts']);
      });

      it('keeps one passed by an SDK caller when node_modules discovery is off', async () => {
        const workflowRoot = join(testRoot, 'node_modules', 'workflow');
        writeFile(
          join(workflowRoot, 'package.json'),
          JSON.stringify({ name: 'workflow', main: 'api.js' })
        );
        writeFile(join(workflowRoot, 'api.js'), 'export const start = 1;');

        expect(
          await discoverSerde(
            {
              'route.ts': `import { resumeHook } from 'workflow/api';
import { Input } from './input';
export const POST = () => resumeHook('token', new Input());`,
            },
            { discoverWorkflowsInNodeModules: false }
          )
        ).toEqual(['input.ts']);
      });

      it('does not treat marking a class with the serde symbols as calling the SDK', async () => {
        expect(
          await discoverSerde({
            'unused.ts': `import { WORKFLOW_SERIALIZE } from '@workflow/serde';
export class Unused { static [WORKFLOW_SERIALIZE](v) { return v; } }`,
          })
        ).toEqual(['input.ts']);
      });

      it('keeps every class when told to', async () => {
        expect(
          (await discoverSerde({}, { keepUnreachableSerdeFiles: true })).sort()
        ).toEqual(['input.ts', 'unused.ts']);
      });
    });

    it('records the file an import resolves to when it defines a serde class', async () => {
      const { packageIndex } = writeProviderPackage(providerEntry);
      const entryFile = writeWorkflowUsingProvider();

      const discovered = await createBuilder(testRoot).discoverEntriesPublic(
        [entryFile],
        join(testRoot, 'out')
      );

      expect(discovered.discoveredSerdeFiles.has(normalize(packageIndex))).toBe(
        true
      );
    });

    it("does not follow that file's imports", async () => {
      const { packageIndex, packageHelper } =
        writeProviderPackage(providerEntry);
      const entryFile = writeWorkflowUsingProvider();

      const discovered = await createBuilder(testRoot).discoverEntriesPublic(
        [entryFile],
        join(testRoot, 'out')
      );

      expect(
        discovered.discoveredSerdeFiles.has(normalize(packageHelper))
      ).toBe(false);
      for (const file of [packageIndex, packageHelper]) {
        expect(discovered.discoveredFiles?.has(normalize(file))).toBe(false);
      }
    });

    it('records distinct provider versions resolved by different packages', async () => {
      const { packageIndex } = writeProviderPackage(providerEntry);
      const nestedRoot = join(testRoot, 'node_modules', 'workflow-pkg');
      const nestedProvider = join(
        nestedRoot,
        'node_modules',
        'model-provider',
        'dist',
        'index.js'
      );
      writeFile(
        join(nestedRoot, 'package.json'),
        JSON.stringify({
          name: 'workflow-pkg',
          version: '1.0.0',
          main: './index.js',
          dependencies: { workflow: '*', 'model-provider': '2.0.0' },
        })
      );
      writeFile(
        join(nestedRoot, 'index.js'),
        `import { provider } from 'model-provider';
export async function nestedWorkflow() {
  'use workflow';
  return provider('nested');
}
`
      );
      writeFile(
        join(nestedRoot, 'node_modules', 'model-provider', 'package.json'),
        JSON.stringify({
          name: 'model-provider',
          version: '2.0.0',
          type: 'module',
          exports: { '.': { import: './dist/index.js' } },
        })
      );
      writeFile(nestedProvider, providerEntry);
      const entryFile = writeWorkflowUsingProvider();
      writeFile(entryFile, `import './workflow';\nimport 'workflow-pkg';\n`);

      const discovered = await createBuilder(testRoot).discoverEntriesPublic(
        [entryFile],
        join(testRoot, 'out')
      );

      expect(discovered.discoveredSerdeFiles).toEqual(
        new Set([normalize(packageIndex), normalize(nestedProvider)])
      );
    });

    it('skips a file that only reads serde symbols', async () => {
      const { packageIndex } = writeProviderPackage(
        `import { WORKFLOW_SERIALIZE } from 'provider-utils';

export const isSerializable = (value) =>
  typeof value?.constructor?.[WORKFLOW_SERIALIZE] === 'function';
`
      );
      const entryFile = join(testRoot, 'src', 'entry.ts');
      writeFile(
        entryFile,
        `import { isSerializable } from 'model-provider';\nvoid isSerializable;\n`
      );

      const discovered = await createBuilder(testRoot).discoverEntriesPublic(
        [entryFile],
        join(testRoot, 'out')
      );

      expect(discovered.discoveredSerdeFiles.has(normalize(packageIndex))).toBe(
        false
      );
    });

    it('leaves the package alone when discoverWorkflowsInNodeModules is false', async () => {
      const { packageIndex } = writeProviderPackage(providerEntry);
      const entryFile = writeWorkflowUsingProvider();

      const discovered = await createBuilder(testRoot, {
        discoverWorkflowsInNodeModules: false,
      }).discoverEntriesPublic([entryFile], join(testRoot, 'out'));

      expect(discovered.discoveredSerdeFiles.has(normalize(packageIndex))).toBe(
        false
      );
    });

    // Only the file the import resolves to is checked, so a class that file
    // only re-exports is not found. These pin that limit, which the
    // `WORKFLOW_DISCOVER_NODE_MODULES` docs describe.
    describe('classes the entry file only re-exports', () => {
      const modelClass = `import { WORKFLOW_DESERIALIZE, WORKFLOW_SERIALIZE } from 'provider-utils';

export class Model {
  static [WORKFLOW_SERIALIZE](model) { return {}; }
  static [WORKFLOW_DESERIALIZE](options) { return new this(); }
}
`;

      function writePackage(name: string, files: Record<string, string>) {
        const packageRoot = join(testRoot, 'node_modules', name);
        writeFile(
          join(packageRoot, 'package.json'),
          JSON.stringify({
            name,
            version: '1.0.0',
            type: 'module',
            sideEffects: false,
            exports: {
              './package.json': './package.json',
              '.': { import: './dist/index.js' },
            },
          })
        );
        for (const [file, source] of Object.entries(files)) {
          writeFile(join(packageRoot, file), source);
        }
        return (file: string) => normalize(join(packageRoot, file));
      }

      function writeWorkflowImporting(specifier: string) {
        const entryFile = join(testRoot, 'src', 'entry.ts');
        writeFile(entryFile, `import './workflow';\n`);
        writeFile(
          join(testRoot, 'src', 'workflow.ts'),
          `import { Model } from '${specifier}';

export async function chat() {
  'use workflow';
  return new Model();
}
`
        );
        return entryFile;
      }

      // `gateway` from `ai`: the class lives in `@ai-sdk/gateway`, which the
      // app reaches only through `ai`.
      it('does not find a class re-exported from another package', async () => {
        const definingPackage = writePackage('defining-pkg', {
          'dist/index.js': modelClass,
        });
        const barrelPackage = writePackage('barrel-pkg', {
          'dist/index.js': `export { Model } from 'defining-pkg';\n`,
        });
        const entryFile = writeWorkflowImporting('barrel-pkg');

        const discovered = await createBuilder(testRoot).discoverEntriesPublic(
          [entryFile],
          join(testRoot, 'out')
        );

        expect(
          discovered.discoveredSerdeFiles.has(barrelPackage('dist/index.js'))
        ).toBe(false);
        expect(
          discovered.discoveredSerdeFiles.has(definingPackage('dist/index.js'))
        ).toBe(false);
      });

      it('finds that class when the defining package is imported directly', async () => {
        const definingPackage = writePackage('defining-pkg', {
          'dist/index.js': modelClass,
        });
        const entryFile = writeWorkflowImporting('defining-pkg');

        const discovered = await createBuilder(testRoot).discoverEntriesPublic(
          [entryFile],
          join(testRoot, 'out')
        );

        expect(
          discovered.discoveredSerdeFiles.has(definingPackage('dist/index.js'))
        ).toBe(true);
      });

      // The shape a bundler's code splitting emits, e.g. tsup's ESM default.
      it('does not find a class re-exported from a code-split chunk', async () => {
        const chunkedPackage = writePackage('chunked-pkg', {
          'dist/index.js': `export { Model } from './chunk-5KXJ2Q4M.js';\n`,
          'dist/chunk-5KXJ2Q4M.js': modelClass,
        });
        const entryFile = writeWorkflowImporting('chunked-pkg');

        const discovered = await createBuilder(testRoot).discoverEntriesPublic(
          [entryFile],
          join(testRoot, 'out')
        );

        expect(
          discovered.discoveredSerdeFiles.has(chunkedPackage('dist/index.js'))
        ).toBe(false);
        expect(
          discovered.discoveredSerdeFiles.has(
            chunkedPackage('dist/chunk-5KXJ2Q4M.js')
          )
        ).toBe(false);
      });
    });
  });

  it('discovers files reached through tsconfig path aliases', async () => {
    const entryFile = join(testRoot, 'src', 'entry.ts');
    const registryFile = join(testRoot, 'src', '_workflows.ts');
    const workflowFile = join(testRoot, 'src', 'workflows', 'workflow.ts');
    const tsconfigFile = join(testRoot, 'tsconfig.json');

    writeFile(
      tsconfigFile,
      JSON.stringify({
        compilerOptions: {
          paths: {
            '@/*': ['./src/*'],
          },
        },
      })
    );
    writeFile(entryFile, `import { allWorkflows } from '@/_workflows';\n`);
    writeFile(
      registryFile,
      `import * as workflow from './workflows/workflow';
export const allWorkflows = { workflow };
`
    );
    writeFile(
      workflowFile,
      `export async function run() {
  'use workflow';
  return 'ok';
}
`
    );

    const discovered = await createBuilder(testRoot).discoverEntriesPublic(
      [entryFile],
      join(testRoot, 'out'),
      tsconfigFile
    );

    expect(discovered.discoveredWorkflows).toEqual(
      new Set([normalize(workflowFile)])
    );
    expect(parentHasChild(normalize(entryFile), normalize(workflowFile))).toBe(
      true
    );
  });

  describe('unresolved import candidates', () => {
    const discover = async (entrySource: string) => {
      const entryFile = join(testRoot, 'src', 'entry.ts');
      const tsconfigFile = join(testRoot, 'tsconfig.json');
      writeFile(
        tsconfigFile,
        JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } } })
      );
      writeFile(entryFile, entrySource);
      const discovered = await createBuilder(testRoot).discoverEntriesPublic(
        [entryFile],
        join(testRoot, 'out'),
        tsconfigFile
      );
      return discovered.unresolvedImportCandidates ?? new Set<string>();
    };

    const src = (...segments: string[]) =>
      normalize(join(testRoot, 'src', ...segments));

    it('records where a missing relative import would resolve', async () => {
      const candidates = await discover(`import './billing/workflow';\n`);

      expect(candidates).toContain(src('billing', 'workflow.ts'));
      expect(candidates).toContain(src('billing', 'workflow', 'index.ts'));
    });

    it('records where a missing tsconfig alias import would resolve', async () => {
      const candidates = await discover(`import '@/billing/workflow';\n`);

      expect(candidates).toContain(src('billing', 'workflow.ts'));
    });

    it('records a missing import written with a source extension as-is', async () => {
      const candidates = await discover(`import './billing/workflow.ts';\n`);

      expect([...candidates]).toEqual([src('billing', 'workflow.ts')]);
    });

    it('records nothing for imports that resolve', async () => {
      writeFile(join(testRoot, 'src', 'helper.ts'), 'export const x = 1;\n');
      writeFile(join(testRoot, 'src', 'styles.css'), 'body {}\n');

      const candidates = await discover(
        `import './helper';\nimport '@/helper';\nimport './styles.css';\n`
      );

      expect([...candidates]).toEqual([]);
    });

    it('records nothing for an unresolved bare package import', async () => {
      const candidates = await discover(`import 'not-installed-package';\n`);

      expect([...candidates]).toEqual([]);
    });

    it('records the TypeScript counterparts of a missing .js import', async () => {
      const candidates = await discover(`import './billing/workflow.js';\n`);

      expect([...candidates]).toEqual([
        src('billing', 'workflow.js'),
        src('billing', 'workflow.ts'),
        src('billing', 'workflow.tsx'),
      ]);
    });
  });

  describe('TypeScript .js import rewriting', () => {
    const workflowSource = `export async function run() {
  'use workflow';
  return 'ok';
}
`;

    it.each([
      ['.js', '.ts'],
      ['.js', '.tsx'],
      ['.jsx', '.tsx'],
      ['.mjs', '.mts'],
      ['.cjs', '.cts'],
    ])('follows a relative "%s" import to the sibling "%s" file', async (written, onDisk) => {
      const entryFile = join(testRoot, 'src', 'entry.ts');
      const workflowFile = join(testRoot, 'src', `workflow${onDisk}`);

      writeFile(entryFile, `import './workflow${written}';\n`);
      writeFile(workflowFile, workflowSource);

      const discovered = await createBuilder(testRoot).discoverEntriesPublic(
        [entryFile],
        join(testRoot, 'out')
      );

      expect(discovered.discoveredWorkflows).toEqual(
        new Set([normalize(workflowFile)])
      );
    });

    it('follows the NodeNext `export * from "./x.js"` re-export shape', async () => {
      const entryFile = join(testRoot, 'src', 'entry.ts');
      const indexFile = join(testRoot, 'src', 'workflows', 'index.ts');
      const workflowFile = join(testRoot, 'src', 'workflows', 'order.ts');

      writeFile(entryFile, `import './workflows';\n`);
      writeFile(indexFile, `export * from './order.js';\n`);
      writeFile(workflowFile, workflowSource);

      const discovered = await createBuilder(testRoot).discoverEntriesPublic(
        [entryFile],
        join(testRoot, 'out')
      );

      expect(discovered.discoveredWorkflows).toEqual(
        new Set([normalize(workflowFile)])
      );
      expect(
        parentHasChild(normalize(indexFile), normalize(workflowFile))
      ).toBe(true);
    });

    it('follows a deep package import written with a .js extension', async () => {
      const entryFile = join(testRoot, 'src', 'entry.ts');
      const packageRoot = join(testRoot, 'node_modules', 'workflow-pkg');
      const workflowFile = join(packageRoot, 'order.ts');

      writeFile(entryFile, `import 'workflow-pkg/order.js';\n`);
      writeFile(
        join(packageRoot, 'package.json'),
        JSON.stringify({
          name: 'workflow-pkg',
          version: '1.0.0',
          dependencies: { workflow: '*' },
        })
      );
      writeFile(workflowFile, workflowSource);

      const discovered = await createBuilder(testRoot).discoverEntriesPublic(
        [entryFile],
        join(testRoot, 'out')
      );

      expect(discovered.discoveredWorkflows).toEqual(
        new Set([normalize(workflowFile)])
      );
    });

    it('keeps resolving to the real .js file when both extensions exist', async () => {
      const entryFile = join(testRoot, 'src', 'entry.ts');
      const jsFile = join(testRoot, 'src', 'workflow.js');
      const tsFile = join(testRoot, 'src', 'workflow.ts');

      writeFile(entryFile, `import './workflow.js';\n`);
      writeFile(jsFile, workflowSource);
      // A stale compiled copy next to the source: the alias is a fallback, so
      // the file the specifier actually names still wins.
      writeFile(tsFile, workflowSource);

      const discovered = await createBuilder(testRoot).discoverEntriesPublic(
        [entryFile],
        join(testRoot, 'out')
      );

      expect(discovered.discoveredWorkflows).toEqual(
        new Set([normalize(jsFile)])
      );
    });
  });

  describe('unresolved imports out of files declaring workflow code', () => {
    const discover = async (files: Record<string, string>) => {
      const entryFile = join(testRoot, 'src', 'entry.ts');
      const tsconfigFile = join(testRoot, 'tsconfig.json');
      writeFile(
        tsconfigFile,
        JSON.stringify({ compilerOptions: { paths: { '@/*': ['./src/*'] } } })
      );
      for (const [relativePath, contents] of Object.entries(files)) {
        writeFile(join(testRoot, relativePath), contents);
      }
      const discovered = await createBuilder(testRoot).discoverEntriesPublic(
        [entryFile],
        join(testRoot, 'out'),
        tsconfigFile
      );
      return (discovered.unresolvedDirectiveImports ?? []).map(
        ({ importer, specifier }) => ({
          importer: normalize(importer),
          specifier,
        })
      );
    };

    const src = (...segments: string[]) =>
      normalize(join(testRoot, 'src', ...segments));

    it('reports a missing relative import out of a "use workflow" file', async () => {
      const unresolved = await discover({
        'src/entry.ts': `import './workflows/order';\n`,
        'src/workflows/order.ts': `import { charge } from './charge';

export async function order() {
  'use workflow';
  return charge();
}
`,
      });

      expect(unresolved).toEqual([
        { importer: src('workflows', 'order.ts'), specifier: './charge' },
      ]);
    });

    it('reports a missing tsconfig alias import out of a "use step" file', async () => {
      const unresolved = await discover({
        'src/entry.ts': `import './steps/charge';\n`,
        'src/steps/charge.ts': `import { gateway } from '@/lib/gateway';

export async function charge() {
  'use step';
  return gateway();
}
`,
      });

      expect(unresolved).toEqual([
        { importer: src('steps', 'charge.ts'), specifier: '@/lib/gateway' },
      ]);
    });

    it('reports nothing when the importer declares no workflow code', async () => {
      const unresolved = await discover({
        'src/entry.ts': `import './page';\n`,
        'src/page.ts': `import './missing';\n`,
      });

      expect(unresolved).toEqual([]);
    });

    it('reports nothing for an import that resolves through the .js alias', async () => {
      const unresolved = await discover({
        'src/entry.ts': `import './workflows/order';\n`,
        'src/workflows/order.ts': `import { charge } from './charge.js';

export async function order() {
  'use workflow';
  return charge();
}
`,
        'src/workflows/charge.ts': `export async function charge() {
  'use step';
  return 1;
}
`,
      });

      expect(unresolved).toEqual([]);
    });

    // `import type { Env } from './env.js'` with only `env.d.ts` on disk is
    // the NodeNext spelling of a type-only import, and `./types` resolves to
    // `types.d.ts` the same way. TypeScript erases both, so nothing else ever
    // objects — and a declaration file cannot hold a `"use workflow"`
    // function, so there is no registration behind it to lose.
    it('reports nothing for a type-only import backed by a declaration file', async () => {
      const unresolved = await discover({
        'src/entry.ts': `import './workflows/order';\n`,
        'src/workflows/order.ts': `import type { Env } from './env.js';
import type { Db } from './lib/db';

export async function order(_env: Env, _db: Db) {
  'use workflow';
  return 1;
}
`,
        'src/workflows/env.d.ts': `export type Env = { url: string };\n`,
        'src/workflows/lib/db.d.ts': `export type Db = { query(): void };\n`,
      });

      expect(unresolved).toEqual([]);
    });

    it.each([
      '.d.mts',
      '.d.cts',
    ])('reports nothing for a declaration file written as %s', async (extension) => {
      const unresolved = await discover({
        'src/entry.ts': `import './workflows/order';\n`,
        'src/workflows/order.ts': `import type { Env } from './env.js';

export async function order(_env: Env) {
  'use workflow';
  return 1;
}
`,
        [`src/workflows/env${extension}`]: `export type Env = string;\n`,
      });

      expect(unresolved).toEqual([]);
    });

    // An agent workflow whose prompt shows a code sample is the ordinary case,
    // and template text is not code.
    it('reports nothing for import-looking text inside a template literal', async () => {
      const unresolved = await discover({
        'src/entry.ts': `import './workflows/agent';\n`,
        'src/workflows/agent.ts': `const SYSTEM = \`Answer with snippets such as:
import { db } from './lib/db'
require('./lib/other')
\`;

export async function agent() {
  'use workflow';
  return SYSTEM;
}
`,
      });

      expect(unresolved).toEqual([]);
    });

    // A catch-all alias matches package names too, and TypeScript falls back
    // to normal package resolution when the substitution misses. The import
    // has no `type` modifier (TypeScript elides it because `Handler` is only
    // used as a type), so discovery still follows it.
    it('reports nothing for a package that only matched a catch-all alias', async () => {
      const entryFile = join(testRoot, 'src', 'entry.ts');
      const tsconfigFile = join(testRoot, 'tsconfig.json');
      writeFile(
        tsconfigFile,
        JSON.stringify({ compilerOptions: { paths: { '*': ['./src/*'] } } })
      );
      writeFile(entryFile, `import './workflows/order';\n`);
      writeFile(
        join(testRoot, 'src', 'workflows', 'order.ts'),
        `import { Handler } from 'aws-lambda';

export async function order(_handler: Handler) {
  'use workflow';
  return 1;
}
`
      );

      const discovered = await createBuilder(testRoot).discoverEntriesPublic(
        [entryFile],
        join(testRoot, 'out'),
        tsconfigFile
      );

      expect(discovered.unresolvedDirectiveImports).toEqual([]);
      // The watcher still learns where it would land, so creating the file
      // later rebuilds.
      expect(discovered.unresolvedImportCandidates).toContain(
        normalize(join(testRoot, 'src', 'aws-lambda.ts'))
      );
    });

    it('reports nothing for assets and uninstalled packages', async () => {
      const unresolved = await discover({
        'src/entry.ts': `import './workflows/order';\n`,
        'src/workflows/order.ts': `import './order.css';
import 'not-installed-package';

export async function order() {
  'use workflow';
  return 1;
}
`,
        'src/workflows/order.css': `.order {}\n`,
      });

      expect(unresolved).toEqual([]);
    });

    it('reports each missing import once, sorted', async () => {
      const unresolved = await discover({
        'src/entry.ts': `import './workflows/order';\nimport './workflows/mail';\n`,
        'src/workflows/order.ts': `import './b';
import './a';

export async function order() {
  'use workflow';
  return 1;
}
`,
        'src/workflows/mail.ts': `import './a';

export async function mail() {
  'use workflow';
  return 1;
}
`,
      });

      expect(unresolved).toEqual([
        { importer: src('workflows', 'mail.ts'), specifier: './a' },
        { importer: src('workflows', 'order.ts'), specifier: './a' },
        { importer: src('workflows', 'order.ts'), specifier: './b' },
      ]);
    });
  });

  it('discovers dotted files reached through tsconfig path aliases', async () => {
    const entryFile = join(testRoot, 'src', 'entry.ts');
    const registryFile = join(testRoot, 'src', 'workflows', 'hello.index.ts');
    const workflowFile = join(testRoot, 'src', 'workflows', 'hello.ts');
    const tsconfigFile = join(testRoot, 'tsconfig.json');

    writeFile(
      tsconfigFile,
      JSON.stringify({
        compilerOptions: {
          paths: {
            '@/*': ['./src/*'],
          },
        },
      })
    );
    writeFile(
      entryFile,
      `import { helloWorkflow } from '@/workflows/hello.index';\n`
    );
    writeFile(registryFile, `export { helloWorkflow } from './hello';\n`);
    writeFile(
      workflowFile,
      `export async function helloWorkflow() {
  'use workflow';
  return 'ok';
}
`
    );

    const discovered = await createBuilder(testRoot).discoverEntriesPublic(
      [entryFile],
      join(testRoot, 'out'),
      tsconfigFile
    );

    expect(discovered.discoveredWorkflows).toEqual(
      new Set([normalize(workflowFile)])
    );
  });

  it('ignores non-source files reached through tsconfig path aliases', async () => {
    const entryFile = join(testRoot, 'src', 'entry.ts');
    const assetFile = join(testRoot, 'src', 'styles', 'app.css');
    const tsconfigFile = join(testRoot, 'tsconfig.json');

    writeFile(
      tsconfigFile,
      JSON.stringify({
        compilerOptions: {
          paths: {
            '@/*': ['./src/*'],
          },
        },
      })
    );
    writeFile(entryFile, `import '@/styles/app.css';\n`);
    writeFile(assetFile, `'use workflow';\n`);

    const discovered = await createBuilder(testRoot).discoverEntriesPublic(
      [entryFile],
      join(testRoot, 'out'),
      tsconfigFile
    );

    expect(discovered.discoveredWorkflows).toEqual(new Set());
    expect(discovered.discoveredFiles).toEqual(new Set([normalize(entryFile)]));
  });

  it('discovers path aliases inherited through tsconfig extends', async () => {
    const entryFile = join(testRoot, 'src', 'entry.ts');
    const workflowFile = join(testRoot, 'src', 'workflows', 'workflow.ts');
    const baseTsconfigFile = join(testRoot, 'tsconfig.base.json');
    const tsconfigFile = join(testRoot, 'tsconfig.json');

    writeFile(
      baseTsconfigFile,
      JSON.stringify({
        compilerOptions: {
          baseUrl: '.',
          paths: {
            '@base/*': ['./src/*'],
          },
        },
      })
    );
    writeFile(
      tsconfigFile,
      JSON.stringify({
        extends: './tsconfig.base.json',
      })
    );
    writeFile(entryFile, `import { run } from '@base/workflows/workflow';\n`);
    writeFile(
      workflowFile,
      `export async function run() {
  'use workflow';
  return 'ok';
}
`
    );

    const discovered = await createBuilder(testRoot).discoverEntriesPublic(
      [entryFile],
      join(testRoot, 'out'),
      tsconfigFile
    );

    expect(discovered.discoveredWorkflows).toEqual(
      new Set([normalize(workflowFile)])
    );
  });

  it('discovers path aliases with multiple wildcards', async () => {
    const entryFile = join(testRoot, 'src', 'entry.ts');
    const workflowFile = join(
      testRoot,
      'src',
      'features',
      'billing',
      'flows',
      'charge.ts'
    );
    const tsconfigFile = join(testRoot, 'tsconfig.json');

    writeFile(
      tsconfigFile,
      JSON.stringify({
        compilerOptions: {
          paths: {
            '@feature/*/workflow/*': ['./src/features/*/flows/*'],
          },
        },
      })
    );
    writeFile(
      entryFile,
      `import { charge } from '@feature/billing/workflow/charge';\n`
    );
    writeFile(
      workflowFile,
      `export async function charge() {
  'use workflow';
  return 'ok';
}
`
    );

    const discovered = await createBuilder(testRoot).discoverEntriesPublic(
      [entryFile],
      join(testRoot, 'out'),
      tsconfigFile
    );

    expect(discovered.discoveredWorkflows).toEqual(
      new Set([normalize(workflowFile)])
    );
  });

  it('ignores imports that only appear inside comments', async () => {
    const entryFile = join(testRoot, 'src', 'entry.ts');
    const registryFile = join(testRoot, 'src', '_workflows.ts');
    const workflowFile = join(testRoot, 'src', 'workflows', 'simple.ts');

    writeFile(entryFile, `import './_workflows';\n`);
    writeFile(
      registryFile,
      `// import * as simple from './workflows/simple';

export const allWorkflows = {
  'workflows/simple.ts': simple,
} as const;
`
    );
    writeFile(
      workflowFile,
      `export async function simple() {
  'use workflow';
}
`
    );

    const discovered = await createBuilder(testRoot).discoverEntriesPublic(
      [entryFile],
      join(testRoot, 'out')
    );

    expect(discovered.discoveredWorkflows).toEqual(new Set());
    expect(discovered.discoveredFiles).toEqual(
      new Set([normalize(entryFile), normalize(registryFile)])
    );
  });

  it('does not treat regex literals as comments', async () => {
    const entryFile = join(testRoot, 'src', 'entry.ts');
    const registryFile = join(testRoot, 'src', '_workflows.ts');
    const workflowFile = join(testRoot, 'src', 'workflows', 'simple.ts');

    writeFile(entryFile, `import './_workflows';\n`);
    writeFile(
      registryFile,
      `const commentStartChars = /[/*]/;
const protocol = /https?:\\/\\//;
import './workflows/simple';
`
    );
    writeFile(
      workflowFile,
      `export async function simple() {
  'use workflow';
}
`
    );

    const discovered = await createBuilder(testRoot).discoverEntriesPublic(
      [entryFile],
      join(testRoot, 'out')
    );

    expect(discovered.discoveredWorkflows).toEqual(
      new Set([normalize(workflowFile)])
    );
  });

  it('uses nearest nested jsconfig aliases in monorepo packages', async () => {
    const rootTsconfigFile = join(testRoot, 'tsconfig.json');
    const packageRoot = join(testRoot, 'packages', 'app');
    const entryFile = join(packageRoot, 'src', 'entry.js');
    const workflowFile = join(packageRoot, 'src', 'workflow.js');

    writeFile(
      rootTsconfigFile,
      JSON.stringify({
        compilerOptions: {
          paths: {
            '@root/*': ['./root/*'],
          },
        },
      })
    );
    writeFile(
      join(packageRoot, 'jsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          paths: {
            '#/*': ['./src/*'],
          },
        },
      })
    );
    writeFile(entryFile, `import { run } from '#/workflow';\n`);
    writeFile(
      workflowFile,
      `export async function run() {
  "use workflow";
  return "ok";
}
`
    );

    const discovered = await createBuilder(testRoot).discoverEntriesPublic(
      [entryFile],
      join(testRoot, 'out')
    );

    expect(discovered.discoveredWorkflows).toEqual(
      new Set([normalize(workflowFile)])
    );
  });

  it('only treats serde files as registration candidates when they define static serde methods', async () => {
    const entryFile = join(testRoot, 'src', 'entry.ts');
    const reducerFile = join(testRoot, 'src', 'reducer.ts');
    const serdeFile = join(testRoot, 'src', 'serde.ts');

    writeFile(
      entryFile,
      `import './reducer';
import './serde';
`
    );
    writeFile(
      reducerFile,
      `import { WORKFLOW_SERIALIZE } from '@workflow/serde';

export function reducer(value: unknown) {
  return value?.constructor?.[WORKFLOW_SERIALIZE];
}
`
    );
    writeFile(
      serdeFile,
      `import { WORKFLOW_SERIALIZE as WS } from '@workflow/serde';

export class Value {
  static classId = 'Value';
  static [WS](value: Value) {
    return value;
  }
}
`
    );

    const discovered = await createBuilder(testRoot).discoverEntriesPublic(
      [entryFile],
      join(testRoot, 'out')
    );

    expect(discovered.discoveredSerdeFiles).toEqual(
      new Set([normalize(serdeFile)])
    );
  });

  it('categorizes step, workflow, and serde usage independently', async () => {
    const entryFile = join(testRoot, 'src', 'entry.ts');
    const stepFile = join(testRoot, 'src', 'step.ts');
    const workflowFile = join(testRoot, 'src', 'workflow.ts');
    const serdeFile = join(testRoot, 'src', 'serde.ts');

    writeFile(
      entryFile,
      `import './step';
import './workflow';
import './serde';
`
    );
    writeFile(
      stepFile,
      `export async function runStep() {
  'use step';
  return 'ok';
}
`
    );
    writeFile(
      workflowFile,
      `export async function runWorkflow() {
  'use workflow';
  return 'ok';
}
`
    );
    writeFile(
      serdeFile,
      `export class Value {
  static classId = 'Value';
  static [Symbol.for('workflow-serialize')](value: Value) {
    return value;
  }
}
`
    );

    const discovered = await createBuilder(testRoot).discoverEntriesPublic(
      [entryFile],
      join(testRoot, 'out')
    );

    expect(discovered.discoveredSteps).toEqual(new Set([normalize(stepFile)]));
    expect(discovered.discoveredWorkflows).toEqual(
      new Set([normalize(workflowFile)])
    );
    expect(discovered.discoveredSerdeFiles).toEqual(
      new Set([normalize(serdeFile)])
    );
  });

  it('ignores serde examples that only appear inside comments', async () => {
    const entryFile = join(testRoot, 'src', 'entry.ts');
    const docsFile = join(testRoot, 'src', 'docs.ts');

    writeFile(entryFile, `import './docs';\n`);
    writeFile(
      docsFile,
      `/**
 * import { WORKFLOW_SERIALIZE } from '@workflow/serde';
 *
 * class Example {
 *   static [WORKFLOW_SERIALIZE](value) {
 *     return value;
 *   }
 * }
 */
export const WORKFLOW_SERIALIZE = Symbol.for('workflow-serialize');
`
    );

    const discovered = await createBuilder(testRoot).discoverEntriesPublic(
      [entryFile],
      join(testRoot, 'out')
    );

    expect(discovered.discoveredSerdeFiles).toEqual(new Set());
  });

  it('ignores serde examples that only appear inside string literals', async () => {
    const entryFile = join(testRoot, 'src', 'entry.ts');
    const messagesFile = join(testRoot, 'src', 'messages.ts');

    writeFile(entryFile, `import './messages';\n`);
    writeFile(
      messagesFile,
      `import { WORKFLOW_SERIALIZE } from '@workflow/serde';

export const hint =
  'Define it as: static [WORKFLOW_SERIALIZE](value) { ... }';
export const symbolHint = "static [Symbol.for('workflow-serialize')](value)";
export const templateHint = \`static [WS](value) for \${WORKFLOW_SERIALIZE.toString()}\`;
`
    );

    const discovered = await createBuilder(testRoot).discoverEntriesPublic(
      [entryFile],
      join(testRoot, 'out')
    );

    expect(discovered.discoveredSerdeFiles).toEqual(new Set());
  });

  it("does not treat the builder's own serde checker as a serde file", async () => {
    // The checker's error messages quote `static [WORKFLOW_SERIALIZE](...)`.
    // It is reachable from any project whose config file imports a framework
    // integration, and bundling it pulls builder-only dependencies (such as
    // the `builtin-modules` JSON import) into every step bundle.
    const entryFile = join(testRoot, 'src', 'entry.ts');
    const checkerFile = join(testRoot, 'src', 'serde-checker.ts');

    writeFile(entryFile, `import './serde-checker';\n`);
    writeFile(
      checkerFile,
      readFileSync(new URL('../src/serde-checker.ts', import.meta.url), 'utf-8')
    );

    const discovered = await createBuilder(testRoot).discoverEntriesPublic(
      [entryFile],
      join(testRoot, 'out')
    );

    expect(discovered.discoveredSerdeFiles).toEqual(new Set());
  });

  describe('TypeScript type-only imports', () => {
    const STEP_SOURCE = `export async function doStep() {
  'use step';
  return 1;
}
export interface StepResult {
  value: number;
}
`;

    const typeOnlyCases: Array<[string, string]> = [
      [
        'typeof import() in a type alias',
        `export type StepModule = typeof import('./step');\n`,
      ],
      [
        'import() in a type annotation',
        `export let result: import('./step').StepResult | undefined;\n`,
      ],
      [
        'import type with named specifiers',
        `import type { StepResult } from './step';\nexport let result: StepResult | undefined;\n`,
      ],
      [
        'import type with a namespace',
        `import type * as step from './step';\nexport let mod: typeof step | undefined;\n`,
      ],
      [
        'import with only inline type specifiers',
        `import { type StepResult, type doStep } from './step';\nexport let result: StepResult | undefined;\nexport let fn: typeof doStep | undefined;\n`,
      ],
      ['export type re-export', `export type { StepResult } from './step';\n`],
      [
        'export with only inline type specifiers',
        `export { type StepResult } from './step';\n`,
      ],
      ['export type star re-export', `export type * from './step';\n`],
    ];

    const runtimeCases: Array<[string, string]> = [
      [
        'a named value import',
        `import { doStep } from './step';\nvoid doStep;\n`,
      ],
      [
        'an import mixing type and value specifiers',
        `import { type StepResult, doStep } from './step';\nexport let result: StepResult | undefined;\nvoid doStep;\n`,
      ],
      ['a side-effect import', `import './step';\n`],
      [
        'a dynamic import',
        `export async function load() {\n  return await import('./step');\n}\n`,
      ],
      ['a require call', `const step = require('./step');\nvoid step;\n`],
      [
        'a module.require call next to type-only syntax',
        `export type StepModule = typeof import('./step');\nconst step = module.require('./step');\nvoid step;\n`,
      ],
      ['a named re-export', `export { doStep } from './step';\n`],
      ['a star re-export', `export * from './step';\n`],
      [
        'a type-only and a runtime import of the same module',
        `export type StepModule = typeof import('./step');\nimport { doStep } from './step';\nvoid doStep;\n`,
      ],
    ];

    const extensions = ['.ts', '.tsx', '.mts', '.cts'];

    async function discoverStepsFrom(
      extension: string,
      importerSource: string
    ): Promise<Set<string>> {
      const entryFile = join(testRoot, 'src', `entry${extension}`);
      const stepFile = join(testRoot, 'src', 'step.ts');
      const jsxLine =
        extension === '.tsx' ? `export const view = <div>{1}</div>;\n` : '';

      writeFile(entryFile, `${importerSource}${jsxLine}`);
      writeFile(stepFile, STEP_SOURCE);

      const discovered = await createBuilder(testRoot).discoverEntriesPublic(
        [entryFile],
        join(testRoot, 'out')
      );
      return discovered.discoveredSteps;
    }

    for (const extension of extensions) {
      describe(`in ${extension} files`, () => {
        it.each(typeOnlyCases)('does not follow %s', async (_, source) => {
          expect(await discoverStepsFrom(extension, source)).toEqual(new Set());
        });

        it.each(runtimeCases)('follows %s', async (_, source) => {
          expect(await discoverStepsFrom(extension, source)).toEqual(
            new Set([normalize(join(testRoot, 'src', 'step.ts'))])
          );
        });
      });
    }

    it('does not discover steps from a typeof import() next to a workflow', async () => {
      const workflowFile = join(testRoot, 'src', 'workflow.ts');
      const stepFile = join(testRoot, 'src', 'unused-step.ts');

      writeFile(
        workflowFile,
        `export type StepModule = typeof import('./unused-step');
export async function example() {
  'use workflow';
  return 'ok';
}
`
      );
      writeFile(stepFile, STEP_SOURCE);

      const discovered = await createBuilder(testRoot).discoverEntriesPublic(
        [workflowFile],
        join(testRoot, 'out')
      );

      expect(discovered.discoveredWorkflows).toEqual(
        new Set([normalize(workflowFile)])
      );
      expect(discovered.discoveredSteps).toEqual(new Set());
    });

    it('does not follow type-only imports in files with decorators', async () => {
      const source = `import type { StepResult } from './step';
function tracked() {
  return (target: unknown) => target;
}
@tracked()
export class Service {
  result: StepResult | undefined;
}
`;
      expect(await discoverStepsFrom('.ts', source)).toEqual(new Set());
    });

    it('follows an import added after a type-only import was discovered', async () => {
      const typeOnlySource = `import type { StepResult } from './step';\nexport let result: StepResult | undefined;\n`;
      expect(await discoverStepsFrom('.ts', typeOnlySource)).toEqual(new Set());

      const runtimeSource = `import type { StepResult } from './step';\nimport { doStep } from './step';\nexport let result: StepResult | undefined;\nvoid doStep;\n`;
      expect(await discoverStepsFrom('.ts', runtimeSource)).toEqual(
        new Set([normalize(join(testRoot, 'src', 'step.ts'))])
      );
    });

    it('still follows imports in .js files', async () => {
      const entryFile = join(testRoot, 'src', 'entry.js');
      const stepFile = join(testRoot, 'src', 'step.ts');

      writeFile(
        entryFile,
        `export async function load() {\n  return await import('./step');\n}\n`
      );
      writeFile(stepFile, STEP_SOURCE);

      const discovered = await createBuilder(testRoot).discoverEntriesPublic(
        [entryFile],
        join(testRoot, 'out')
      );

      expect(discovered.discoveredSteps).toEqual(
        new Set([normalize(stepFile)])
      );
    });

    it('still follows imports in TypeScript files that fail to parse', async () => {
      const entryFile = join(testRoot, 'src', 'entry.ts');
      const stepFile = join(testRoot, 'src', 'step.ts');

      writeFile(entryFile, `import { doStep } from './step';\nconst = ;\n`);
      writeFile(stepFile, STEP_SOURCE);

      const discovered = await createBuilder(testRoot).discoverEntriesPublic(
        [entryFile],
        join(testRoot, 'out')
      );

      expect(discovered.discoveredSteps).toEqual(
        new Set([normalize(stepFile)])
      );
    });
  });

  it('relativizes nested package step registration imports', () => {
    const routeDir = join(testRoot, 'app', '.well-known', 'workflow', 'v1');
    const directPackageFile = join(
      testRoot,
      'node_modules',
      'direct-pkg',
      'step.js'
    );
    const nestedPackageFile = join(
      testRoot,
      'node_modules',
      'parent-pkg',
      'node_modules',
      'nested-pkg',
      'step.js'
    );

    writeFile(
      join(testRoot, 'package.json'),
      JSON.stringify({
        dependencies: {
          'direct-pkg': '1.0.0',
        },
      })
    );
    writeFile(
      join(testRoot, 'node_modules', 'direct-pkg', 'package.json'),
      JSON.stringify({
        name: 'direct-pkg',
        version: '1.0.0',
        exports: {
          './step': './step.js',
        },
      })
    );
    writeFile(directPackageFile, `export const step = true;\n`);
    writeFile(
      join(
        testRoot,
        'node_modules',
        'parent-pkg',
        'node_modules',
        'nested-pkg',
        'package.json'
      ),
      JSON.stringify({
        name: 'nested-pkg',
        version: '1.0.0',
        exports: {
          './step': './step.js',
        },
      })
    );
    writeFile(nestedPackageFile, `export const step = true;\n`);

    const builder = createBuilder(testRoot);
    expect(
      builder.createRouteImportSpecifierPublic(directPackageFile, routeDir)
    ).toBe('direct-pkg/step');
    expect(
      builder.createRouteImportSpecifierPublic(nestedPackageFile, routeDir)
    ).toBe(
      '../../../../node_modules/parent-pkg/node_modules/nested-pkg/step.js'
    );
  });
});
