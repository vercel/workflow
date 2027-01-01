import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
// @ts-expect-error - Intentionally unused import for testing getViolationLocation
// with an import that exists but is never referenced in code
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';

// Resolve symlinks in tmpdir to avoid macOS /var -> /private/var issues
const realTmpdir = realpathSync(tmpdir());

import { createContext, runInContext } from 'node:vm';
import * as esbuild from 'esbuild';
import { describe, expect, it, vi } from 'vitest';
import {
  createNodeModuleErrorPlugin,
  createUnavailableBuiltinModule,
  escapeRegExp,
  formatUnavailableBuiltinWarning,
  getImportedIdentifiers,
  getPackageName,
  getViolationLocation,
} from './node-module-esbuild-plugin.js';

async function buildWorkflowWithViolation(
  source: string,
  overrides: Partial<esbuild.BuildOptions> = {}
) {
  const tempDir = mkdtempSync(join(realTmpdir, 'node-module-plugin-test-'));
  const entryFile = join(tempDir, 'workflow.ts');
  writeFileSync(entryFile, source);
  const relativeEntry = relative(process.cwd(), entryFile);

  try {
    await esbuild.build({
      entryPoints: [entryFile],
      bundle: true,
      write: false,
      platform: 'neutral',
      logLevel: 'silent',
      plugins: [createNodeModuleErrorPlugin(), ...(overrides.plugins ?? [])],
      ...overrides,
    });
    throw new Error('Expected build to fail');
  } catch (error: any) {
    if (error && typeof error === 'object' && 'errors' in error) {
      return {
        failure: error as esbuild.BuildFailure,
        relativeEntry,
      };
    }
    throw error;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

/**
 * Write `files` (paths relative to a fresh temp dir) and bundle `entry` with
 * the plugin. Returns the build failure, or `undefined` if the build passed.
 */
async function buildFixture(files: Record<string, string>, entry: string) {
  const tempDir = mkdtempSync(join(realTmpdir, 'node-module-plugin-test-'));
  const { mkdirSync } = await import('node:fs');
  for (const [path, contents] of Object.entries(files)) {
    const absolutePath = join(tempDir, path);
    mkdirSync(resolve(absolutePath, '..'), { recursive: true });
    writeFileSync(absolutePath, contents);
  }
  const relativePath = (path: string) =>
    relative(process.cwd(), join(tempDir, path));

  try {
    await esbuild.build({
      entryPoints: [join(tempDir, entry)],
      bundle: true,
      write: false,
      platform: 'neutral',
      logLevel: 'silent',
      plugins: [createNodeModuleErrorPlugin()],
    });
    return { failure: undefined, relativePath };
  } catch (error: any) {
    if (error && typeof error === 'object' && 'errors' in error) {
      return { failure: error as esbuild.BuildFailure, relativePath };
    }
    throw error;
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

describe('workflow-node-module-error plugin', () => {
  it('should error on fs import', async () => {
    const testCode = `
      import { readFile } from "fs";
      export function workflow() {
        return readFile("test.txt");
      }
    `;

    const { failure, relativeEntry } =
      await buildWorkflowWithViolation(testCode);

    expect(failure.errors).toHaveLength(1);
    const violation = failure.errors[0];
    expect(violation.text).toContain(
      'You are attempting to use "fs" which is a Node.js module'
    );
    expect(violation.location).toMatchObject({
      file: relativeEntry,
      suggestion: 'Move this function into a step function.',
    });
    expect(violation.location?.line).toBeGreaterThan(0);
    expect(violation.location?.column).toBeGreaterThanOrEqual(0);
    expect(violation.location?.lineText).toContain('readFile');
  });

  it('should error on node: prefixed imports', async () => {
    const testCode = `
      import { readFile } from "node:fs";
      export function workflow() {
        return readFile;
      }
    `;

    const { failure, relativeEntry } = await buildWorkflowWithViolation(
      testCode,
      { format: 'cjs' }
    );

    expect(failure.errors).toHaveLength(1);
    const violation = failure.errors[0];
    expect(violation.text).toContain(
      'You are attempting to use "node:fs" which is a Node.js module'
    );
    expect(violation.location).toMatchObject({
      file: relativeEntry,
      suggestion: 'Move this function into a step function.',
    });
    expect(violation.location?.lineText).toContain('readFile');
  });

  it('should error on multiple Node.js imports', async () => {
    const testCode = `
      import { readFile } from "fs";
      import { join } from "path";
      export function workflow() {
        return readFile(join("a", "b"));
      }
    `;

    const { failure, relativeEntry } = await buildWorkflowWithViolation(
      testCode,
      { format: 'cjs' }
    );

    expect(failure.errors).toHaveLength(2);

    const packages = failure.errors.map((error) => ({
      text: error.text,
      location: error.location,
    }));

    const fsViolation = packages.find((pkg) => pkg.text.includes('"fs"'));
    const pathViolation = packages.find((pkg) => pkg.text.includes('"path"'));

    expect(fsViolation?.text).toContain('which is a Node.js module');
    expect(pathViolation?.text).toContain('which is a Node.js module');

    expect(fsViolation?.location).toMatchObject({
      file: relativeEntry,
      suggestion: 'Move this function into a step function.',
    });
    expect(fsViolation?.location?.lineText).toContain('readFile');
    expect(pathViolation?.location).toMatchObject({
      file: relativeEntry,
      suggestion: 'Move this function into a step function.',
    });
    expect(pathViolation?.location?.lineText).toContain('join');
  });

  it('should show top-level package name for nested Node.js imports', async () => {
    // This test validates that when a package in node_modules internally uses
    // Node.js built-in modules, the error message shows the top-level package name
    // (e.g., "fake-package") instead of the internal built-in (e.g., "stream").
    //
    // We create a real node_modules directory structure to simulate this scenario.
    const tempDir = mkdtempSync(join(realTmpdir, 'node-module-plugin-test-'));
    const nodeModulesDir = join(tempDir, 'node_modules', 'fake-package');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(nodeModulesDir, { recursive: true });

    const fakePackageCode = `
      import { Stream } from "stream";
      export function fakePackage() {
        return new Stream();
      }
    `;
    writeFileSync(join(nodeModulesDir, 'index.js'), fakePackageCode);
    writeFileSync(
      join(nodeModulesDir, 'package.json'),
      JSON.stringify({ name: 'fake-package', main: 'index.js' })
    );

    const testCode = `
      import { fakePackage } from "fake-package";
      export function workflow() {
        return fakePackage();
      }
    `;
    const entryFile = join(tempDir, 'workflow.ts');
    writeFileSync(entryFile, testCode);
    const relativeEntry = relative(process.cwd(), entryFile);

    try {
      await esbuild.build({
        entryPoints: [entryFile],
        bundle: true,
        write: false,
        platform: 'neutral',
        logLevel: 'silent',
        plugins: [createNodeModuleErrorPlugin()],
      });
      throw new Error('Expected build to fail');
    } catch (error: any) {
      if (error && typeof error === 'object' && 'errors' in error) {
        const failure = error as esbuild.BuildFailure;
        expect(failure.errors).toHaveLength(1);
        const violation = failure.errors[0];
        // Should mention the top-level package "fake-package", not the internal "stream" module
        expect(violation.text).toContain('"fake-package"');
        expect(violation.text).toContain('which depends on Node.js modules');
        expect(violation.text).not.toContain('"stream"');
        expect(violation.location).toMatchObject({
          file: relativeEntry,
        });
      } else {
        throw error;
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('should detect packages when esbuild and resolver choose different entry fields', async () => {
    const tempDir = mkdtempSync(join(realTmpdir, 'node-module-plugin-test-'));
    const nodeModulesDir = join(tempDir, 'node_modules', 'dual-entry-package');
    const esmDir = join(nodeModulesDir, 'esm');
    const cjsDir = join(nodeModulesDir, 'cjs');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(esmDir, { recursive: true });
    mkdirSync(cjsDir, { recursive: true });

    writeFileSync(
      join(esmDir, 'index.js'),
      `
      import os from "os";
      export function getPlatform() {
        return os.platform();
      }
    `
    );
    writeFileSync(
      join(cjsDir, 'index.cjs'),
      `
      module.exports = {
        getPlatform() {
          return "cjs";
        }
      };
    `
    );
    writeFileSync(
      join(nodeModulesDir, 'package.json'),
      JSON.stringify({
        name: 'dual-entry-package',
        main: 'cjs/index.cjs',
        module: 'esm/index.js',
      })
    );

    const testCode = `
      import { getPlatform } from "dual-entry-package";
      export function workflow() {
        return getPlatform();
      }
    `;
    const entryFile = join(tempDir, 'workflow.ts');
    writeFileSync(entryFile, testCode);
    const relativeEntry = relative(process.cwd(), entryFile);

    try {
      await esbuild.build({
        entryPoints: [entryFile],
        bundle: true,
        write: false,
        platform: 'neutral',
        format: 'cjs',
        mainFields: ['module', 'main'],
        logLevel: 'silent',
        plugins: [createNodeModuleErrorPlugin()],
      });
      throw new Error('Expected build to fail');
    } catch (error: any) {
      if (error && typeof error === 'object' && 'errors' in error) {
        const failure = error as esbuild.BuildFailure;
        expect(failure.errors).toHaveLength(1);
        const violation = failure.errors[0];
        expect(violation.text).toContain('"dual-entry-package"');
        expect(violation.text).toContain('depends on Node.js modules');
        expect(violation.location).toMatchObject({
          file: relativeEntry,
        });
      } else {
        throw error;
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('should find usage of namespace imports', async () => {
    const testCode = `
      import * as fs from "fs";
      export function workflow() {
        return fs.readFile("test.txt");
      }
    `;

    const { failure, relativeEntry } =
      await buildWorkflowWithViolation(testCode);

    expect(failure.errors).toHaveLength(1);
    const violation = failure.errors[0];
    expect(violation.text).toContain('"fs" which is a Node.js module');
    expect(violation.location).toMatchObject({
      file: relativeEntry,
    });
    expect(violation.location?.lineText).toContain('fs.readFile');
  });

  it('should find usage of default imports', async () => {
    const testCode = `
      import fs from "fs";
      export function workflow() {
        return fs.readFile("test.txt");
      }
    `;

    const { failure, relativeEntry } =
      await buildWorkflowWithViolation(testCode);

    expect(failure.errors).toHaveLength(1);
    const violation = failure.errors[0];
    expect(violation.text).toContain('"fs" which is a Node.js module');
    expect(violation.location).toMatchObject({
      file: relativeEntry,
    });
    expect(violation.location?.lineText).toContain('fs.readFile');
  });

  it('should find usage of aliased imports', async () => {
    const testCode = `
      import { readFile as read } from "fs";
      export function workflow() {
        return read("test.txt");
      }
    `;

    const { failure, relativeEntry } =
      await buildWorkflowWithViolation(testCode);

    expect(failure.errors).toHaveLength(1);
    const violation = failure.errors[0];
    expect(violation.text).toContain('"fs" which is a Node.js module');
    expect(violation.location).toMatchObject({
      file: relativeEntry,
    });
    // Should point to the aliased identifier "read", not "readFile"
    expect(violation.location?.lineText).toContain('read(');
  });

  it.each([
    [
      'the first named import is unused',
      'import { readFile, writeFile } from "fs";',
    ],
    [
      'the module also has a type-only import',
      'import type { Stats } from "fs";\nimport { writeFile } from "fs";',
    ],
  ])('should point at the call site when %s', async (_, imports) => {
    const testCode = `${imports}
      export function workflow(stats?: Stats) {
        return writeFile("test.txt", "ok");
      }
    `;

    const { failure, relativeEntry } =
      await buildWorkflowWithViolation(testCode);

    expect(failure.errors).toHaveLength(1);
    expect(failure.errors[0].text).toContain('"fs" which is a Node.js module');
    expect(failure.errors[0].location).toMatchObject({
      file: relativeEntry,
      lineText: '        return writeFile("test.txt", "ok");',
    });
  });

  it('should not error when import is unused (tree-shaken)', async () => {
    // Note: esbuild tree-shakes unused imports, so they never trigger resolution.
    // This is expected behavior - if the import isn't used, the module won't be bundled.
    const testCode = `
      import { readFile } from "fs";
      export function workflow() {
        return "no fs usage";
      }
    `;

    const tempDir = mkdtempSync(join(realTmpdir, 'node-module-plugin-test-'));
    const entryFile = join(tempDir, 'workflow.ts');
    writeFileSync(entryFile, testCode);

    try {
      // Build should succeed because unused imports are tree-shaken
      const result = await esbuild.build({
        entryPoints: [entryFile],
        bundle: true,
        write: false,
        platform: 'neutral',
        logLevel: 'silent',
        plugins: [createNodeModuleErrorPlugin()],
      });
      expect(result.errors).toHaveLength(0);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('should not error when a shared module exposes a workflow-safe export alongside an unused Node.js-using export', async () => {
    // Repro for https://github.com/vercel/workflow/issues/1817
    //
    // When a shared module has both a workflow-safe export and a Node.js-using
    // export, and the workflow bundle only uses the workflow-safe one, esbuild
    // should be able to tree-shake the Node.js-using export (and its imports)
    // and the plugin should not emit a false-positive violation.
    const tempDir = mkdtempSync(join(realTmpdir, 'node-module-plugin-test-'));
    const sharedFile = join(tempDir, 'shared.ts');
    const entryFile = join(tempDir, 'workflow.ts');

    writeFileSync(
      sharedFile,
      `
      import { readFile } from "node:fs/promises";
      import path from "node:path";

      export const isSupportedValue = (value) => value === "ok";

      export async function readFixtureFile() {
        return readFile(path.join(process.cwd(), "fixture.txt"), "utf8");
      }
      `
    );
    writeFileSync(
      entryFile,
      `
      import { isSupportedValue } from "./shared.js";
      export function workflow() {
        return isSupportedValue("ok");
      }
      `
    );

    try {
      const result = await esbuild.build({
        entryPoints: [entryFile],
        bundle: true,
        write: false,
        platform: 'neutral',
        logLevel: 'silent',
        plugins: [createNodeModuleErrorPlugin()],
      });
      expect(result.errors).toHaveLength(0);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("should still error when a shared module's Node.js-using export is actually referenced", async () => {
    // Counterpart to the previous test: when the workflow really does pull in
    // the Node.js-using export (directly or transitively), the plugin must
    // still emit the violation.
    const tempDir = mkdtempSync(join(realTmpdir, 'node-module-plugin-test-'));
    const sharedFile = join(tempDir, 'shared.ts');
    const entryFile = join(tempDir, 'workflow.ts');
    const relativeShared = relative(process.cwd(), sharedFile);

    writeFileSync(
      sharedFile,
      `
      import { readFile } from "node:fs/promises";
      import path from "node:path";

      export const isSupportedValue = (value) => value === "ok";

      export async function readFixtureFile() {
        return readFile(path.join(process.cwd(), "fixture.txt"), "utf8");
      }
      `
    );
    writeFileSync(
      entryFile,
      `
      import { isSupportedValue, readFixtureFile } from "./shared.js";
      export async function workflow() {
        if (!isSupportedValue("ok")) throw new Error("nope");
        return readFixtureFile();
      }
      `
    );

    try {
      await esbuild.build({
        entryPoints: [entryFile],
        bundle: true,
        write: false,
        platform: 'neutral',
        logLevel: 'silent',
        plugins: [createNodeModuleErrorPlugin()],
      });
      throw new Error('Expected build to fail');
    } catch (error: any) {
      if (error && typeof error === 'object' && 'errors' in error) {
        const failure = error as esbuild.BuildFailure;
        const paths = failure.errors.map((e) => e.text);
        expect(paths.some((t) => t.includes('"node:fs/promises"'))).toBe(true);
        expect(paths.some((t) => t.includes('"node:path"'))).toBe(true);
        // Violations should be attributed to the shared module, not the entry.
        for (const err of failure.errors) {
          expect(err.location?.file).toBe(relativeShared);
        }
      } else {
        throw error;
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('should not point to JSDoc comments when finding usage', async () => {
    const testCode = `
      import { Writable } from "stream";
      /**
       * Convert a Web WritableStream<string> into a Node.js Writable stream
       */
      export function workflow() {
        return new Writable();
      }
    `;

    const { failure } = await buildWorkflowWithViolation(testCode);

    expect(failure.errors).toHaveLength(1);
    const violation = failure.errors[0];
    expect(violation.text).toContain('"stream" which is a Node.js module');
    // Should point to the actual code usage, not the JSDoc comment
    expect(violation.location?.lineText).toContain('new Writable()');
    expect(violation.location?.lineText).not.toContain('*');
  });

  it('should not point to single-line block comments when finding usage', async () => {
    const testCode = `
      import { Writable } from "stream";
      /* Writable is used below */
      export function workflow() {
        return new Writable();
      }
    `;

    const { failure } = await buildWorkflowWithViolation(testCode);

    expect(failure.errors).toHaveLength(1);
    const violation = failure.errors[0];
    // Should point to the actual code usage, not the comment
    expect(violation.location?.lineText).toContain('new Writable()');
  });

  it('should not treat comment delimiters inside strings as comments', async () => {
    const testCode = `
      import { Writable } from "stream";
      const pattern = "/* Writable */";
      export function workflow() {
        return new Writable();
      }
    `;

    const { failure } = await buildWorkflowWithViolation(testCode);

    expect(failure.errors).toHaveLength(1);
    const violation = failure.errors[0];
    expect(violation.text).toContain('"stream" which is a Node.js module');
    // Should point to actual code, not the string containing "Writable"
    expect(violation.location?.lineText).toContain('new Writable()');
  });

  it('should error on Bun module imports', async () => {
    const testCode = `
      import { serve } from "bun";
      export function workflow() {
        return serve({ port: 3000 });
      }
    `;

    const { failure, relativeEntry } =
      await buildWorkflowWithViolation(testCode);

    expect(failure.errors).toHaveLength(1);
    const violation = failure.errors[0];
    expect(violation.text).toContain('"bun" which is a Bun module');
    expect(violation.text).toContain('Bun modules are not available');
    expect(violation.location).toMatchObject({
      file: relativeEntry,
    });
  });

  it('should error on Bun subpath imports', async () => {
    const testCode = `
      import { Database } from "bun:sqlite";
      export function workflow() {
        return new Database("test.db");
      }
    `;

    const { failure, relativeEntry } =
      await buildWorkflowWithViolation(testCode);

    expect(failure.errors).toHaveLength(1);
    const violation = failure.errors[0];
    expect(violation.text).toContain('"bun:sqlite" which is a Bun module');
    expect(violation.text).toContain('Bun modules are not available');
    expect(violation.location).toMatchObject({
      file: relativeEntry,
    });
  });

  // https://github.com/vercel/workflow/issues/4903
  it('should error when a package using Node.js modules is imported across multiple lines', async () => {
    const { failure, relativePath } = await buildFixture(
      {
        'node_modules/fake-client/package.json': JSON.stringify({
          name: 'fake-client',
          main: 'index.js',
        }),
        'node_modules/fake-client/index.js': `
          import { Stream } from "stream";
          export const BookingStatus = new Stream();
          export const BookingType = {};
          export const SalesConsultationType = {};
        `,
        'schemas/bookings.ts': `import {
  BookingStatus,
  BookingType,
  SalesConsultationType,
} from "fake-client";

export const bookingStatusSchema = [BookingStatus, BookingType, SalesConsultationType];
`,
        'workflow.ts': `
          import { bookingStatusSchema } from "./schemas/bookings";
          export function workflow() {
            return bookingStatusSchema;
          }
        `,
      },
      'workflow.ts'
    );

    if (!failure) throw new Error('Expected build to fail');
    expect(failure.errors).toHaveLength(1);
    const violation = failure.errors[0];
    expect(violation.text).toContain('"fake-client"');
    expect(violation.text).toContain('which depends on Node.js modules');
    expect(violation.location).toMatchObject({
      file: relativePath('schemas/bookings.ts'),
      line: 7,
    });
    expect(violation.location?.lineText).toContain('BookingStatus');
  });

  it('should error when a Node.js module is imported across multiple lines', async () => {
    const { failure, relativePath } = await buildFixture(
      {
        'workflow.ts': `import {
  readFile,
  writeFile,
} from "fs";

export function workflow() {
  return [readFile, writeFile];
}
`,
      },
      'workflow.ts'
    );

    if (!failure) throw new Error('Expected build to fail');
    expect(failure.errors).toHaveLength(1);
    const violation = failure.errors[0];
    expect(violation.text).toContain('"fs" which is a Node.js module');
    expect(violation.location).toMatchObject({
      file: relativePath('workflow.ts'),
      line: 7,
    });
  });
});

describe('import chain in Node.js module violations', () => {
  /**
   * Bundles `workflows` the way the workflow builder does: a virtual stdin
   * entry that imports every workflow file, with `absWorkingDir` set to the
   * project, which is not the process cwd here. Workflow files register
   * themselves on `globalThis.__private_workflows`, as the SWC transform
   * makes them do, so tree-shaking keeps them.
   */
  async function bundleWorkflows(
    files: Record<string, string>,
    workflows: string[]
  ) {
    const tempDir = mkdtempSync(join(realTmpdir, 'node-module-chain-test-'));
    const { mkdirSync } = await import('node:fs');
    for (const [path, contents] of Object.entries(files)) {
      const absolutePath = join(tempDir, path);
      mkdirSync(resolve(absolutePath, '..'), { recursive: true });
      writeFileSync(absolutePath, contents);
    }
    try {
      await esbuild.build({
        stdin: {
          contents: workflows.map((file) => `import './${file}';`).join('\n'),
          resolveDir: tempDir,
          sourcefile: 'virtual-entry.js',
          loader: 'js',
        },
        absWorkingDir: tempDir,
        bundle: true,
        write: false,
        format: 'cjs',
        platform: 'neutral',
        logLevel: 'silent',
        plugins: [createNodeModuleErrorPlugin()],
      });
      throw new Error('Expected build to fail');
    } catch (error: any) {
      if (error && typeof error === 'object' && 'errors' in error) {
        return (error as esbuild.BuildFailure).errors;
      }
      throw error;
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  it('shows the chain from the workflow file through a barrel', async () => {
    const errors = await bundleWorkflows(
      {
        'workflows/order.ts': `
          import { checksum } from '../lib';
          export async function order(input: string) {
            'use workflow';
            return checksum(input);
          }
          globalThis.__private_workflows.set('order', order);
        `,
        'lib/index.ts': `export * from './hash';\nexport * from './format';`,
        'lib/format.ts': `export const format = (value: string) => value.trim();`,
        'lib/hash.ts': `
          import { createHash } from 'node:crypto';
          export const checksum = (value: string) =>
            createHash('sha256').update(value).digest('hex');
        `,
      },
      ['workflows/order.ts']
    );

    expect(errors).toHaveLength(1);
    expect(errors[0].text).toContain(
      [
        'Import chain from the workflow file:',
        '  workflows/order.ts',
        '  → lib/index.ts',
        '  → lib/hash.ts',
        '  → "node:crypto"',
      ].join('\n')
    );
    // The location still points at the file that uses the module.
    expect(errors[0].location?.file).toMatch(/lib[\\/]hash\.ts$/);
    expect(errors[0].text).toMatch(
      /\n\nLearn more: https:\/\/workflow-sdk\.dev/
    );
  });

  it('shortens long chains and names other workflow files that reach the module', async () => {
    const files: Record<string, string> = {
      'lib/fs.ts': `
        import { readFileSync } from 'node:fs';
        export const read = (path: string) => readFileSync(path, 'utf8');
      `,
    };
    // lib/m0 -> lib/m1 -> ... -> lib/m9 -> lib/fs
    for (let i = 0; i < 10; i += 1) {
      const next = i === 9 ? './fs' : `./m${i + 1}`;
      files[`lib/m${i}.ts`] = `export { read } from '${next}';`;
    }
    const workflows = ['a', 'b', 'c', 'd', 'e'].map((name) => {
      files[`workflows/${name}.ts`] = `
        import { read } from '../lib/m0';
        export async function ${name}() {
          'use workflow';
          return read('${name}');
        }
        globalThis.__private_workflows.set('${name}', ${name});
      `;
      return `workflows/${name}.ts`;
    });

    const errors = await bundleWorkflows(files, workflows);

    expect(errors).toHaveLength(1);
    const text = errors[0].text;
    expect(text).toContain(
      [
        'Import chain from the workflow file:',
        '  workflows/a.ts',
        '  → lib/m0.ts',
        '  → … 6 more modules',
        '  → lib/m7.ts',
        '  → lib/m8.ts',
        '  → lib/m9.ts',
        '  → lib/fs.ts',
        '  → "node:fs"',
      ].join('\n')
    );
    expect(text).toContain(
      'Also reached from 4 other workflow files: workflows/b.ts, workflows/c.ts, workflows/d.ts, and 1 more'
    );
  });

  it('names the package and the built-in it imports', async () => {
    const errors = await bundleWorkflows(
      {
        'workflows/report.ts': `
          import { query } from '../lib/db';
          export async function report() {
            'use workflow';
            return query('select 1');
          }
          globalThis.__private_workflows.set('report', report);
        `,
        'lib/db.ts': `
          import { connect } from 'fake-db';
          export const query = (sql: string) => connect().query(sql);
        `,
        'node_modules/fake-db/package.json': JSON.stringify({
          name: 'fake-db',
          main: 'index.js',
        }),
        'node_modules/fake-db/index.js': `
          const net = require('net');
          exports.connect = () => ({ socket: net.connect(), query: (sql) => sql });
        `,
      },
      ['workflows/report.ts']
    );

    expect(errors).toHaveLength(1);
    expect(errors[0].text).toContain('"fake-db" which depends on Node.js');
    expect(errors[0].text).toContain(
      [
        '  workflows/report.ts',
        '  → lib/db.ts',
        '  → "fake-db"',
        '  → "net"',
      ].join('\n')
    );
  });

  it('adds no chain when the workflow file imports the module itself', async () => {
    const errors = await bundleWorkflows(
      {
        'workflows/direct.ts': `
          import { readFileSync } from 'node:fs';
          export async function direct() {
            'use workflow';
            return readFileSync('x');
          }
          globalThis.__private_workflows.set('direct', direct);
        `,
      },
      ['workflows/direct.ts']
    );

    expect(errors).toHaveLength(1);
    expect(errors[0].text).not.toContain('Import chain');
    expect(errors[0].text).not.toContain('Also reached from');
  });
});

describe('builtins imported only by dependencies', () => {
  async function bundle(files: Record<string, string>) {
    const tempDir = mkdtempSync(join(realTmpdir, 'node-module-plugin-test-'));
    const { mkdirSync } = await import('node:fs');
    for (const [path, contents] of Object.entries(files)) {
      const absolutePath = join(tempDir, path);
      mkdirSync(resolve(absolutePath, '..'), { recursive: true });
      writeFileSync(absolutePath, contents);
    }
    try {
      return await esbuild.build({
        entryPoints: [join(tempDir, 'workflow.ts')],
        absWorkingDir: tempDir,
        bundle: true,
        write: false,
        format: 'cjs',
        platform: 'neutral',
        mainFields: ['module', 'main'],
        logLevel: 'silent',
        plugins: [createNodeModuleErrorPlugin()],
      });
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }

  const pkg = (name: string, index: string) => ({
    [`node_modules/${name}/package.json`]: JSON.stringify({
      name,
      main: 'index.js',
    }),
    [`node_modules/${name}/index.js`]: index,
  });

  it('bundles a stand-in instead of leaving the builtin external', async () => {
    const result = await bundle({
      ...pkg(
        'dep',
        [
          "const os = require('node:os');",
          'module.exports.host = () => os.hostname();',
          "module.exports.ok = () => 'ok';",
        ].join('\n')
      ),
      ...pkg('wrapper', "module.exports = require('dep');"),
      'workflow.ts': "import { ok } from 'wrapper';\nexport const run = ok;",
    });
    const text = result.outputFiles[0].text;

    expect(result.errors).toHaveLength(0);
    expect(text).not.toContain('require("node:os")');
    expect(formatUnavailableBuiltinWarning(result.metafile)).toContain(
      '"node:os" imported by node_modules/dep/index.js'
    );
  });

  it('does not report a stand-in that tree-shaking removed', async () => {
    const result = await bundle({
      'node_modules/dep/package.json': JSON.stringify({
        name: 'dep',
        type: 'module',
        module: 'index.js',
        sideEffects: false,
      }),
      'node_modules/dep/index.js': [
        "import { hostname } from 'node:os';",
        'export const host = () => hostname();',
        "export const ok = () => 'ok';",
      ].join('\n'),
      'node_modules/wrapper/package.json': JSON.stringify({
        name: 'wrapper',
        type: 'module',
        module: 'index.js',
        sideEffects: false,
      }),
      'node_modules/wrapper/index.js': "export * from 'dep';",
      'workflow.ts': "import { ok } from 'wrapper';\nexport const run = ok;",
    });

    expect(result.errors).toHaveLength(0);
    // The stand-in was resolved, then dropped with the unused export.
    expect(Object.keys(result.metafile?.inputs ?? {})).toContain(
      'workflow-unavailable-builtin:node:os'
    );
    expect(result.outputFiles[0].text).not.toContain(
      'NodeJsModuleInWorkflowError'
    );
    expect(formatUnavailableBuiltinWarning(result.metafile)).toBeUndefined();
  });
});

describe('createUnavailableBuiltinModule', () => {
  function load(specifier: string) {
    const module = { exports: {} as Record<string, any> };
    runInContext(
      createUnavailableBuiltinModule(specifier),
      createContext({ module, exports: module.exports })
    );
    return module.exports;
  }

  it('loads without throwing and keeps the named exports', () => {
    const zlib = load('node:zlib');
    expect(typeof zlib).toBe('object');
    expect(Object.keys(zlib)).toContain('gzipSync');
    // Feature detection at module load keeps working.
    expect(typeof zlib.crc32).toBe('function');
    expect(zlib.crc32.then).toBeUndefined();
  });

  it.each([
    'node:wasi',
    'node:sqlite',
    'punycode',
  ])('does not print a load-time warning for %s at build time', (specifier) => {
    const emitWarning = vi
      .spyOn(process, 'emitWarning')
      .mockImplementation(() => {});
    try {
      expect(Object.keys(load(specifier))).toEqual([]);
      expect(emitWarning).not.toHaveBeenCalled();
    } finally {
      emitWarning.mockRestore();
    }
  });

  it('throws a descriptive error when called, constructed or read through', () => {
    const { Buffer } = load('node:buffer');
    const { EventEmitter } = load('node:events');
    expect(() => Buffer.from('x')).toThrow(
      /Cannot use node:buffer\.Buffer\.from: "node:buffer" is a Node\.js module/
    );
    expect(() => new EventEmitter()).toThrow(/use step/);
    // Subclassing at module load still works; only instantiation throws.
    class Emitter extends EventEmitter {}
    expect(() => new Emitter()).toThrow(/node:events\.EventEmitter/);
    expect({} instanceof Buffer).toBe(false);
  });
});

describe('workflow-node-module-error helper functions', () => {
  describe('getPackageName', () => {
    it('should get the package name from simple node_modules path', () => {
      const packageName = getPackageName(
        '/Users/adrianlam/GitHub/workflow/node_modules/node-fetch/src/index.js'
      );
      expect(packageName).toBe('node-fetch');
    });

    it('should get the package name from pnpm nested path', () => {
      const packageName = getPackageName(
        '/Users/adrianlam/GitHub/workflow/node_modules/.pnpm/node-fetch@3.3.2/node_modules/node-fetch/src/index.js'
      );
      expect(packageName).toBe('node-fetch');
    });

    it('should get scoped package name', () => {
      const packageName = getPackageName(
        '/project/node_modules/@supabase/supabase-js/dist/index.js'
      );
      expect(packageName).toBe('@supabase/supabase-js');
    });

    it('should return null for paths without node_modules', () => {
      const packageName = getPackageName(
        '/Users/adrianlam/GitHub/workflow/src/index.js'
      );
      expect(packageName).toBeNull();
    });
  });

  describe('escapeRegExp', () => {
    it('should escape regex special characters', () => {
      expect(escapeRegExp('test.file')).toBe('test\\.file');
      expect(escapeRegExp('test*file')).toBe('test\\*file');
      expect(escapeRegExp('test+file')).toBe('test\\+file');
      expect(escapeRegExp('test?file')).toBe('test\\?file');
      expect(escapeRegExp('test^file')).toBe('test\\^file');
      expect(escapeRegExp('test$file')).toBe('test\\$file');
    });

    it('should escape brackets and braces', () => {
      expect(escapeRegExp('test{file}')).toBe('test\\{file\\}');
      expect(escapeRegExp('test[file]')).toBe('test\\[file\\]');
      expect(escapeRegExp('test(file)')).toBe('test\\(file\\)');
    });

    it('should escape pipes and backslashes', () => {
      expect(escapeRegExp('test|file')).toBe('test\\|file');
      expect(escapeRegExp('test\\file')).toBe('test\\\\file');
    });

    it('should handle strings without special characters', () => {
      expect(escapeRegExp('testfile')).toBe('testfile');
      expect(escapeRegExp('test-file')).toBe('test-file');
    });

    it('should handle package names with special characters', () => {
      expect(escapeRegExp('@supabase/supabase-js')).toBe(
        '@supabase/supabase-js'
      );
      expect(escapeRegExp('package.name')).toBe('package\\.name');
    });
  });

  describe('getImportedIdentifiers', () => {
    it('should extract namespace import identifier', () => {
      expect(getImportedIdentifiers('* as fs')).toEqual(['fs']);
      expect(getImportedIdentifiers('*   as   path')).toEqual(['path']);
    });

    it('should extract every named import', () => {
      expect(getImportedIdentifiers('{ readFile }')).toEqual(['readFile']);
      expect(getImportedIdentifiers('{ readFile, writeFile }')).toEqual([
        'readFile',
        'writeFile',
      ]);
      expect(getImportedIdentifiers('{\n  readFile,\n  writeFile,\n}')).toEqual(
        ['readFile', 'writeFile']
      );
    });

    it('should extract aliased named imports', () => {
      expect(getImportedIdentifiers('{ readFile as read }')).toEqual(['read']);
      expect(
        getImportedIdentifiers('{ readFile, writeFile as write }')
      ).toEqual(['readFile', 'write']);
      expect(getImportedIdentifiers('{ default as fs }')).toEqual(['fs']);
    });

    it('should extract default import', () => {
      expect(getImportedIdentifiers('fs')).toEqual(['fs']);
      expect(getImportedIdentifiers('myDefault')).toEqual(['myDefault']);
    });

    it('should extract default import alongside named or namespace imports', () => {
      expect(getImportedIdentifiers('fs, { readFile }')).toEqual([
        'fs',
        'readFile',
      ]);
      expect(getImportedIdentifiers('fs, * as ns')).toEqual(['fs', 'ns']);
    });

    it('should handle whitespace variations', () => {
      expect(getImportedIdentifiers('  { readFile }  ')).toEqual(['readFile']);
      expect(getImportedIdentifiers('{readFile}')).toEqual(['readFile']);
      expect(getImportedIdentifiers('{ readFile , writeFile }')).toEqual([
        'readFile',
        'writeFile',
      ]);
    });

    it('should skip type-only imports', () => {
      expect(getImportedIdentifiers('type { ReadStream }')).toEqual([]);
      expect(getImportedIdentifiers('type * as fs')).toEqual([]);
      expect(
        getImportedIdentifiers('{ type Stats, type Dirent as D, readFile }')
      ).toEqual(['readFile']);
      // `type` is also a valid binding name
      expect(getImportedIdentifiers('type')).toEqual(['type']);
      expect(getImportedIdentifiers('{ type as kind }')).toEqual(['kind']);
    });

    it('should return no identifiers for edge cases', () => {
      expect(getImportedIdentifiers('*')).toEqual([]);
      expect(getImportedIdentifiers('')).toEqual([]);
      expect(getImportedIdentifiers('{}')).toEqual([]);
    });
  });

  describe('getViolationLocation', () => {
    it('should find violation location for package name that appears in file', async () => {
      // Use the actual monorepo root as cwd
      const cwd = process.cwd();
      const testFile = 'src/node-module-esbuild-plugin.test.ts';

      // Test with 'vitest' which is actually imported in this file
      const location = await getViolationLocation(cwd, testFile, 'vitest');

      // The function should find 'vitest' in the import statement
      expect(location).toBeDefined();
      expect(location?.file).toBe(testFile);

      const contents = readFileSync(resolve(cwd, testFile), 'utf8');
      const lines = contents.split(/\r?\n/);
      const expectedLine =
        lines.findIndex((line) => line.includes(`describe(`)) + 1;

      expect(location?.line).toBe(expectedLine);
      expect(location?.column).toBe(0);
      expect(location?.lineText).toContain(`describe(`);
      expect(location?.length).toBe(8);
    });

    it('should return undefined for non-existent files', async () => {
      const cwd = process.cwd();
      const location = await getViolationLocation(
        cwd,
        'non-existent-file.ts',
        'some-package'
      );

      expect(location).toBeUndefined();
    });

    it('should return undefined for files without the package import', async () => {
      const cwd = process.cwd();
      const testFile = 'src/node-module-esbuild-plugin.test.ts';

      // This package is not imported in the test file
      const location = await getViolationLocation(
        cwd,
        testFile,
        'non-existent-package'
      );

      expect(location).toBeUndefined();
    });

    it('should return undefined when import is unused even if it can be parsed', async () => {
      const cwd = process.cwd();
      const testFile = 'src/node-module-esbuild-plugin.test.ts';

      // Test with 'node:http' which is imported in this file but never used
      const location = await getViolationLocation(cwd, testFile, 'node:http');

      // Since the identifier is never referenced (only imported), we should
      // not produce a location preview.
      expect(location).toBeUndefined();
    });

    it('should find the usage of a multi-line named import', async () => {
      const tempDir = mkdtempSync(join(realTmpdir, 'violation-location-'));
      writeFileSync(
        join(tempDir, 'file.ts'),
        `import {
  readFile,
  writeFile,
} from "node:fs";

export const read = readFile;
`
      );

      try {
        const location = await getViolationLocation(
          tempDir,
          'file.ts',
          'node:fs'
        );
        expect(location).toEqual({
          file: 'file.ts',
          line: 6,
          column: 20,
          lineText: 'export const read = readFile;',
          length: 'readFile'.length,
        });
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('should find the first usage of any imported binding', async () => {
      const tempDir = mkdtempSync(join(realTmpdir, 'violation-location-'));
      writeFileSync(
        join(tempDir, 'file.ts'),
        `import { readFile, writeFile as write } from "node:fs";

export const first = write;
export const second = readFile;
`
      );

      try {
        const location = await getViolationLocation(
          tempDir,
          'file.ts',
          'node:fs'
        );
        expect(location).toEqual({
          file: 'file.ts',
          line: 3,
          column: 'export const first = '.length,
          lineText: 'export const first = write;',
          length: 'write'.length,
        });
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it.each([
      [
        'an inline type specifier',
        'import { type Stats, writeFile }',
        'writeFile',
      ],
      ['a default import with named imports', 'import fs, { readFile }', 'fs'],
      [
        'a separate type-only import',
        'import type { Stats } from "node:fs";\nimport { writeFile }',
        'writeFile',
      ],
    ])('should find the usage past %s', async (_, imports, identifier) => {
      const tempDir = mkdtempSync(join(realTmpdir, 'violation-location-'));
      writeFileSync(
        join(tempDir, 'file.ts'),
        `${imports} from "node:fs";\n\nexport const value = ${identifier};\n`
      );

      try {
        const location = await getViolationLocation(
          tempDir,
          'file.ts',
          'node:fs'
        );
        expect(location).toMatchObject({
          lineText: `export const value = ${identifier};`,
          column: 'export const value = '.length,
          length: identifier.length,
        });
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('should find a usage that comes before a later import of the module', async () => {
      const tempDir = mkdtempSync(join(realTmpdir, 'violation-location-'));
      writeFileSync(
        join(tempDir, 'file.ts'),
        [
          'import { writeFile } from "node:fs";',
          'export const value = writeFile;',
          'import type { Stats } from "node:fs";',
          'export type S = Stats;',
          '',
        ].join('\n')
      );

      try {
        const location = await getViolationLocation(
          tempDir,
          'file.ts',
          'node:fs'
        );
        expect(location).toMatchObject({
          line: 2,
          lineText: 'export const value = writeFile;',
          column: 'export const value = '.length,
          length: 'writeFile'.length,
        });
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it("should not read a later import's bindings as a usage", async () => {
      const tempDir = mkdtempSync(join(realTmpdir, 'violation-location-'));
      writeFileSync(
        join(tempDir, 'file.ts'),
        [
          'import type { Stats } from "node:fs";',
          'import { writeFile } from "node:fs";',
          '',
          'export const value = writeFile;',
          '',
        ].join('\n')
      );

      try {
        const location = await getViolationLocation(
          tempDir,
          'file.ts',
          'node:fs'
        );
        expect(location).toMatchObject({
          line: 4,
          lineText: 'export const value = writeFile;',
        });
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('should not match across a preceding import statement', async () => {
      // A lazy cross-line match starting at the first `import` would capture
      // `a from "x";\nimport { b }` and pick the wrong identifier.
      const tempDir = mkdtempSync(join(realTmpdir, 'violation-location-'));
      writeFileSync(
        join(tempDir, 'file.ts'),
        `import a from "x";
import {
  b,
} from "node:fs";

export const first = a;
export const second = b;
`
      );

      try {
        const location = await getViolationLocation(
          tempDir,
          'file.ts',
          'node:fs'
        );
        expect(location).toMatchObject({
          line: 7,
          lineText: 'export const second = b;',
        });
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it.each([
      ['a line comment', '// import order matters here'],
      ['a JSDoc block', '/**\n * Helpers we import for the workflow\n */'],
    ])('should not start the match in %s that mentions import', async (_, comment) => {
      // Without anchoring the match to a statement start, it would begin at the
      // `import` in the comment and capture `order matters here\nimport fs` as
      // the specifier, losing the location of the default import.
      const tempDir = mkdtempSync(join(realTmpdir, 'violation-location-'));
      writeFileSync(
        join(tempDir, 'file.ts'),
        `${comment}\nimport fs from "node:fs";\n\nexport const read = fs.readFile;\n`
      );

      try {
        const location = await getViolationLocation(
          tempDir,
          'file.ts',
          'node:fs'
        );
        expect(location).toMatchObject({
          lineText: 'export const read = fs.readFile;',
          column: 'export const read = '.length,
          length: 'fs'.length,
        });
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('should find an identifier that contains `$`', async () => {
      const tempDir = mkdtempSync(join(realTmpdir, 'violation-location-'));
      writeFileSync(
        join(tempDir, 'file.ts'),
        'import { $ } from "bun";\n\nexport const list = () => $`ls`;\n'
      );

      try {
        const location = await getViolationLocation(tempDir, 'file.ts', 'bun');
        expect(location).toMatchObject({
          line: 3,
          column: 'export const list = () => '.length,
          length: 1,
        });
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });

    it('should find a multi-line import that follows another statement on the same line', async () => {
      const tempDir = mkdtempSync(join(realTmpdir, 'violation-location-'));
      writeFileSync(
        join(tempDir, 'file.ts'),
        `const x = 1; import {
  readFile,
} from "node:fs";

export const read = readFile;
`
      );

      try {
        const location = await getViolationLocation(
          tempDir,
          'file.ts',
          'node:fs'
        );
        expect(location).toMatchObject({
          line: 5,
          lineText: 'export const read = readFile;',
        });
      } finally {
        rmSync(tempDir, { recursive: true, force: true });
      }
    });
  });
});
