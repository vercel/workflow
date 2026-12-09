#!/usr/bin/env node
/**
 * Materialize release-pinned docs content before `next build`.
 *
 * Modeled on how nextjs.org builds its docs: the site serves the docs of the
 * latest *published* release at `/docs`, unreleased docs from the default
 * branch under `/canary/docs`, and older releases under a version prefix. The
 * content for each slot is fetched from the published `workflow` npm tarball,
 * whose `docs/` directory is exactly `docs/content/docs/v<major>` (and
 * `docs/worlds/` is `docs/content/worlds/v<major>`) at release time, so a
 * pinned page can never describe something that has not shipped.
 *
 * Channels (`WORKFLOW_DOCS_CHANNEL`):
 *   - `release` (default on production deployments): `/docs` and `/worlds`
 *     render the `latest` release, the working tree's docs move to
 *     `content/versions/canary`, and each earlier minor of the same major is
 *     written to `content/versions/v<major>.<minor>`.
 *   - `main` (default everywhere else): `/docs` renders the working tree, so
 *     previews show the change under review. Earlier minors are still synced.
 *
 * Other environment variables:
 *   - `WORKFLOW_DOCS_ARCHIVED_MINORS`: how many earlier minors to keep
 *     (default: all minors of the current major; `0` disables them).
 *   - `WORKFLOW_DOCS_SKIP_VERSION_SYNC=1`: skip the sync entirely (offline).
 *
 * The `release` channel overwrites tracked files under `content/`, so outside
 * a Vercel build it only runs with `--allow-overwrite`.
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
const versionsDir = path.join(contentDir, 'versions');

const STABLE_VERSION_RE = /^(\d+)\.(\d+)\.(\d+)$/;

/** Parse a stable `x.y.z` version; prereleases and malformed versions are null. */
export function parseStableVersion(version) {
  const match = STABLE_VERSION_RE.exec(version);
  if (!match) return null;
  const [, major, minor, patch] = match;
  return {
    version,
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
  };
}

/** The route segment and directory name a pinned minor is served under. */
export function archivedVersionId({ major, minor }) {
  return `v${major}.${minor}`;
}

/**
 * Pick the release served at `/docs` and the earlier minors to archive: the
 * newest stable patch of every earlier minor in the same major, newest first.
 */
export function selectDocsVersions({
  versions,
  latest,
  maxArchivedMinors = Number.POSITIVE_INFINITY,
}) {
  const current = parseStableVersion(latest);
  if (!current) {
    throw new Error(
      `The "latest" dist-tag (${latest}) is not a stable x.y.z version`
    );
  }

  const newestPatchByMinor = new Map();
  for (const candidate of versions) {
    const parsed = parseStableVersion(candidate);
    if (
      !parsed ||
      parsed.major !== current.major ||
      parsed.minor >= current.minor
    ) {
      continue;
    }
    const existing = newestPatchByMinor.get(parsed.minor);
    if (!existing || parsed.patch > existing.patch) {
      newestPatchByMinor.set(parsed.minor, parsed);
    }
  }

  const archived = [...newestPatchByMinor.values()]
    .sort((a, b) => b.minor - a.minor)
    .slice(0, maxArchivedMinors)
    .map((parsed) => ({ id: archivedVersionId(parsed), ...parsed }));

  return { current, archived };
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

export function resolveMaxArchivedMinors(env = process.env) {
  const raw = env.WORKFLOW_DOCS_ARCHIVED_MINORS;
  if (raw === undefined || raw === '' || raw === 'all') {
    return Number.POSITIVE_INFINITY;
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(
      `WORKFLOW_DOCS_ARCHIVED_MINORS must be a non-negative integer or "all", got "${raw}"`
    );
  }
  return parsed;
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

function writeVersionMeta(versionDir, title) {
  fs.writeFileSync(
    path.join(versionDir, 'meta.json'),
    `${JSON.stringify({ title }, null, 2)}\n`
  );
}

function cleanVersionsDir() {
  fs.mkdirSync(versionsDir, { recursive: true });
  for (const entry of fs.readdirSync(versionsDir)) {
    if (entry === '.gitkeep') continue;
    fs.rmSync(path.join(versionsDir, entry), { recursive: true, force: true });
  }
}

async function main() {
  if (process.env.WORKFLOW_DOCS_SKIP_VERSION_SYNC === '1') {
    console.log('[docs versions] WORKFLOW_DOCS_SKIP_VERSION_SYNC=1, skipping');
    return;
  }

  const channel = resolveChannel();
  const allowOverwrite =
    process.env.VERCEL === '1' || process.argv.includes('--allow-overwrite');
  if (channel === 'release' && !allowOverwrite) {
    throw new Error(
      'The release channel replaces content/docs and content/worlds with the published release. ' +
        'Re-run with --allow-overwrite to do that outside a Vercel build.'
    );
  }

  const packument = await fetchPackument();
  const latest = packument['dist-tags']?.latest;
  const { current, archived } = selectDocsVersions({
    versions: Object.keys(packument.versions ?? {}),
    latest,
    maxArchivedMinors: resolveMaxArchivedMinors(),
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
    cleanVersionsDir();

    if (channel === 'release') {
      // Keep the unreleased docs reachable under /canary/docs before the
      // working tree is replaced by the published release.
      const canaryDir = path.join(versionsDir, 'canary');
      fs.mkdirSync(canaryDir, { recursive: true });
      fs.cpSync(currentDocsDir, path.join(canaryDir, 'docs'), {
        recursive: true,
      });
      writeVersionMeta(canaryDir, 'canary');

      const publishedDocs = await extractPublishedDocs(
        packument,
        current.version,
        workDir
      );
      copyDocsTree(publishedDocs, currentDocsDir);
      const publishedWorlds = path.join(publishedDocs, 'worlds');
      if (fs.existsSync(publishedWorlds)) {
        fs.rmSync(currentWorldsDir, { recursive: true, force: true });
        fs.cpSync(publishedWorlds, currentWorldsDir, { recursive: true });
      }
      console.log(
        `[docs versions] /docs pinned to ${PACKAGE_NAME}@${current.version}; working tree served at /canary/docs`
      );
    } else {
      console.log(
        '[docs versions] /docs serves the working tree (main channel)'
      );
    }

    await Promise.all(
      archived.map(async (entry) => {
        const publishedDocs = await extractPublishedDocs(
          packument,
          entry.version,
          workDir
        );
        const versionDir = path.join(versionsDir, entry.id);
        fs.mkdirSync(versionDir, { recursive: true });
        copyDocsTree(publishedDocs, path.join(versionDir, 'docs'));
        writeVersionMeta(versionDir, entry.version);
      })
    );
    console.log(
      `[docs versions] archived minors: ${
        archived.map((entry) => `${entry.id} (${entry.version})`).join(', ') ||
        'none'
      }`
    );
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    // Only a production build has to fail: serving the working tree there
    // would let /docs race ahead of the published release again. Previews and
    // local builds keep going without the pinned versions.
    if (resolveChannel() === 'release') {
      console.error(`[docs versions] ${message}`);
      process.exit(1);
    }
    console.warn(`[docs versions] skipped pinned versions: ${message}`);
  });
}
