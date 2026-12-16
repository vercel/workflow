import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Framework-specific dev test configurations
const DEV_TEST_CONFIGS = {
  'nextjs-turbopack': {
    generatedStepRegistrationPath:
      'app/.well-known/workflow/v1/flow/__step_registrations.js',
    generatedWorkflowPath: 'app/.well-known/workflow/v1/flow/route.js',
    apiFilePath: 'app/api/chat/route.ts',
    apiFileImportPath: '../../..',
  },
  'nextjs-webpack': {
    generatedStepRegistrationPath:
      'app/.well-known/workflow/v1/flow/__step_registrations.js',
    generatedWorkflowPath: 'app/.well-known/workflow/v1/flow/route.js',
    apiFilePath: 'app/api/chat/route.ts',
    apiFileImportPath: '../../..',
  },
  nitro: {
    generatedStepRegistrationPath: 'node_modules/.nitro/workflow/steps.mjs',
    generatedWorkflowPath: 'node_modules/.nitro/workflow/workflows.mjs',
    apiFilePath: 'routes/api/chat.post.ts',
    apiFileImportPath: '../..',
  },
  nuxt: {
    generatedStepRegistrationPath: '.nuxt/workflow/steps.mjs',
    generatedWorkflowPath: '.nuxt/workflow/workflows.mjs',
    apiFilePath: 'server/api/chat.post.ts',
    apiFileImportPath: '../..',
  },
  sveltekit: {
    generatedStepRegistrationPath:
      'src/routes/.well-known/workflow/v1/flow/__step_registrations.js',
    generatedWorkflowPath: 'src/routes/.well-known/workflow/v1/flow/+server.js',
    apiFilePath: 'src/routes/api/chat/+server.ts',
    apiFileImportPath: '../../../..',
    workflowsDir: 'src/workflows',
  },
  vite: {
    generatedStepRegistrationPath: 'node_modules/.nitro/workflow/steps.mjs',
    generatedWorkflowPath: 'node_modules/.nitro/workflow/workflows.mjs',
    apiFilePath: 'routes/api/chat.post.ts',
    apiFileImportPath: '../..',
  },
  hono: {
    generatedStepRegistrationPath: 'node_modules/.nitro/workflow/steps.mjs',
    generatedWorkflowPath: 'node_modules/.nitro/workflow/workflows.mjs',
    apiFilePath: './src/index.ts',
    apiFileImportPath: '..',
  },
  express: {
    generatedStepRegistrationPath: 'node_modules/.nitro/workflow/steps.mjs',
    generatedWorkflowPath: 'node_modules/.nitro/workflow/workflows.mjs',
    apiFilePath: './src/index.ts',
    apiFileImportPath: '..',
  },
  fastify: {
    generatedStepRegistrationPath: 'node_modules/.nitro/workflow/steps.mjs',
    generatedWorkflowPath: 'node_modules/.nitro/workflow/workflows.mjs',
    apiFilePath: './src/index.ts',
    apiFileImportPath: '..',
  },
  nest: {
    generatedStepRegistrationPath: '.nestjs/workflow/steps.mjs',
    generatedWorkflowPath: '.nestjs/workflow/workflows.mjs',
    apiFilePath: './src/app.controller.ts',
    apiFileImportPath: '..',
    workflowsDir: 'src/workflows',
  },
  astro: {
    generatedStepRegistrationPath:
      'src/pages/.well-known/workflow/v1/__step_registrations.js',
    generatedWorkflowPath: 'src/pages/.well-known/workflow/v1/flow.js',
    apiFilePath: 'src/pages/api/chat.ts',
    apiFileImportPath: '../..',
    workflowsDir: 'src/workflows',
  },
  'tanstack-start': {
    generatedStepRegistrationPath: 'node_modules/.nitro/workflow/steps.mjs',
    generatedWorkflowPath: 'node_modules/.nitro/workflow/workflows.mjs',
    apiFilePath: 'src/routes/api/chat.ts',
    apiFileImportPath: '../../..',
  },
};

// `pipeline` names the SDK integration and bundler that build the app: the
// unit a bundling bug is specific to. Apps sharing one differ only in the
// server framework mounted on top of the same build.
const STABLE_APPS = [
  {
    name: 'nextjs-turbopack',
    project: 'example-nextjs-workflow-turbopack',
    pipeline: 'next-turbopack',
  },
  {
    name: 'nextjs-webpack',
    project: 'example-nextjs-workflow-webpack',
    pipeline: 'next-webpack',
  },
  { name: 'nitro', project: 'workbench-nitro-workflow', pipeline: 'nitro' },
  {
    name: 'sveltekit',
    project: 'workbench-sveltekit-workflow',
    pipeline: 'sveltekit',
  },
  { name: 'nuxt', project: 'workbench-nuxt-workflow', pipeline: 'nuxt' },
  { name: 'hono', project: 'workbench-hono-workflow', pipeline: 'nitro' },
  { name: 'vite', project: 'workbench-vite-workflow', pipeline: 'vite' },
  { name: 'express', project: 'workbench-express-workflow', pipeline: 'nitro' },
  { name: 'fastify', project: 'workbench-fastify-workflow', pipeline: 'nitro' },
  { name: 'nest', project: 'workbench-nest-workflow', pipeline: 'nest' },
  { name: 'astro', project: 'workbench-astro-workflow', pipeline: 'astro' },
];

// Apps with a Next.js canary leg alongside the stable one.
const CANARY_APPS = ['nextjs-turbopack', 'nextjs-webpack'];

