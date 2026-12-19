// Exercise the shipping hosted adapter and the installed wheel against
// the same loopback API. Neither process needs production credentials.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { encode } from 'cbor-x';
import { getEventDataPayloadField } from '../../packages/world/dist/index.js';
import {
  encodeFrame,
  V4_FRAME_CONTENT_TYPE,
} from '../../packages/world-vercel/dist/frames.js';
import { createWorld } from '../../packages/world-vercel/dist/index.js';

const [directory, command, ...args] = process.argv.slice(2);
const ids = JSON.parse(readFileSync(join(directory, 'runs.json'), 'utf8'));
const projectConfig = {
  projectId: 'prj_example',
  teamId: 'team_example',
  environment: 'preview',
};
const token = 'fixture-token';
const key = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
const db = new DatabaseSync(join(directory, 'world.db'), { readOnly: true });
const histories = new Map();
function revive(_, value) {
  if (value?.__type === 'Date') return new Date(value.value);
  if (value?.__type === 'Uint8Array') {
    return new Uint8Array(Buffer.from(value.data, 'base64'));
  }
  return value;
}
for (const id of Object.values(ids)) {
  const row = db
    .prepare('SELECT doc,seq,seq_in_band FROM runs WHERE run_id=?')
    .get(id);
  const events = db
    .prepare('SELECT doc FROM events WHERE run_id=? ORDER BY seq')
    .all(id)
    .map(({ doc }) => JSON.parse(doc, revive));
  const run = JSON.parse(row.doc, revive);
  histories.set(id, { run, events, seq: row.seq, seqInBand: row.seq_in_band });
}
db.close();

function frame(event, index) {
  const meta = { ...event };
  // Both date representations have shipped. A consumption mark can
  // ride inside eventData rather than at the event's top level.
  if (index % 2 === 0) meta.createdAt = event.createdAt.toISOString();
  let body = new Uint8Array();
  const field = getEventDataPayloadField(event.eventType);
  if (event.eventData) {
    meta.eventData = { ...event.eventData };
    if (field && meta.eventData[field] instanceof Uint8Array) {
      body = meta.eventData[field];
      delete meta.eventData[field];
    }
    if (meta.consumedThrough !== undefined) {
      meta.eventData.consumedThrough = meta.consumedThrough;
      delete meta.consumedThrough;
    }
  }
  return encodeFrame(meta, body);
}

const cursor = (n) => `after:${n}/+?=`;
const requests = new Map();
let failure;
function serve(req, res) {
  assert.equal(req.method, 'GET');
  const url = new URL(req.url, 'http://localhost');
  const [, mode, v1, workflow, version, ...rest] = url.pathname.split('/');
  assert.equal(`${v1}/${workflow}`, 'v1/workflow');
  assert.equal(
    req.headers.authorization,
    mode === 'anonymous' ? undefined : `Bearer ${token}`
  );
  assert.match(req.headers['x-request-time'], /^\d+$/);
  if (mode === 'trace') {
    assert.equal(
      req.headers.traceparent,
      '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01'
    );
    assert.equal(req.headers.tracestate, 'test=123');
    assert.equal(req.headers.baggage, 'fixture=vercel');
  }
  const count = (requests.get(req.url) ?? 0) + 1;
  requests.set(req.url, count);
  const search = url.searchParams;
  if (version === 'run-key') {
    const id = search.get('runId');
    assert.equal(search.get('projectId'), projectConfig.projectId);
    assert.equal(search.get('teamId'), projectConfig.teamId);
    assert.equal(
      decodeURIComponent(rest[0]),
      histories.get(id).run.deploymentId
    );
    assert.ok(histories.get(id).run.executionContext.features.encryption);
    assert.notEqual(mode, 'explicit');
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        key: mode === 'missing-key' ? null : key.toString('base64'),
      })
    );
    return;
  }
  assert.equal(req.headers['x-vercel-project-id'], projectConfig.projectId);
  assert.equal(req.headers['x-vercel-team-id'], projectConfig.teamId);
  assert.equal(req.headers['x-vercel-environment'], projectConfig.environment);
  const [runs, id, eventsPath] = rest;
  assert.equal(runs, 'runs');
  const history = histories.get(id);
  if (version === 'v2') {
    assert.equal(req.headers.accept, 'application/cbor');
    assert.equal(search.get('remoteRefBehavior'), 'lazy');
    return serveRun(res, mode, history.run);
  }
  assert.equal(version, 'v5');
  assert.equal(eventsPath, 'events');
  servePage(res, mode, search, count, history);
}

