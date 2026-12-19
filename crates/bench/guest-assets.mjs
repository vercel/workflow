import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(
  new URL('../../packages/core/package.json', import.meta.url)
);
export const { QuickJS } = require('quickjs-wasi');
export const quickAsset = (name) =>
  readFileSync(require.resolve(`quickjs-wasi/${name}`));

export function readGuestCodec() {
  const dist = dirname(createRequire(import.meta.url).resolve('cbor-x'));
  return readFileSync(join(dist, 'index-no-eval.min.js'), 'utf8');
}