// Each axis of the local matrix is tested where it varies, rather than as a
// full cross-product:
//
// - Framework: every app runs the full suite on the default node:vm engine,
//   in dev and in a production build. This is where bundler and dev-server
//   behaviour differs.
// - VM engine: QuickJS runs the workflow body from a bundle that embeds its
//   WASM (see packages/core/scripts/build-quickjs-assets.js), so it does not
//   vary by framework. The whole suite runs on it on one app,
//   nextjs-turbopack, plus the snapshot leg. Every node leg also runs a few
//   of the suite's tests on QuickJS, chosen per run with start({ runtime })
//   (alsoOnQuickJS in packages/core/e2e/e2e.test.ts). E2E Vercel Prod runs
//   the whole suite on QuickJS on one app per pipeline, where the deployed
//   bundle is the real one.
// - World: world-postgres is the only World here that the runtime loads by
//   package name and that each pipeline bundles with its own externals, so
//   the Postgres lane runs one app per pipeline, plus the QuickJS legs on
//   nextjs-turbopack.
// - Next.js canary: both Next apps in dev and prod, and nextjs-turbopack on
//   Postgres. Node legs only.
//
// Two pull request labels widen an axis back to every app, for a change that
// touches it (see buildMatrices): `e2e-quickjs-all-apps` and
// `e2e-postgres-all-apps`.
function entry(app, { vm = 'node', canary = false, ...overrides } = {}) {
  const variant = canary ? 'canary' : 'stable';
  // tanstack-start has always been labelled without a stable/canary part.
  const unlabelled = app.name === 'tanstack-start';
  return {
    name: app.name,
    project: app.project,
    pipeline: app.pipeline,
    ...DEV_TEST_CONFIGS[app.name],
    ...(canary ? { canary: true } : {}),
    vm,
    runLabel: unlabelled ? vm : `${variant} ${vm}`,
    artifactSuffix: unlabelled ? vm : `${variant}-${vm}`,
    devTests: runsDevTests({ name: app.name, vm, canary }),
    ...overrides,
  };
}

// dev.test.ts exercises the framework's dev server: HMR rebuilds, workflow
// rediscovery and generated step registrations. That is the same on both VM
// engines, so the dev lane runs it on every node leg and on one QuickJS leg
// (stable nextjs-turbopack), which covers a QuickJS run picking up a
// hot-rebuilt workflow bundle. Any other QuickJS leg goes straight to the
// e2e suite.
function runsDevTests({ name, vm, canary }) {
  return vm !== 'quickjs' || (name === 'nextjs-turbopack' && !canary);
}

const ALL_APPS = [
  ...STABLE_APPS,
  {
    name: 'tanstack-start',
    project: 'workbench-tanstack-start-workflow',
    pipeline: 'vite',
  },
];
const app = (name) => ALL_APPS.find((candidate) => candidate.name === name);

// The first app listed for each pipeline stands in for it.
const onePerPipeline = ALL_APPS.filter(
  (candidate, index) =>
    ALL_APPS.findIndex((other) => other.pipeline === candidate.pipeline) ===
    index
);

// A leg before its engine is chosen: an app, on stable or canary Next.js.
const stable = (a) => ({ app: a });
const canary = (a) => ({ app: a, canary: true });
const onEngine = (vm) => (leg) => entry(leg.app, { vm, canary: leg.canary });

// Every app, and a canary leg after each app that has one.
const everyApp = ALL_APPS.flatMap((a) => [
  stable(a),
  ...(CANARY_APPS.includes(a.name) ? [canary(a)] : []),
]);

// QuickJS with VM-memory snapshotting at maximum churn
// (WORKFLOW_SNAPSHOT_THRESHOLD=1 snapshots at every qualifying suspension):
// exercises save/restore/delete and restore + partial-replay determinism.
const snapshotLeg = entry(app('nextjs-turbopack'), {
  vm: 'quickjs',
  snapshotThreshold: '1',
  runLabel: 'quickjs-snapshot',
  artifactSuffix: 'quickjs-snapshot',
});

/**
 * The matrix of each local lane.
 *
 * - `allAppsQuickJS` (label `e2e-quickjs-all-apps`): every leg of every lane
 *   also runs on QuickJS, instead of nextjs-turbopack alone.
 * - `allAppsPostgres` (label `e2e-postgres-all-apps`): the Postgres lane runs
 *   every app and both canary legs, instead of one app per pipeline.
 *
 * With both, each lane is the full cross-product of app and engine.
 */
export function buildMatrices({
  allAppsQuickJS = false,
  allAppsPostgres = false,
} = {}) {
  const lane = (legs) => [
    ...legs.map(onEngine('node')),
    ...(allAppsQuickJS ? legs : [stable(app('nextjs-turbopack'))]).map(
      onEngine('quickjs')
    ),
  ];
  const postgresLegs = allAppsPostgres
    ? everyApp
    : [...onePerPipeline.map(stable), canary(app('nextjs-turbopack'))];
  return {
    dev: { app: lane(everyApp) },
    prod: { app: [...lane(everyApp), snapshotLeg] },
    postgres: { app: [...lane(postgresLegs), snapshotLeg] },
  };
}

const enabled = (value) => value === '1' || value === 'true';

// Print only when run as a script, so the test can import the builder.
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  console.log(
    JSON.stringify(
      buildMatrices({
        allAppsQuickJS: enabled(process.env.E2E_ALL_APPS_QUICKJS),
        allAppsPostgres: enabled(process.env.E2E_ALL_APPS_POSTGRES),
      })
    )
  );
}
