import {
  defineGeistdocsSourceConfig,
  geistdocsFrontmatterSchema,
  geistdocsMetaSchema,
} from '@vercel/geistdocs/source-config';
import { defineDocs } from 'fumadocs-mdx/config';
import { z } from 'zod';
import { remarkSpec8Note } from './lib/remark-spec8-note';
import { remarkStripSetupLines } from './lib/remark-strip-setup-lines';

// You can customise Zod schemas for frontmatter and `meta.json` here
// see https://fumadocs.dev/docs/mdx/collections
const docsSchema = geistdocsFrontmatterSchema.extend({
  // Opt a section landing page out of the card↔nav completeness lint when its
  // `<Cards>` grid is intentionally curated (e.g. links outside the section or
  // deliberately omits children). Exhaustive list pages should use `<AutoCards />`
  // instead, which derives cards from the page tree and can never drift.
  manualCards: z.boolean().optional(),
});

export const v4docs = defineDocs({
  dir: 'content/docs/v4',
  docs: {
    schema: docsSchema,
    postprocess: {
      includeProcessedMarkdown: true,
    },
  },
  meta: {
    schema: geistdocsMetaSchema,
  },
});

export const v5docs = defineDocs({
  dir: 'content/docs/v5',
  docs: {
    schema: docsSchema,
    postprocess: {
      includeProcessedMarkdown: true,
    },
  },
  meta: {
    schema: geistdocsMetaSchema,
  },
});

// Release-pinned docs written by scripts/sync-versioned-docs.mjs before a
// build: content/versions/<id>/docs/** for each earlier minor (`v5.8`, ...) and,
// on production, `canary` for the unreleased docs on main. Served at
// /<id>/docs/*. Empty (only .gitkeep) until the sync script runs.
export const pinnedDocs = defineDocs({
  dir: 'content/versions',
  docs: {
    // Page bodies load on first request, so none of these pages are
    // prerendered. They are still compiled at build time: each pinned version
    // adds roughly a docs tree's worth of MDX to the build.
    async: true,
    schema: docsSchema,
    postprocess: {
      includeProcessedMarkdown: true,
    },
  },
  meta: {
    schema: geistdocsMetaSchema,
  },
});

// Canonical World docs rendered at /worlds/* (v5/current) and /v4/worlds/*
// (the docs trees only keep the Deploying overview; world pages live outside
// the docs, versioned with the same v4/v5 strategy).
export const worldsV4Docs = defineDocs({
  dir: 'content/worlds/v4',
  docs: {
    schema: docsSchema,
    postprocess: {
      includeProcessedMarkdown: true,
    },
  },
  meta: {
    schema: geistdocsMetaSchema,
  },
});

export const worldsV5Docs = defineDocs({
  dir: 'content/worlds/v5',
  docs: {
    schema: docsSchema,
    postprocess: {
      includeProcessedMarkdown: true,
    },
  },
  meta: {
    schema: geistdocsMetaSchema,
  },
});

export default defineGeistdocsSourceConfig({
  mdxOptions: {
    // Drop `// @setup` type-check-only lines from code samples before they
    // are rendered or exported as markdown. See lib/remark-strip-setup-lines.ts.
    // Expand `<Spec8Note>` into a callout with its fixed lead, in the rendered
    // page and the markdown export alike. See lib/remark-spec8-note.ts.
    remarkPlugins: [remarkStripSetupLines, remarkSpec8Note],
  },
});
