#!/usr/bin/env node
/**
 * Point `/docs` at the latest published release before `next build`.
 *
 * Modeled on how nextjs.org builds its docs: the site serves the docs of the
 * latest *published* release at `/docs` and the unreleased docs from the
 * default branch under `/canary/docs`. Like nextjs.org, there is one copy of
 * the docs per major and none per minor or patch: what changed inside a major
 * is in the release notes at `/changelog`.
 *
 * The release content comes from the published `workflow` npm tarball, whose
 * `docs/` directory is exactly `docs/content/docs/v<major>` (and
 * `docs/worlds/` is `docs/content/worlds/v<major>`) at release time, so `/docs`
 * can never describe something that has not shipped.
 *
 * Channels (`WORKFLOW_DOCS_CHANNEL`), which decide what `/docs` renders:
 *   - `release` (default on production deployments): `/docs` and `/worlds`
 *     render the `latest` release.
 *   - `main` (default everywhere else): `/docs` renders the working tree, so
 *     previews show the change under review. Nothing is fetched.
 *
 * A release commit's production build starts while that release is still being
 * published, so when the working tree's `workflow` version is newer than npm's
 * `latest`, the release channel waits for npm to catch up before reading it.
 *
 * Canary (`/canary/docs`) is a copy of the working tree's docs in
 * `content/canary/docs`. Every Vercel deployment has it, previews included, so
 * each pull request's preview shows the canary docs as production will serve
 * them after the merge, and the preview smoke checks cover the route. Local
 * builds on the `main` channel skip it unless run with `--canary`.
 *
 * `WORKFLOW_DOCS_SKIP_VERSION_SYNC=1` skips the script entirely.
 *
 * The `release` channel overwrites tracked files under `content/` and
 * `lib/geistdocs/docs-release.json`, so outside a Vercel build it only runs
 * with `--allow-overwrite`.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_NAME = 'workflow';
const REGISTRY_URL = 'https://registry.npmjs.org';

const docsRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..'
);
const contentDir = path.join(docsRoot, 'content');
const canaryDir = path.join(contentDir, 'canary');
const releaseFile = path.join(
  docsRoot,
  'lib',
  'geistdocs',
  'docs-release.json'
);

const workflowPackageJson = path.resolve(
  docsRoot,
  '..',
  'packages',
  'workflow',
  'package.json'
);

// A Release workflow run takes about 11 minutes end to end, and the publish
// is not its last step.
const RELEASE_WAIT_TIMEOUT_MS = 20 * 60_000;
const RELEASE_WAIT_INTERVAL_MS = 15_000;

const STABLE_VERSION_RE = /^(\d+)\.(\d+)\.(\d+)$/;

/** Parse a stable `x.y.z` version; prereleases and malformed versions are null. */
export function parseStableVersion(version) {
  const match = STABLE_VERSION_RE.exec(version ?? '');
  if (!match) return null;
  const [, major, minor, patch] = match;
  return {
    version,
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
  };
}

/** True when stable version `a` is newer than stable version `b`. */
export function isNewerVersion(a, b) {
  return (a.major - b.major || a.minor - b.minor || a.patch - b.patch) > 0;
}

/**
 * The npm `latest` release to pin `/docs` to, waiting for a release that is
 * mid-publish.
 *
 * The production deployment of a release commit and the Release workflow that
 * publishes it start from the same push, and the build reaches npm first. The
 * working tree then carries a `workflow` version newer than npm's `latest`,
 * which only happens between a version bump landing and its publish, so poll
 * until npm has it. If it never arrives (the publish failed), fall back to the
 * release that is on npm: `/docs` still describes what is published.
 */
