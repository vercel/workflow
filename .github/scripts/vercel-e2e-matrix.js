// Single source of truth for the Vercel projects the E2E lanes test against,
// and the matrices each Vercel lane in tests.yml runs. The `ci-scope` job
// prints these as step outputs; the lanes read them with fromJSON().

const TEAM_ID = 'team_nO2mCG4W8IxPIeKoSsqwAxxB';

// `pipeline` names the SDK integration and bundler that build the app: the
// unit a bundling bug is specific to. Apps sharing one differ only in the
// server framework mounted on top of the same build.
const PROJECTS = [
  {
    name: 'example',
    'project-id': 'prj_xWq20Dd860HHAfzMjK2Mb6TPVxMa',
    'project-slug': 'example-workflow',
    pipeline: 'cli',
  },
  {
    name: 'nextjs-turbopack',
    'project-id': 'prj_yjkM7UdHliv8bfxZ1sMJQf1pMpdi',
    'project-slug': 'example-nextjs-workflow-turbopack',
    pipeline: 'next-turbopack',
  },
  {
    name: 'nextjs-webpack',
    'project-id': 'prj_avRPBF3eWjh6iDNQgmhH4VOg27h0',
    'project-slug': 'example-nextjs-workflow-webpack',
    pipeline: 'next-webpack',
  },
  {
    name: 'nitro',
    'project-id': 'prj_e7DZirYdLrQKXNrlxg7KmA6ABx8r',
    'project-slug': 'workbench-nitro-workflow',
    pipeline: 'nitro',
  },
  {
    name: 'vite',
    'project-id': 'prj_uLIcNZNDmETulAvj5h0IcDHi5432',
    'project-slug': 'workbench-vite-workflow',
    pipeline: 'vite',
  },
  {
    name: 'nuxt',
    'project-id': 'prj_oTgiz3SGX2fpZuM6E0P38Ts8de6d',
    'project-slug': 'workbench-nuxt-workflow',
    pipeline: 'nuxt',
  },
  {
    name: 'sveltekit',
    'project-id': 'prj_MqnBLm71ceXGSnm3Fs8i8gBnI23G',
    'project-slug': 'workbench-sveltekit-workflow',
    pipeline: 'sveltekit',
  },
  {
    name: 'hono',
    'project-id': 'prj_p0GIEsfl53L7IwVbosPvi9rPSOYW',
    'project-slug': 'workbench-hono-workflow',
    pipeline: 'nitro',
  },
  {
    name: 'express',
    'project-id': 'prj_cCZjpBy92VRbKHHbarDMhOHtkuIr',
    'project-slug': 'workbench-express-workflow',
    pipeline: 'nitro',
  },
  {
    name: 'fastify',
    'project-id': 'prj_5Yap0VDQ633v998iqQ3L3aQ25Cck',
    'project-slug': 'workbench-fastify-workflow',
    pipeline: 'nitro',
  },
  {
    name: 'nest',
    'project-id': 'prj_AV3YrzooDhMlvfmZybqeugHRk48Y',
    'project-slug': 'workbench-nestjs-workflow',
    pipeline: 'nest',
  },
  {
    name: 'astro',
    'project-id': 'prj_YDAXj3K8LM0hgejuIMhioz2yLgTI',
    'project-slug': 'workbench-astro-workflow',
    pipeline: 'astro',
  },
  {
    name: 'tanstack-start',
    'project-id': 'prj_643jeVugTMq5ivsOFQHcbLG1qcnu',
    'project-slug': 'workbench-tanstack-start-workflow',
    pipeline: 'vite',
  },
  {
    name: 'python',
    'project-id': 'prj_MtdPMACTDJnukz8LzWM65Fob0IVU',
    'project-slug': 'workbench-python-workflow',
    pipeline: 'python',
    // Keeps cross-language coverage visible without blocking JavaScript SDK
    // changes while the Python runtime catches up with the current protocol.
    advisory: true,
    // `vm` selects the JS engine the workflow body runs on; the Python app
    // has one runtime, so only the `node` half of the pair is real.
    vms: ['node'],
  },
];

// Workflow VM engines: node:vm (default) and the opt-in QuickJS WASM engine.
// The e2e runner sets WORKFLOW_VM, and start() stamps it into the run's
// executionContext so the deployed handler runs each workflow on that engine.
const VMS = ['node', 'quickjs'];

