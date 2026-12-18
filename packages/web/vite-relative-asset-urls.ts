import type { UserConfig } from 'vite';

type RenderBuiltUrl = NonNullable<
  NonNullable<UserConfig['experimental']>['renderBuiltUrl']
>;

// Client asset URLs relative to their importer, so they keep the mount basename.
export const relativeClientAssetUrls: RenderBuiltUrl = (_filename, { ssr }) =>
  ssr ? undefined : { relative: true };