export async function resolvePublishedRelease({
  treeVersion,
  fetchLatest,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  timeoutMs = RELEASE_WAIT_TIMEOUT_MS,
  intervalMs = RELEASE_WAIT_INTERVAL_MS,
  log = console.log,
}) {
  const expected = parseStableVersion(treeVersion);
  let waitedMs = 0;
  for (;;) {
    const result = await fetchLatest();
    const current = parseStableVersion(result.latest);
    if (!current) {
      throw new Error(
        `The "latest" dist-tag (${result.latest}) is not a stable x.y.z version`
      );
    }
    // A prerelease working tree (a new major baking on main) never waits.
    if (!expected || !isNewerVersion(expected, current)) {
      return { ...result, current };
    }
    if (waitedMs >= timeoutMs) {
      log(
        `[docs release] ${PACKAGE_NAME}@${expected.version} did not reach npm within ${Math.round(timeoutMs / 60_000)} minutes; pinning /docs to ${current.version}`
      );
      return { ...result, current };
    }
    if (waitedMs === 0) {
      log(
        `[docs release] waiting for ${PACKAGE_NAME}@${expected.version} to be published (npm latest is ${current.version})`
      );
    }
    await sleep(intervalMs);
    waitedMs += intervalMs;
  }
}

/**
 * Whether to serve the working tree's docs at `/canary/docs`: always on the
 * release channel (where `/docs` no longer shows them) and on every Vercel
 * deployment, and on request for a local build.
 */
export function shouldSyncCanary({
  channel,
  env = process.env,
  argv = process.argv,
}) {
  return (
    channel === 'release' || env.VERCEL === '1' || argv.includes('--canary')
  );
}

/** Resolve the channel from the environment, defaulting by deployment type. */
export function resolveChannel(env = process.env) {
  const channel =
    env.WORKFLOW_DOCS_CHANNEL ||
    (env.VERCEL_ENV === 'production' ? 'release' : 'main');
  if (channel !== 'release' && channel !== 'main') {
    throw new Error(
      `WORKFLOW_DOCS_CHANNEL must be "release" or "main", got "${channel}"`
    );
  }
  return channel;
}

async function fetchPackument() {
  const response = await fetch(`${REGISTRY_URL}/${PACKAGE_NAME}`, {
    headers: { accept: 'application/vnd.npm.install-v1+json' },
  });
  if (!response.ok) {
    throw new Error(
      `Fetching ${PACKAGE_NAME} from the npm registry failed: ${response.status} ${response.statusText}`
    );
  }
  return response.json();
}

/** Download a published tarball and return the extracted `package/docs` path. */
async function extractPublishedDocs(packument, version, workDir) {
  const tarballUrl = packument.versions?.[version]?.dist?.tarball;
  if (!tarballUrl) {
    throw new Error(
      `${PACKAGE_NAME}@${version} has no tarball in the registry`
    );
  }
  const response = await fetch(tarballUrl);
  if (!response.ok) {
    throw new Error(
      `Downloading ${tarballUrl} failed: ${response.status} ${response.statusText}`
    );
  }
  const target = path.join(workDir, version);
  fs.mkdirSync(target, { recursive: true });
  const tarball = path.join(workDir, `${version}.tgz`);
  fs.writeFileSync(tarball, Buffer.from(await response.arrayBuffer()));
  execFileSync('tar', ['-xzf', tarball, '-C', target, 'package/docs']);
  const docs = path.join(target, 'package', 'docs');
  if (!fs.existsSync(docs)) {
    throw new Error(
      `${PACKAGE_NAME}@${version} does not ship a docs directory`
    );
  }
  return docs;
}

/** Copy a published `docs/` tree, leaving out the bundled World pages. */
function copyDocsTree(publishedDocs, destination) {
  fs.rmSync(destination, { recursive: true, force: true });
  fs.cpSync(publishedDocs, destination, {
    recursive: true,
    filter: (source) =>
      path.relative(publishedDocs, source).split(path.sep)[0] !== 'worlds',
  });
}