function serveRun(res, mode, run) {
  if (mode === 'denied' || mode === 'redirect') {
    res.writeHead(mode === 'denied' ? 403 : 302, {
      location: '/redirect-not-allowed',
    });
    res.end('private server detail');
    return;
  }
  const meta = { ...run };
  if (mode === 'growing') meta.status = 'running';
  if (mode === 'wrong-run') meta.runId = 'wrun_wrong';
  if (mode === 'expired') meta.expiredAt = new Date(Date.now() - 60000);
  if (mode === 'json') meta.expiredAt = new Date(Date.now() + 86400000);
  if (mode === 'json') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(meta));
  } else {
    res.setHeader('content-type', 'application/cbor');
    res.end(encode(meta));
  }
}

function servePage(res, mode, search, count, { events, seq, seqInBand }) {
  assert.equal(search.get('remoteRefBehavior'), 'resolve');
  assert.equal(search.get('sortOrder'), 'asc');
  const limit = Number(search.get('limit'));
  assert.ok(limit > 0 && limit <= 128);
  const offset = search.has('cursor')
    ? Number(search.get('cursor').split(':')[1].split('/')[0])
    : 0;
  if (offset) assert.equal(search.get('cursor'), cursor(offset));
  if (mode === 'transient' && !offset && count === 1) {
    res.writeHead(429, { 'retry-after': '0' });
    res.end();
    return;
  }
  const end = Math.min(seq, offset + Math.min(2, limit));
  const finish = sentinel(res, mode, offset, end, seq, seqInBand);
  const page = events.slice(offset, end).map((e, i) => frame(e, offset + i));
  if (mode === 'gap') page[0] = frame(events[1], 0);
  if (mode === 'stream-error')
    page.push(
      encodeFrame(
        {
          _error: 1,
          code: 'payload-missing',
          message: 'private server detail',
        },
        new Uint8Array()
      )
    );
  page.push(encodeFrame(finish, new Uint8Array()));
  res.setHeader('content-type', V4_FRAME_CONTENT_TYPE);
  const data = Buffer.concat(page);
  // Split a length prefix, and truncate the second page on its first try.
  res.write(data.subarray(0, 2));
  res.end(
    data.subarray(
      2,
      mode === 'transient' && offset === 2 && count === 1 ? -3 : undefined
    )
  );
}

function sentinel(res, mode, offset, end, seq, seqInBand) {
  const snapshot = { seq, seqInBand };
  if (mode === 'growing' && !offset) {
    snapshot.seq--;
    snapshot.seqInBand--;
  }
  if (mode === 'regress' && offset) snapshot.seqInBand--;
  if (mode === 'invalid') snapshot.seqInBand = seq + 1;
  const finish = {
    _end: 1,
    hasMore: end < seq,
    next: cursor(mode === 'repeat' ? 2 : end),
  };
  if (mode === 'short') finish.hasMore = false;
  if (mode === 'headers') {
    res.setHeader('x-wf-snapshot-seq', seq);
    res.setHeader('x-wf-snapshot-seq-in-band', seqInBand);
  } else if (mode !== 'no-snapshot') finish.snapshot = snapshot;
  return finish;
}

const server = createServer((req, res) => {
  try {
    serve(req, res);
  } catch (e) {
    failure ??= e;
    res.writeHead(400);
    res.end();
  }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const origin = `http://127.0.0.1:${server.address().port}`;
try {
  const peer = createWorld({
    token,
    projectConfig,
    vercelApiUrl: `${origin}/peer`,
  });
  for (const [runId, { run, events, seq, seqInBand }] of histories) {
    const meta = await peer.runs.get(runId, { resolveData: 'none' });
    assert.equal(meta.status, run.status);
    const observed = [];
    let after;
    do {
      const page = await peer.events.list({
        runId,
        specVersion: run.specVersion,
        resolveData: 'all',
        pagination: { limit: 128, sortOrder: 'asc', cursor: after },
      });
      assert.deepEqual(page.snapshot, { seq, seqInBand });
      observed.push(...page.data);
      after = page.hasMore ? page.cursor : null;
    } while (after);
    assert.deepEqual(
      observed.map((e) => e.eventId),
      events.map((e) => e.eventId)
    );
    for (const [i, event] of events.entries()) {
      const field = getEventDataPayloadField(event.eventType);
      if (field)
        assert.deepEqual(
          observed[i].eventData?.[field],
          event.eventData?.[field]
        );
    }
    if (run.executionContext.features.encryption) {
      assert.deepEqual(
        Buffer.from(await peer.getEncryptionKeyForRun(meta)),
        key
      );
    }
  }
  const child = spawn(command, [...args, directory, origin], {
    stdio: 'inherit',
  });
  const [status] = await once(child, 'exit');
  if (failure) throw failure;
  assert.equal(status, 0);
  assert.ok(
    [...requests].some(
      ([url, n]) =>
        url.includes('/transient/') && url.includes('cursor=') && n === 2
    )
  );
} finally {
  server.close();
}
