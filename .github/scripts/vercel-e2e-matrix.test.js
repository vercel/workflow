const assert = require('node:assert/strict');
const test = require('node:test');

const {
  PROJECTS,
  QUICKJS_APPS,
  buildMatrices,
  toGithubOutput,
} = require('./vercel-e2e-matrix.js');

const matrices = buildMatrices();

function names(matrix) {
  return matrix.include.map(({ app, vm }) =>
    vm ? `${app.name}/${vm}` : app.name
  );
}

test('project names, IDs, and slugs are unique', () => {
  for (const key of ['name', 'project-id', 'project-slug']) {
    const values = PROJECTS.map((app) => app[key]);
    assert.equal(new Set(values).size, values.length, key);
  }
});

test('the prod lane runs every app on node, and one app per pipeline on QuickJS', () => {
  const prod = names(matrices['vercel-prod-matrix']);
  assert.deepEqual(
    prod.filter((name) => name.endsWith('/node')),
    PROJECTS.map((app) => `${app.name}/node`)
  );
  assert.deepEqual(
    prod.filter((name) => name.endsWith('/quickjs')),
    PROJECTS.filter((app) => QUICKJS_APPS.includes(app.name)).map(
      (app) => `${app.name}/quickjs`
    )
  );
  // A pipeline added with a new app gets a QuickJS leg without anyone
  // having to remember to list it.
  const quickjsCapable = PROJECTS.filter(
    (app) => !app.vms || app.vms.includes('quickjs')
  );
  assert.deepEqual(
    PROJECTS.filter((app) => prod.includes(`${app.name}/quickjs`))
      .map((app) => app.pipeline)
      .sort(),
    [...new Set(quickjsCapable.map((app) => app.pipeline))].sort()
  );
  assert.ok(!prod.includes('python/quickjs'));
  const advisory = matrices['vercel-prod-matrix'].include
    .filter(({ app }) => app.advisory)
    .map(({ app }) => app.name);
  assert.deepEqual(advisory, ['python']);
});

test('the all-apps QuickJS option runs the prod lane on both VMs on every app', () => {
  const widened = buildMatrices({ allAppsQuickJS: true });
  assert.deepEqual(
    names(widened['vercel-prod-matrix']),
    PROJECTS.flatMap((app) =>
      (app.vms ?? ['node', 'quickjs']).map((vm) => `${app.name}/${vm}`)
    )
  );
  // Only the prod lane widens.
  const { 'vercel-prod-matrix': _prod, ...others } = widened;
  const { 'vercel-prod-matrix': _defaultProd, ...defaults } = matrices;
  assert.deepEqual(others, defaults);
});

test('the HTTP transport lane runs the WS lane apps and two more pipelines', () => {
  const ws = names(matrices['vercel-ws-transport-matrix']);
  assert.deepEqual(ws, ['example', 'nextjs-turbopack', 'express', 'vite']);
  const http = names(matrices['vercel-http-transport-matrix']);
  assert.deepEqual(http, [...ws, 'nextjs-webpack', 'sveltekit']);
  // Each deploy covers a build pipeline no other one in the lane does.
  const pipelines = http.map(
    (name) => PROJECTS.find((app) => app.name === name).pipeline
  );
  assert.equal(new Set(pipelines).size, pipelines.length);
});

test('the spec 8 lane runs its app on both VMs', () => {
  assert.deepEqual(names(matrices['vercel-spec8-matrix']), [
    'nextjs-turbopack/node',
    'nextjs-turbopack/quickjs',
  ]);
});

test('matrix entries carry no lane-internal fields', () => {
  for (const { app } of matrices['vercel-prod-matrix'].include) {
    assert.deepEqual(Object.keys(app).sort(), [
      'advisory',
      'name',
      'project-id',
      'project-slug',
    ]);
  }
});

test('outputs are single-line key=value pairs', () => {
  const lines = toGithubOutput(matrices).split('\n');
  assert.deepEqual(
    lines.map((line) => line.slice(0, line.indexOf('='))),
    Object.keys(matrices)
  );
  assert.equal(
    JSON.parse(lines[1].slice(lines[1].indexOf('=') + 1))['nextjs-turbopack'][
      'project-id'
    ],
    'prj_yjkM7UdHliv8bfxZ1sMJQf1pMpdi'
  );
});
