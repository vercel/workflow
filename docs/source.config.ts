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

// Workflow Core follows its own binding protocol, independent of the
// TypeScript SDK's major version and release-pinned content.
export const coreDocs = defineDocs({
  dir: 'content/core',
  docs: {
    schema: docsSchema,
    postprocess: { includeProcessedMarkdown: true },
  },
  meta: { schema: geistdocsMetaSchema },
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

// Canary docs: on production, scripts/sync-release-docs.mjs pins /docs to the
// latest published release and copies the working tree's docs (unreleased) to
// content/canary/docs/**, served at /canary/docs/*. Preview deployments get the
// same copy. Empty (only .gitkeep) in a local build unless it asks for canary.
export const canaryDocs = defineDocs({
  dir: 'content/canary',
  docs: {
    // Page bodies load on first request, so none of these pages are
    // prerendered. They are still compiled at build time, which adds one docs
    // tree's worth of MDX to every Vercel build.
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
