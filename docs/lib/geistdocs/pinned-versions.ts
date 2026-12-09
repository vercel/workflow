import {
  createSource,
  type GeistdocsSourceBundle,
  type GeistdocsVersionPaths,
} from '@vercel/geistdocs/source';
import type { Folder, Node, Root } from 'fumadocs-core/page-tree';
import { pinnedDocs } from '@/.source/server';
import { config } from './config';
import { hasPathPrefix } from './path-prefix';

/**
 * Release-pinned docs: the content `scripts/sync-versioned-docs.mjs` writes to
 * `content/versions/<id>/docs` before a build. `<id>` is `v<major>.<minor>` for
 * an earlier minor (the newest patch of it, straight from the npm tarball), or
 * `canary` for the unreleased docs on main when `/docs` is pinned to the
 * latest release. Each version is served at `/<id>/docs/...`.
 *
 * These pages stay out of search, llms.txt and the sitemap (the source is not
 * part of `allSources`) and are marked noindex: they exist for readers pinned
 * to an older release, not to compete with the current docs.
 */

export type PinnedVersionKind = 'archived' | 'canary';

export interface PinnedDocsVersion {
  /** Route segment and content directory, e.g. `v5.8` or `canary`. */
  id: string;
  kind: PinnedVersionKind;
  /** Exact published version (`5.8.2`), or `canary`. */
  version: string;
  label: string;
  description: string;
  routePrefix: string;
}

