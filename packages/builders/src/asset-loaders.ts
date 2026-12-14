/**
 * esbuild loaders for non-code files a workflow, step or serde module can
 * import.
 *
 * A static `import text from './prompt.md'` default-exports the file's content
 * as a string. The workflow VM has no filesystem, so the content has to be
 * inlined at build time. The import attribute form (`with { type: 'text' }`)
 * is not an option, because framework transforms can drop the attribute before
 * the workflow bundler sees the import.
 */
export const ASSET_LOADERS = {
  '.md': 'text',
} as const;

/**
 * Extensions of the files {@link ASSET_LOADERS} inlines. Discovery records
 * these files in the import graph, without scanning them, so dev watchers can
 * rebuild when one changes.
 */
export const ASSET_EXTENSIONS: ReadonlySet<string> = new Set(
  Object.keys(ASSET_LOADERS)
);
