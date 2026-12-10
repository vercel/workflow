import { execFile as execFileOriginal } from 'node:child_process';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path, { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, describe, expect, test } from 'vitest';

const execFile = promisify(execFileOriginal);
const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');

/**
 * Regression test for step registrations being tree-shaken out of the flow
 * route when the app's `package.json` declares `"sideEffects": false`.
 *
 * The flow route imports the generated step registrations module only for
 * the step registrations it runs. That module, and the user's step files,
 * sit under the app's `package.json`, so a root `"sideEffects": false` let
 * the framework bundler drop them: the route shipped without step bodies and
 * every step failed as not registered.
 *
 * Each case builds a minimal app (one workflow calling one step) with the
 * framework's production build, loads only the compiled flow route in a bare
 * Node.js process, and checks that the step registered itself. The fixtures
 * are written inside a workbench app so they resolve its installed
 * dependencies, and removed afterwards.
 */

const STEP_SOURCE = `export async function greet(name) {
  'use step';
  return \`hello \${name}\`;
}

export async function hello(name) {
  'use workflow';
  return await greet(name);
}
`;

// The workflow has to be reachable from an app entrypoint to be discovered.
const START_ROUTE_SOURCE = (
  workflowImport: string
) => `import { start } from 'workflow/api';
import { hello } from '${workflowImport}';

export async function POST() {
  const run = await start(hello, ['side-effects']);
  return Response.json({ runId: run.runId });
}
`;

const REGISTERED_STEPS_MARKER = '__REGISTERED_STEPS__';

// Loads the flow route module and prints the step IDs registered while it
// evaluated. Next.js route bundles evaluate the route's own module only once
// `routeModule.userland` is read.
const HARNESS = `
const [routePath, moduleFormat] = process.argv.slice(1);
const load =
  moduleFormat === 'esm'
    ? import(routePath)
    : Promise.resolve(require(routePath));
load
  .then((mod) => {
    void mod.routeModule?.userland;
    const steps = globalThis[Symbol.for('@workflow/core//registeredSteps')];
    console.log(${JSON.stringify(REGISTERED_STEPS_MARKER)} + JSON.stringify([...(steps?.keys() ?? [])]));
  })
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
`;

const fixtureDirs: string[] = [];

afterAll(async () => {
  await Promise.all(
    fixtureDirs.map((dir) => rm(dir, { recursive: true, force: true }))
  );
});

function getBuildEnv(): NodeJS.ProcessEnv {
  // Strip Vercel env so the builds use the local world and write the
  // framework's own output layout.
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    FORCE_COLOR: '0',
    NODE_ENV: 'production',
  };
  delete env.VERCEL;
  delete env.VERCEL_ENV;
  delete env.VERCEL_DEPLOYMENT_ID;
  delete env.VERCEL_PROJECT_ID;
  return env;
}

async function writeFiles(
  root: string,
  files: Record<string, string>
): Promise<void> {
  for (const [file, contents] of Object.entries(files)) {
    const filePath = path.join(root, file);
    await mkdir(dirname(filePath), { recursive: true });
    await writeFile(filePath, contents);
  }
}

async function createFixture(
  workbench: string,
  files: Record<string, string>
): Promise<{ fixtureDir: string; workbenchDir: string }> {
  const workbenchDir = path.join(repoRoot, 'workbench', workbench);
  const fixtureDir = await mkdtemp(
    path.join(workbenchDir, '.side-effects-false-')
  );
  fixtureDirs.push(fixtureDir);
  await writeFiles(fixtureDir, files);
  return { fixtureDir, workbenchDir };
}

async function readRegisteredSteps(
  fixtureDir: string,
  routePath: string,
  moduleFormat: 'cjs' | 'esm'
): Promise<string[]> {
  await access(routePath);
  const { stdout } = await execFile(
    process.execPath,
    ['-e', HARNESS, routePath, moduleFormat],
    { cwd: fixtureDir, env: getBuildEnv(), timeout: 60_000 }
  );
  const line = stdout
    .split('\n')
    .find((entry) => entry.startsWith(REGISTERED_STEPS_MARKER));
  if (!line) {
    throw new Error(`flow route harness printed no step IDs:\n${stdout}`);
  }
  return JSON.parse(line.slice(REGISTERED_STEPS_MARKER.length)) as string[];
}

describe('step registrations with a root "sideEffects": false', () => {
  test.each([
    { bundler: 'Turbopack', flag: '--turbopack' },
    { bundler: 'webpack', flag: '--webpack' },
  ])(
    'Next.js $bundler keeps the step in the flow route',
    { timeout: 300_000 },
    async ({ flag }) => {
      const { fixtureDir, workbenchDir } = await createFixture(
        'nextjs-turbopack',
        {
          'package.json': JSON.stringify({
            name: 'side-effects-false-next',
            private: true,
            sideEffects: false,
          }),
          'next.config.mjs': `import { withWorkflow } from 'workflow/next';

export default withWorkflow({
  turbopack: { root: ${JSON.stringify(repoRoot)} },
});
`,
          'app/layout.jsx': `export default function RootLayout({ children }) {
  return (
    <html>
      <body>{children}</body>
    </html>
  );
}
`,
          'app/page.jsx': `export default function Page() {
  return <p>side effects</p>;
}
`,
          'app/api/start/route.js': START_ROUTE_SOURCE(
            '../../../workflows/hello.js'
          ),
          'workflows/hello.js': STEP_SOURCE,
        }
      );

      await execFile(
        path.join(workbenchDir, 'node_modules/.bin/next'),
        ['build', flag],
        { cwd: fixtureDir, env: getBuildEnv(), timeout: 240_000 }
      );

      const steps = await readRegisteredSteps(
        fixtureDir,
        path.join(
          fixtureDir,
          '.next/server/app/.well-known/workflow/v1/flow/route.js'
        ),
        'cjs'
      );
      expect(steps).toContain('step//./workflows/hello//greet');
    }
  );

  test(
    'SvelteKit keeps the step in the flow route',
    {
      timeout: 300_000,
    },
    async () => {
      const { fixtureDir, workbenchDir } = await createFixture('sveltekit', {
        'package.json': JSON.stringify({
          name: 'side-effects-false-sveltekit',
          private: true,
          type: 'module',
          sideEffects: false,
        }),
        'vite.config.js': `import node from '@sveltejs/adapter-node';
import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';
import { workflowPlugin } from 'workflow/sveltekit';

export default defineConfig({
  plugins: [workflowPlugin(), sveltekit({ adapter: node() })],
});
`,
        'src/app.html': `<!doctype html>
<html>
  <head>%sveltekit.head%</head>
  <body><div>%sveltekit.body%</div></body>
</html>
`,
        'src/routes/+page.svelte': '<p>side effects</p>\n',
        'src/routes/api/start/+server.js': START_ROUTE_SOURCE(
          '../../../workflows/hello.js'
        ),
        'src/workflows/hello.js': STEP_SOURCE,
      });

      await execFile(
        path.join(workbenchDir, 'node_modules/.bin/vite'),
        ['build'],
        {
          cwd: fixtureDir,
          env: getBuildEnv(),
          timeout: 240_000,
        }
      );

      const steps = await readRegisteredSteps(
        fixtureDir,
        path.join(
          fixtureDir,
          '.svelte-kit/output/server/entries/endpoints/.well-known/workflow/v1/flow/_server.js'
        ),
        'esm'
      );
      expect(steps).toContain('step//./src/workflows/hello//greet');
    }
  );
});