const PINNED_VERSION_ID_RE = /^(?:canary|v\d+\.\d+)$/;
const LOCAL_LINK_TARGET_RE =
  /(\]\(|\[[^\]\n]+\]:\s*|(?:href|src)=["'])(\/(?:docs|cookbook)(?:[^\s)"']*)?)/g;

export const isPinnedVersionId = (value: string): boolean =>
  PINNED_VERSION_ID_RE.test(value);

/** The pinned version a public URL (`/v5.8/docs/...`) belongs to. */
export const getPinnedVersionIdFromUrl = (url: string): string | undefined => {
  const [segment] = url.split('/').filter(Boolean);
  return segment && isPinnedVersionId(segment) ? segment : undefined;
};

/**
 * Rewrite an href authored against the current URL spaces into a pinned
 * version, so navigation stays inside the release being read. Cookbook recipes
 * ship inside each release's docs tree, so `/cookbook/...` maps to
 * `/<id>/docs/cookbook/...`. World pages and everything else are unversioned
 * here and keep pointing at the current site.
 */
export function rewriteHrefForPinnedVersion<T>(href: T, id: string): T {
  if (typeof href !== 'string' || !id) {
    return href;
  }
  if (hasPathPrefix(href, '/docs')) {
    return `/${id}${href}` as T;
  }
  if (hasPathPrefix(href, '/cookbook')) {
    return `/${id}/docs${href}` as T;
  }
  return href;
}

const rawPinnedSourceBundle = createSource({
  config,
  docs: pinnedDocs,
  baseUrl: '/',
  id: 'pinned-docs',
  label: 'Pinned docs',
  markdown: {
    transform: (markdown, { page }) => {
      const id = getPinnedVersionIdFromUrl(page.url);
      if (!id) return markdown;
      return markdown.replace(
        LOCAL_LINK_TARGET_RE,
        (_match, prefix: string, url: string) =>
          `${prefix}${rewriteHrefForPinnedVersion(url, id)}`
      );
    },
  },
});

type Source = GeistdocsSourceBundle['source'];

/**
 * Pinned pages load lazily (`async: true` in source.config.ts), so a page's
 * body, table of contents and processed Markdown only exist after `load()`. `loadPinnedPage` runs that once per page and the bundle's
 * `getPage` merges the result in, which lets the synchronous geistdocs page
 * renderer treat pinned pages like any other.
 */
const loadedPageData = new Map<string, Record<string, unknown>>();

export const pinnedSourceBundle: GeistdocsSourceBundle = {
  ...rawPinnedSourceBundle,
  source: {
    ...rawPinnedSourceBundle.source,
    getPage: ((slug?: string[], lang?: string) => {
      const page = rawPinnedSourceBundle.source.getPage(slug, lang);
      const loaded = page && loadedPageData.get(page.path);
      return page && loaded
        ? { ...page, data: { ...page.data, ...loaded } }
        : page;
    }) as Source['getPage'],
  },
};

/** Compile a pinned page (once) so `pinnedSourceBundle` can render it. */
export async function loadPinnedPage(slug: string[], lang?: string) {
  const page = rawPinnedSourceBundle.source.getPage(slug, lang);
  if (!page) return undefined;
  if (!loadedPageData.has(page.path)) {
    const data = page.data as unknown as {
      load: () => Promise<Record<string, unknown>>;
    };
    loadedPageData.set(page.path, await data.load());
  }
  return page;
}

export const pinnedSource = rawPinnedSourceBundle.source;

const DEFAULT_LANG = config.defaultLanguage ?? 'en';

const firstPageUrl = (nodes: Node[]): string | undefined => {
  for (const node of nodes) {
    if (node.type === 'page') return node.url;
    if (node.type === 'folder') {
      const url = node.index?.url ?? firstPageUrl(node.children);
      if (url) return url;
    }
  }
  return undefined;
};

const isFolder = (node: Node): node is Folder => node.type === 'folder';

/** The folder in `nodes` whose pages live under `urlPrefix`. */
const findFolderFor = (nodes: Node[], urlPrefix: string) =>
  nodes.filter(isFolder).find((folder) => {
    const url = folder.index?.url ?? firstPageUrl(folder.children);
    return url !== undefined && hasPathPrefix(url, urlPrefix);
  });

const nodeText = (value: unknown): string =>
  typeof value === 'string' ? value : '';

const toPinnedVersion = (id: string, folder: Folder): PinnedDocsVersion => {
  if (id === 'canary') {
    return {
      id,
      kind: 'canary',
      version: 'canary',
      label: 'Canary',
      description: 'Unreleased docs from main',
      routePrefix: `/${id}`,
    };
  }
  // The sync script titles each version folder with the exact release.
  const version = nodeText(folder.name) || id.replace(/^v/, '');
  return {
    id,
    kind: 'archived',
    version,
    label: `v${version}`,
    description: `Workflow ${version}`,
    routePrefix: `/${id}`,
  };
};

const compareVersionIds = (a: string, b: string) => {
  if (a === 'canary') return -1;
  if (b === 'canary') return 1;
  const [aMajor = 0, aMinor = 0] = a.slice(1).split('.').map(Number);
  const [bMajor = 0, bMinor = 0] = b.slice(1).split('.').map(Number);
  return bMajor - aMajor || bMinor - aMinor;
};

/** Every synced version, canary first, then newest minor first. */
export function getPinnedVersions(lang = DEFAULT_LANG): PinnedDocsVersion[] {
  const tree = pinnedSource.pageTree[lang];
  if (!tree) return [];

  const ids = new Set<string>();
  for (const page of pinnedSource.getPages(lang)) {
    const id = getPinnedVersionIdFromUrl(page.url);
    if (id) ids.add(id);
  }

  return [...ids].sort(compareVersionIds).flatMap((id) => {
    const folder = findFolderFor(tree.children, `/${id}`);
    return folder ? [toPinnedVersion(id, folder)] : [];
  });
}

export const getPinnedVersion = (
  id: string,
  lang = DEFAULT_LANG
): PinnedDocsVersion | undefined =>
  isPinnedVersionId(id)
    ? getPinnedVersions(lang).find((version) => version.id === id)
    : undefined;

/** Sidebar tree for one pinned version: its `docs` folder, cookbook included. */
export function getPinnedDocsTree(lang: string, id: string): Root {
  const tree =
    pinnedSource.pageTree[lang] ?? pinnedSource.pageTree[DEFAULT_LANG];
  const versionFolder = tree && findFolderFor(tree.children, `/${id}`);
  const docsFolder =
    versionFolder && findFolderFor(versionFolder.children, `/${id}/docs`);

  return {
    $id: `pinned-docs__${id}`,
    name: versionFolder?.name ?? id,
    children: docsFolder?.children ?? [],
  };
}

/**
 * Version-switcher paths for the pinned versions, relative to each version's
 * route prefix, so switching lands on the same page or its nearest ancestor.
 */
export function getPinnedVersionSwitchPaths(
  lang: string
): Record<string, GeistdocsVersionPaths> {
  const pages = pinnedSource.getPages(lang);
  return Object.fromEntries(
    getPinnedVersions(lang).map((version) => [
      version.id,
      {
        fallbackPath: '/docs',
        paths: pages
          .filter((page) => hasPathPrefix(page.url, version.routePrefix))
          .map((page) => page.url.slice(version.routePrefix.length)),
      },
    ])
  );
}
