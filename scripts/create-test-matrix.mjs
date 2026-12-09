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

const STABLE_APPS = [
  { name: 'nextjs-turbopack', project: 'example-nextjs-workflow-turbopack' },
  { name: 'nextjs-webpack', project: 'example-nextjs-workflow-webpack' },
  { name: 'nitro', project: 'workbench-nitro-workflow' },
  { name: 'sveltekit', project: 'workbench-sveltekit-workflow' },
  { name: 'nuxt', project: 'workbench-nuxt-workflow' },
  { name: 'hono', project: 'workbench-hono-workflow' },
  { name: 'vite', project: 'workbench-vite-workflow' },
  { name: 'express', project: 'workbench-express-workflow' },
  { name: 'fastify', project: 'workbench-fastify-workflow' },
  { name: 'nest', project: 'workbench-nest-workflow' },
  { name: 'astro', project: 'workbench-astro-workflow' },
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
//   vary by framework. It runs on one app, nextjs-turbopack, plus the
//   snapshot leg. E2E Vercel Prod keeps QuickJS on a wider set of apps, where
//   the deployed bundle is the real one.
// - World: world-postgres is the same package whichever framework loads it,
//   so the Postgres lane runs the engines on nextjs-turbopack and one app per
//   other build pipeline (nitro, express).
// - Next.js canary: dev and prod, node only.
function entry(app, { vm = 'node', canary = false, ...overrides } = {}) {
  const variant = canary ? 'canary' : 'stable';
  // tanstack-start has always been labelled without a stable/canary part.
  const unlabelled = app.name === 'tanstack-start';
  return {
    name: app.name,
    project: app.project,
    ...DEV_TEST_CONFIGS[app.name],
    ...(canary ? { canary: true } : {}),
    vm,
    runLabel: unlabelled ? vm : `${variant} ${vm}`,
    artifactSuffix: unlabelled ? vm : `${variant}-${vm}`,
    ...overrides,
  };
}

const ALL_APPS = [
  ...STABLE_APPS,
  { name: 'tanstack-start', project: 'workbench-tanstack-start-workflow' },
];
const app = (name) => ALL_APPS.find((candidate) => candidate.name === name);

const nodeLegs = ALL_APPS.flatMap((a) => [
  entry(a),
  ...(CANARY_APPS.includes(a.name) ? [entry(a, { canary: true })] : []),
]);
const quickjsLeg = entry(app('nextjs-turbopack'), { vm: 'quickjs' });
// QuickJS with VM-memory snapshotting at maximum churn
// (WORKFLOW_SNAPSHOT_THRESHOLD=1 snapshots at every qualifying suspension):
// exercises save/restore/delete and restore + partial-replay determinism.
const snapshotLeg = entry(app('nextjs-turbopack'), {
  vm: 'quickjs',
  snapshotThreshold: '1',
  runLabel: 'quickjs-snapshot',
  artifactSuffix: 'quickjs-snapshot',
});

const matrices = {
  dev: { app: [...nodeLegs, quickjsLeg] },
  prod: { app: [...nodeLegs, quickjsLeg, snapshotLeg] },
  postgres: {
    app: [
      entry(app('nextjs-turbopack')),
      quickjsLeg,
      snapshotLeg,
      entry(app('nitro')),
      entry(app('express')),
    ],
  },
};

console.log(JSON.stringify(matrices));
