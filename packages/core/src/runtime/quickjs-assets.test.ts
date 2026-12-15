import { expect, it, vi } from 'vitest';
import { readQuickJSAssets } from './quickjs-assets.js';
import { getQuickJSBaselineDictionary } from './quickjs-runtime.js';

it('rejects stale engine files, retries and shares one load across bundles', async () => {
  const files = await readQuickJSAssets();
  const stale = async (name: string) =>
    name === 'headers.so' ? files['url.so'] : files[name];
  await expect(
    getQuickJSBaselineDictionary('var a = 1;', 'a', stale)
  ).rejects.toThrow('headers.so');

  const load = vi.fn(async (name: string) => files[name]);
  const dictionaries = await Promise.all([
    getQuickJSBaselineDictionary('var a = 1;', 'a', load),
    getQuickJSBaselineDictionary('var b = 1;', 'b', load),
  ]);
  for (const dictionary of dictionaries) expect(dictionary).toBeDefined();
  expect(load.mock.calls.map(([name]) => name).sort()).toEqual(
    Object.keys(files).sort()
  );
});
