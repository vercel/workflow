// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { build, type Rollup, type UserConfig } from 'vite';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import viteConfig from './vite.config';

const TIMEOUT_MS = 30_000;

let root: string;

// Fixture app: a wasm loaded like the zstd decoder, plus a CSS font.
beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), 'workflow-web-asset-urls-'));

  writeFileSync(path.join(root, 'decoder.wasm'), new Uint8Array(8 * 1024));
  writeFileSync(
    path.join(root, 'font.woff2'),
    new Uint8Array(8 * 1024).fill(1)
  );
  writeFileSync(
    path.join(root, 'styles.css'),
    "@font-face { font-family: Test; src: url('./font.woff2'); }\n"
  );
  writeFileSync(
    path.join(root, 'entry.js'),
    [
      "import './styles.css';",
      "import wasmHref from './decoder.wasm?url';",
      "export const wasmUrl = new URL('./decoder.wasm', import.meta.url);",
      'export { wasmHref };',
    ].join('\n')
  );
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function renderBuiltUrl() {
  const config = (
    typeof viteConfig === 'function'
      ? viteConfig({ command: 'build', mode: 'production', isSsrBuild: false })
      : viteConfig
  ) as UserConfig;

  return config.experimental?.renderBuiltUrl;
}

async function buildFixture(ssr: boolean) {
  const entry = path.join(root, 'entry.js');

  const result = (await build({
    root,
    logLevel: 'silent',
    configFile: false,
    build: {
      ssr: ssr ? entry : false,
      write: false,
      minify: false,
      assetsInlineLimit: 0,
      rollupOptions: ssr ? undefined : { input: entry },
    },
    experimental: { renderBuiltUrl: renderBuiltUrl() },
  })) as Rollup.RollupOutput;

  const js = result.output
    .filter((o): o is Rollup.OutputChunk => o.type === 'chunk')
    .map((o) => o.code)
    .join('\n');

  const css = result.output
    .filter(
      (o): o is Rollup.OutputAsset =>
        o.type === 'asset' && o.fileName.endsWith('.css')
    )
    .map((o) => String(o.source))
    .join('\n');

  return { js, css };
}

describe('client asset URLs under a basename', () => {
  test(
    'resolves the wasm relative to its chunk',
    async () => {
      const { js } = await buildFixture(false);

      expect(js).toMatch(
        /new URL\("decoder-[\w-]+\.wasm", import\.meta\.url\)/
      );
      expect(js).not.toContain('"/assets/');
    },
    TIMEOUT_MS
  );

  test(
    'resolves CSS fonts relative to the stylesheet',
    async () => {
      const { css } = await buildFixture(false);

      expect(css).toMatch(/url\(['"]?\.\/font-[\w-]+\.woff2['"]?\)/);
      expect(css).not.toContain('/assets/');
    },
    TIMEOUT_MS
  );

  test(
    'keeps absolute URLs in the SSR build',
    async () => {
      const { js } = await buildFixture(true);

      expect(js).toContain('"/assets/decoder-');
    },
    TIMEOUT_MS
  );
});
