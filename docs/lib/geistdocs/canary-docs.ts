import {
  createSource,
  type GeistdocsSourceBundle,
  type GeistdocsVersionPaths,
} from '@vercel/geistdocs/source';
import type { Folder, Node, Root } from 'fumadocs-core/page-tree';
import { canaryDocs } from '@/.source/server';
import { config } from './config';
import docsRelease from './docs-release.json';
import { hasPathPrefix } from './path-prefix';

/**
 * Canary docs: the unreleased docs from `main`, served at `/canary/docs/...`.
 *
 * On production `/docs` renders the latest published release, so
 * `scripts/sync-release-docs.mjs` copies the working tree's docs to
 * `content/canary/docs` before the build. It does the same on every preview
 * deployment, where `/docs` is the working tree too, so a pull request's
 * preview always has the canary docs to review. A local build has none unless
 * asked, and this collection is empty.
 *
 * Canary pages stay out of search, llms.txt and the sitemap (the source is not
 * part of `allSources`) and are marked noindex: they are a preview of the next
 * release, not a competitor to the current docs.
 */

export const CANARY_VERSION_ID = 'canary';
export const CANARY_ROUTE_PREFIX = '/canary';

/**
 * The published release `/docs` describes (`5.9.2`), or undefined when `/docs`
 * renders the working tree. Written by `scripts/sync-release-docs.mjs`.
 */
export const docsReleaseVersion: string | undefined =
  (docsRelease as { version: string | null }).version ?? undefined;

const LOCAL_LINK_TARGET_RE =
  /(\]\(|\[[^\]\n]+\]:\s*|(?:href|src)=["'])(\/(?:docs|cookbook)(?:[^\s)"']*)?)/g;

/**
 * Rewrite an href authored against the current URL spaces into canary, so
 * navigation stays inside the unreleased docs. Cookbook recipes live inside
 * the docs tree, so `/cookbook/...` maps to `/canary/docs/cookbook/...`. World
 * pages and everything else have no canary copy and keep pointing at the
 * current site.
 */
export function rewriteHrefForCanary<T>(href: T): T {
  if (typeof href !== 'string') {
    return href;
  }
  if (hasPathPrefix(href, '/docs')) {
    return `${CANARY_ROUTE_PREFIX}${href}` as T;
  }
  if (hasPathPrefix(href, '/cookbook')) {
    return `${CANARY_ROUTE_PREFIX}/docs${href}` as T;
  }
  return href;
}

const rawCanarySourceBundle = createSource({
  config,
  docs: canaryDocs,
  baseUrl: CANARY_ROUTE_PREFIX,
  id: 'canary-docs',
  label: 'Canary docs',
  markdown: {
    transform: (markdown) =>
      markdown.replace(
        LOCAL_LINK_TARGET_RE,
        (_match, prefix: string, url: string) =>
          `${prefix}${rewriteHrefForCanary(url)}`
      ),
  },
});

type Source = GeistdocsSourceBundle['source'];

/**
 * Canary pages load lazily (`async: true` in source.config.ts), so a page's
 * body, table of contents and processed Markdown only exist after `load()`.
 * `loadCanaryPage` runs that once per page and the bundle's `getPage` merges
 * the result in, which lets the synchronous geistdocs page renderer treat
 * canary pages like any other.
 */
const loadedPageData = new Map<string, Record<string, unknown>>();

export const canarySourceBundle: GeistdocsSourceBundle = {
  ...rawCanarySourceBundle,
  source: {
    ...rawCanarySourceBundle.source,
    getPage: ((slug?: string[], lang?: string) => {
      const page = rawCanarySourceBundle.source.getPage(slug, lang);
      const loaded = page && loadedPageData.get(page.path);
      return page && loaded
        ? { ...page, data: { ...page.data, ...loaded } }
        : page;
    }) as Source['getPage'],
  },
};

/** Compile a canary page (once) so `canarySourceBundle` can render it. */
export async function loadCanaryPage(slug: string[], lang?: string) {
  const page = rawCanarySourceBundle.source.getPage(slug, lang);
  if (!page) return undefined;
  if (!loadedPageData.has(page.path)) {
    const data = page.data as unknown as {
      load: () => Promise<Record<string, unknown>>;
    };
    loadedPageData.set(page.path, await data.load());
  }
  return page;
}

const canarySource = rawCanarySourceBundle.source;

const DEFAULT_LANG = config.defaultLanguage ?? 'en';

/** True when this build has canary docs: every Vercel deployment does. */
export const hasCanaryDocs = (lang = DEFAULT_LANG): boolean =>
  canarySource.getPages(lang).length > 0;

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

/** Sidebar tree for canary: the synced `docs` folder, cookbook included. */
export function getCanaryDocsTree(lang: string): Root {
  const tree =
    canarySource.pageTree[lang] ?? canarySource.pageTree[DEFAULT_LANG];
  const docsPrefix = `${CANARY_ROUTE_PREFIX}/docs`;
  const docsFolder = tree?.children.filter(isFolder).find((folder) => {
    const url = folder.index?.url ?? firstPageUrl(folder.children);
    return url !== undefined && hasPathPrefix(url, docsPrefix);
  });

  return {
    $id: 'canary-docs',
    name: 'Canary',
    children: docsFolder?.children ?? [],
  };
}

/**
 * Version-switcher paths for canary, relative to its route prefix, so
 * switching lands on the same page or its nearest ancestor. Empty when this
 * build has no canary docs.
 */
export function getCanaryVersionSwitchPaths(
  lang: string
): Record<string, GeistdocsVersionPaths> {
  if (!hasCanaryDocs(lang)) return {};
  return {
    [CANARY_VERSION_ID]: {
      fallbackPath: '/docs',
      paths: canarySource
        .getPages(lang)
        .map((page) => page.url.slice(CANARY_ROUTE_PREFIX.length)),
    },
  };
}