function cleanCanaryDir() {
  fs.mkdirSync(canaryDir, { recursive: true });
  for (const entry of fs.readdirSync(canaryDir)) {
    if (entry === '.gitkeep') continue;
    fs.rmSync(path.join(canaryDir, entry), { recursive: true, force: true });
  }
}

/** Copy the working tree's docs to `content/canary/docs`. */
function syncCanary(workingTreeDocsDir) {
  fs.cpSync(workingTreeDocsDir, path.join(canaryDir, 'docs'), {
    recursive: true,
  });
}

/** The working tree's docs for the newest major: the highest `docs/v<N>`. */
function currentMajorDocsDir() {
  const docsDir = path.join(contentDir, 'docs');
  const majors = fs
    .readdirSync(docsDir)
    .map((entry) => /^v(\d+)$/.exec(entry)?.[1])
    .filter(Boolean)
    .map(Number);
  if (majors.length === 0) {
    throw new Error('content/docs has no v<major> directory');
  }
  return path.join(docsDir, `v${Math.max(...majors)}`);
}

async function main() {
  if (process.env.WORKFLOW_DOCS_SKIP_VERSION_SYNC === '1') {
    console.log('[docs release] WORKFLOW_DOCS_SKIP_VERSION_SYNC=1, skipping');
    return;
  }

  cleanCanaryDir();

  const channel = resolveChannel();
  if (channel === 'main') {
    if (shouldSyncCanary({ channel })) {
      syncCanary(currentMajorDocsDir());
      console.log(
        '[docs release] /docs serves the working tree (main channel), also copied to /canary/docs'
      );
    } else {
      console.log(
        '[docs release] /docs serves the working tree (main channel)'
      );
    }
    return;
  }

  const allowOverwrite =
    process.env.VERCEL === '1' || process.argv.includes('--allow-overwrite');
  if (!allowOverwrite) {
    throw new Error(
      'The release channel replaces content/docs and content/worlds with the published release. ' +
        'Re-run with --allow-overwrite to do that outside a Vercel build.'
    );
  }

  const { packument, current } = await resolvePublishedRelease({
    treeVersion: JSON.parse(fs.readFileSync(workflowPackageJson, 'utf8'))
      .version,
    fetchLatest: async () => {
      const fetched = await fetchPackument();
      return { packument: fetched, latest: fetched['dist-tags']?.latest };
    },
  });

  const currentDocsDir = path.join(contentDir, 'docs', `v${current.major}`);
  const currentWorldsDir = path.join(contentDir, 'worlds', `v${current.major}`);
  if (!fs.existsSync(currentDocsDir)) {
    throw new Error(
      `${path.relative(docsRoot, currentDocsDir)} does not exist for the latest release ${current.version}`
    );
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-docs-'));
  try {
    const publishedDocs = await extractPublishedDocs(
      packument,
      current.version,
      workDir
    );

    // Keep the unreleased docs reachable under /canary/docs before the
    // working tree is replaced by the published release.
    syncCanary(currentDocsDir);

    copyDocsTree(publishedDocs, currentDocsDir);
    const publishedWorlds = path.join(publishedDocs, 'worlds');
    if (fs.existsSync(publishedWorlds)) {
      fs.rmSync(currentWorldsDir, { recursive: true, force: true });
      fs.cpSync(publishedWorlds, currentWorldsDir, { recursive: true });
    }

    // The site reads this to name the release `/docs` describes.
    fs.writeFileSync(
      releaseFile,
      `${JSON.stringify({ version: current.version }, null, 2)}\n`
    );
    console.log(
      `[docs release] /docs pinned to ${PACKAGE_NAME}@${current.version}; working tree served at /canary/docs`
    );
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
  // Any failure fails the build. Only the release channel can fail after the
  // early checks, and falling back to the working tree there would let /docs
  // race ahead of the published release again.
  main().catch((error) => {
    console.error(
      `[docs release] ${error instanceof Error ? error.message : String(error)}`
    );
    process.exit(1);
  });
}