// Apps that can run on QuickJS at all.
const QUICKJS_CAPABLE_APPS = PROJECTS.filter((app) =>
  (app.vms ?? VMS).includes('quickjs')
);

// Apps the prod lane also runs on QuickJS: the first one listed for each
// pipeline that can run it. Every app runs on node. QuickJS embeds its WASM
// in the bundle (packages/core/scripts/build-quickjs-assets.js), so the engine
// itself does not vary by app; what does is how each pipeline bundles the
// lazily imported engine module, and one app per pipeline covers that. The
// `e2e-quickjs-all-apps` pull request label runs every capable app instead
// (see buildMatrices).
const QUICKJS_APPS = QUICKJS_CAPABLE_APPS.filter(
  (app, index, capable) =>
    capable.findIndex((other) => other.pipeline === app.pipeline) === index
).map((app) => app.name);

// Apps whose WebSocket-transport deployments the WS lane asserts on. Vite is
// here because it resolves `ws`'s absent optional accelerators to a stub
// instead of failing the require, so a build check cannot see the breakage
// and only a masked frame of 48 bytes or more trips it (see
// WORKFLOW_OPTIONAL_WS_NATIVE_MODULES). Every CBOR event frame clears that.
const WS_TRANSPORT_APPS = ['example', 'nextjs-turbopack', 'express', 'vite'];

// The WS lane's apps, so a failure on one transport can be compared against
// the other, and two more build pipelines; see the e2e-vercel-http-transport
// job for why these.
const HTTP_TRANSPORT_APPS = [
  ...WS_TRANSPORT_APPS,
  'nextjs-webpack',
  'sveltekit',
];

// Apps whose dedicated deployment pins spec 8 runs (WORKFLOW_SPEC_VERSION=8),
// for backwards compatibility. Every other Vercel lane runs the default,
// spec 10. Both VMs, since each engine has its own spec 8 orchestrator.
const SPEC8_APPS = ['nextjs-turbopack'];

function project(name) {
  const found = PROJECTS.find((candidate) => candidate.name === name);
  if (!found) {
    throw new Error(`Unknown Vercel E2E project: ${name}`);
  }
  return found;
}

function appEntry({ vms: _vms, pipeline: _pipeline, ...app }) {
  return { advisory: false, ...app };
}

/**
 * The matrix of each Vercel lane. `allAppsQuickJS` (pull request label
 * `e2e-quickjs-all-apps`) runs the prod lane on QuickJS on every app that
 * can, instead of one per pipeline.
 */
function buildMatrices({ allAppsQuickJS = false } = {}) {
  const quickjsApps = allAppsQuickJS
    ? QUICKJS_CAPABLE_APPS.map((app) => app.name)
    : QUICKJS_APPS;
  return {
    'vercel-team-id': TEAM_ID,
    'vercel-projects': Object.fromEntries(
      PROJECTS.map((app) => [app.name, appEntry(app)])
    ),
    'vercel-prod-matrix': {
      include: PROJECTS.flatMap((app) =>
        (app.vms ?? VMS)
          .filter((vm) => vm === 'node' || quickjsApps.includes(app.name))
          .map((vm) => ({ app: appEntry(app), vm }))
      ),
    },
    'vercel-ws-transport-matrix': {
      include: WS_TRANSPORT_APPS.map((name) => ({
        app: appEntry(project(name)),
      })),
    },
    'vercel-http-transport-matrix': {
      include: HTTP_TRANSPORT_APPS.map((name) => ({
        app: appEntry(project(name)),
      })),
    },
    'vercel-spec8-matrix': {
      include: SPEC8_APPS.flatMap((name) => {
        const app = project(name);
        return (app.vms ?? VMS).map((vm) => ({ app: appEntry(app), vm }));
      }),
    },
  };
}

function toGithubOutput(matrices) {
  return Object.entries(matrices)
    .map(
      ([key, value]) =>
        `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`
    )
    .join('\n');
}

const enabled = (value) => value === '1' || value === 'true';

if (require.main === module) {
  console.log(
    toGithubOutput(
      buildMatrices({
        allAppsQuickJS: enabled(process.env.E2E_ALL_APPS_QUICKJS),
      })
    )
  );
}

module.exports = {
  PROJECTS,
  QUICKJS_APPS,
  TEAM_ID,
  buildMatrices,
  toGithubOutput,
};
