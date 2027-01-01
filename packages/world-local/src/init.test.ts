import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DataDirAccessError,
  DataDirVersionError,
  ensureDataDir,
  formatVersion,
  formatVersionFile,
  getPackageInfo,
  initDataDir,
  type ParsedVersion,
  parseVersion,
  parseVersionFile,
  upgradeVersion,
} from './init.js';
import { permissionEnforcement } from './test-helpers.js';

describe('parseVersion', () => {
  it('should parse a simple version string', () => {
    const result = parseVersion('1.2.3');
    expect(result).toEqual({
      major: 1,
      minor: 2,
      patch: 3,
      prerelease: undefined,
      raw: '1.2.3',
    });
  });

  it('should parse a version with prerelease tag', () => {
    const result = parseVersion('4.0.1-beta.20');
    expect(result).toEqual({
      major: 4,
      minor: 0,
      patch: 1,
      prerelease: 'beta.20',
      raw: '4.0.1-beta.20',
    });
  });

  it('should parse a version with alpha prerelease', () => {
    const result = parseVersion('2.0.0-alpha.1');
    expect(result).toEqual({
      major: 2,
      minor: 0,
      patch: 0,
      prerelease: 'alpha.1',
      raw: '2.0.0-alpha.1',
    });
  });

  it('should throw for invalid version strings', () => {
    expect(() => parseVersion('invalid')).toThrow('Invalid version string');
    expect(() => parseVersion('1.2')).toThrow('Invalid version string');
    expect(() => parseVersion('1.2.3.4')).toThrow('Invalid version string');
    expect(() => parseVersion('')).toThrow('Invalid version string');
  });
});

describe('formatVersion', () => {
  it('should format a simple version', () => {
    const version: ParsedVersion = {
      major: 1,
      minor: 2,
      patch: 3,
      raw: '1.2.3',
    };
    expect(formatVersion(version)).toBe('1.2.3');
  });

  it('should format a version with prerelease', () => {
    const version: ParsedVersion = {
      major: 4,
      minor: 0,
      patch: 1,
      prerelease: 'beta.20',
      raw: '4.0.1-beta.20',
    };
    expect(formatVersion(version)).toBe('4.0.1-beta.20');
  });
});

describe('parseVersionFile', () => {
  it('should parse a version file content', () => {
    const result = parseVersionFile('@workflow/world-local@4.0.1-beta.20');
    expect(result.packageName).toBe('@workflow/world-local');
    expect(result.version.major).toBe(4);
    expect(result.version.minor).toBe(0);
    expect(result.version.patch).toBe(1);
    expect(result.version.prerelease).toBe('beta.20');
  });

  it('should handle content with whitespace', () => {
    const result = parseVersionFile('  @workflow/world-local@1.0.0  \n');
    expect(result.packageName).toBe('@workflow/world-local');
    expect(result.version.major).toBe(1);
  });

  it('should throw for invalid content', () => {
    expect(() => parseVersionFile('invalid-content')).toThrow(
      'Invalid version file content'
    );
    expect(() => parseVersionFile('')).toThrow('Invalid version file content');
  });
});

describe('formatVersionFile', () => {
  it('should format version file content', () => {
    const version: ParsedVersion = {
      major: 4,
      minor: 0,
      patch: 1,
      prerelease: 'beta.20',
      raw: '4.0.1-beta.20',
    };
    const result = formatVersionFile('@workflow/world-local', version);
    expect(result).toBe('@workflow/world-local@4.0.1-beta.20');
  });
});

describe('upgradeVersion', () => {
  it('should log upgrade message on stderr', () => {
    const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const oldVersion = parseVersion('3.0.0');
    const newVersion = parseVersion('4.0.1-beta.20');

    upgradeVersion(oldVersion, newVersion);

    expect(consoleSpy).toHaveBeenCalledWith(
      '[world-local] Upgrading from version 3.0.0 to 4.0.1-beta.20'
    );

    consoleSpy.mockRestore();
  });
});

describe('ensureDataDir', () => {
  let testBaseDir: string;

  beforeEach(() => {
    testBaseDir = path.join(
      tmpdir(),
      `workflow-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    mkdirSync(testBaseDir, { recursive: true });
  });

  afterEach(() => {
    try {
      if (existsSync(testBaseDir)) {
        chmodSync(testBaseDir, 0o755);
      }
      rmSync(testBaseDir, { recursive: true });
    } catch {
      // Ignore cleanup errors
    }
  });

  describe('concurrent checks', () => {
    // Real file operations. On Windows a probe file two calls share fails one
    // of them with EPERM (see init-write-probe.test.ts for that rule on every
    // OS); here they must simply all succeed and leave no probe behind.
    it('20 concurrent checks of one directory all succeed', async () => {
      const dataDir = path.join(testBaseDir, 'shared');
      await expect(
        Promise.all(Array.from({ length: 20 }, () => ensureDataDir(dataDir)))
      ).resolves.toHaveLength(20);
      expect(
        readdirSync(dataDir).filter((name) =>
          name.startsWith('.workflow-write-test-')
        )
      ).toEqual([]);
    });

    it('createWorld() followed at once by start() succeeds', async () => {
      const { createWorld } = await import('./index.js');
      const dataDir = path.join(testBaseDir, 'world');
      const world = createWorld({ dataDir });
      try {
        await expect(world.start?.()).resolves.toBeUndefined();
        expect(existsSync(path.join(dataDir, 'queue-auth-key'))).toBe(true);
      } finally {
        await world.close?.();
      }
    });
  });

  describe('.gitignore', () => {
    const gitignore = (dir: string) => path.join(dir, '.gitignore');

    it('writes one ignoring everything into a directory it creates', async () => {
      const dataDir = path.join(testBaseDir, 'new-data-dir');

      await ensureDataDir(dataDir);

      expect(readFileSync(gitignore(dataDir), 'utf8')).toBe('*\n');
    });

    it('writes one into an existing directory that has none', async () => {
      // A data directory from a release that wrote no `.gitignore`.
      const dataDir = path.join(testBaseDir, 'existing');
      mkdirSync(path.join(dataDir, 'runs'), { recursive: true });

      await ensureDataDir(dataDir);

      expect(readFileSync(gitignore(dataDir), 'utf8')).toBe('*\n');
    });

    it('never overwrites an existing one', async () => {
      const dataDir = path.join(testBaseDir, 'existing');
      mkdirSync(dataDir, { recursive: true });
      writeFileSync(gitignore(dataDir), 'mine\n');

      await ensureDataDir(dataDir);
      await ensureDataDir(dataDir);

      expect(readFileSync(gitignore(dataDir), 'utf8')).toBe('mine\n');
    });

    it('writes it again after it is deleted', async () => {
      const dataDir = path.join(testBaseDir, 'existing');
      await ensureDataDir(dataDir);
      rmSync(gitignore(dataDir));

      await ensureDataDir(dataDir);

      expect(readFileSync(gitignore(dataDir), 'utf8')).toBe('*\n');
    });

    it('does not fail when the path is taken by a directory', async () => {
      const dataDir = path.join(testBaseDir, 'existing');
      mkdirSync(gitignore(dataDir), { recursive: true });

      await expect(ensureDataDir(dataDir)).resolves.toBeUndefined();
    });
  });

  describe('directory creation', () => {
    it('should create the directory if it does not exist', async () => {
      const dataDir = path.join(testBaseDir, 'new-data-dir');
      expect(existsSync(dataDir)).toBe(false);

      await ensureDataDir(dataDir);

      expect(existsSync(dataDir)).toBe(true);
    });

    it('should create nested directories recursively', async () => {
      const dataDir = path.join(testBaseDir, 'level1', 'level2', 'level3');
      expect(existsSync(dataDir)).toBe(false);

      await ensureDataDir(dataDir);

      expect(existsSync(dataDir)).toBe(true);
    });

    it('should not throw if the directory already exists', async () => {
      const dataDir = path.join(testBaseDir, 'existing-dir');
      mkdirSync(dataDir);
      expect(existsSync(dataDir)).toBe(true);

      await expect(ensureDataDir(dataDir)).resolves.not.toThrow();
    });

    it('should handle relative paths by resolving to absolute paths', async () => {
      const originalCwd = process.cwd();
      try {
        process.chdir(testBaseDir);
        const relativeDir = 'relative-data-dir';

        await ensureDataDir(relativeDir);

        expect(existsSync(path.join(testBaseDir, relativeDir))).toBe(true);
      } finally {
        process.chdir(originalCwd);
      }
    });
  });

  describe('permission errors', () => {
    // These cases simulate the failure with `chmod`, so they can only run
    // where the permission bits are actually enforced — see
    // `permissionEnforcement`.
    it.skipIf(!permissionEnforcement.accessCheck)(
      'should throw DataDirAccessError if directory is not readable',
      async () => {
        const dataDir = path.join(testBaseDir, 'unreadable-dir');
        mkdirSync(dataDir);
        chmodSync(dataDir, 0o000);

        try {
          await expect(ensureDataDir(dataDir)).rejects.toThrow(
            DataDirAccessError
          );
          await expect(ensureDataDir(dataDir)).rejects.toThrow(/not readable/);
        } finally {
          chmodSync(dataDir, 0o755);
        }
      }
    );

    it.skipIf(!permissionEnforcement.write)(
      'should throw DataDirAccessError if directory is not writable',
      async () => {
        const dataDir = path.join(testBaseDir, 'readonly-dir');
        mkdirSync(dataDir);
        chmodSync(dataDir, 0o555);

        try {
          await expect(ensureDataDir(dataDir)).rejects.toThrow(
            DataDirAccessError
          );
          await expect(ensureDataDir(dataDir)).rejects.toThrow(/not writable/);
        } finally {
          chmodSync(dataDir, 0o755);
        }
      }
    );

    it.skipIf(!permissionEnforcement.write)(
      'should throw DataDirAccessError if parent directory is not writable',
      async () => {
        const parentDir = path.join(testBaseDir, 'readonly-parent');
        mkdirSync(parentDir);
        chmodSync(parentDir, 0o555);

        const dataDir = path.join(parentDir, 'new-child-dir');

        try {
          await expect(ensureDataDir(dataDir)).rejects.toThrow(
            DataDirAccessError
          );
          await expect(ensureDataDir(dataDir)).rejects.toThrow(
            /Failed to create data directory/
          );
        } finally {
          chmodSync(parentDir, 0o755);
        }
      }
    );
  });

  describe('DataDirAccessError', () => {
    it('should include the data directory path in the error', async () => {
      const dataDir = path.join(testBaseDir, 'readonly-parent-for-error');
      const isWindows = process.platform === 'win32';

      if (!isWindows) {
        mkdirSync(dataDir);
        chmodSync(dataDir, 0o555);

        const childDir = path.join(dataDir, 'child');

        try {
          await ensureDataDir(childDir);
        } catch (error) {
          expect(error).toBeInstanceOf(DataDirAccessError);
          expect((error as DataDirAccessError).dataDir).toBe(childDir);
        } finally {
          chmodSync(dataDir, 0o755);
        }
      }
    });

    it('should include the error code when available', async () => {
      const isWindows = process.platform === 'win32';

      if (!isWindows) {
        const parentDir = path.join(testBaseDir, 'readonly-parent-for-code');
        mkdirSync(parentDir);
        chmodSync(parentDir, 0o555);

        const dataDir = path.join(parentDir, 'child');

        try {
          await ensureDataDir(dataDir);
        } catch (error) {
          expect(error).toBeInstanceOf(DataDirAccessError);
          expect((error as DataDirAccessError).code).toBeDefined();
        } finally {
          chmodSync(parentDir, 0o755);
        }
      }
    });
  });

  describe('edge cases', () => {
    it('should handle empty string by creating directory at current path', async () => {
      const originalCwd = process.cwd();
      try {
        process.chdir(testBaseDir);
        await expect(ensureDataDir('.')).resolves.not.toThrow();
      } finally {
        process.chdir(originalCwd);
      }
    });

    it('should handle paths with special characters', async () => {
      const dataDir = path.join(testBaseDir, 'special-chars-dir-@#$%');

      await ensureDataDir(dataDir);

      expect(existsSync(dataDir)).toBe(true);
    });

    it('should handle paths with spaces', async () => {
      const dataDir = path.join(testBaseDir, 'dir with spaces');

      await ensureDataDir(dataDir);

      expect(existsSync(dataDir)).toBe(true);
    });
  });
});

describe('initDataDir', () => {
  let testBaseDir: string;

  beforeEach(() => {
    testBaseDir = path.join(
      tmpdir(),
      `workflow-init-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    mkdirSync(testBaseDir, { recursive: true });
  });

  afterEach(() => {
    try {
      rmSync(testBaseDir, { recursive: true });
    } catch {
      // Ignore cleanup errors
    }
    vi.restoreAllMocks();
  });

  it('should create version.txt for new data directory', async () => {
    const dataDir = path.join(testBaseDir, 'new-data');

    await initDataDir(dataDir);

    const versionPath = path.join(dataDir, 'version.txt');
    expect(existsSync(versionPath)).toBe(true);

    const content = readFileSync(versionPath, 'utf-8');
    expect(content).toMatch(/^@workflow\/world-local@\d+\.\d+\.\d+/);
  });

  it('should not modify version.txt if version matches', async () => {
    const dataDir = path.join(testBaseDir, 'existing-data');
    mkdirSync(dataDir, { recursive: true });

    // Write the current version
    const packageInfo = await getPackageInfo();
    const versionPath = path.join(dataDir, 'version.txt');
    const currentVersion = `${packageInfo.name}@${packageInfo.version}`;
    writeFileSync(versionPath, currentVersion);

    const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await initDataDir(dataDir);

    // Should not log upgrade message since versions match
    expect(consoleSpy).not.toHaveBeenCalled();

    // File should remain unchanged
    const content = readFileSync(versionPath, 'utf-8');
    expect(content).toBe(currentVersion);
  });

  it('should call upgradeVersion when versions differ', async () => {
    const dataDir = path.join(testBaseDir, 'old-data');
    mkdirSync(dataDir, { recursive: true });

    // Write an older version
    const versionPath = path.join(dataDir, 'version.txt');
    writeFileSync(versionPath, '@workflow/world-local@3.0.0');

    const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await initDataDir(dataDir);

    // Should log upgrade message
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining('Upgrading from version 3.0.0')
    );

    // File should be updated to current package version
    const content = readFileSync(versionPath, 'utf-8');
    const packageInfo = await getPackageInfo();
    expect(content).toBe(`${packageInfo.name}@${packageInfo.version}`);
  });

  it('should handle data directory with newer version', async () => {
    const dataDir = path.join(testBaseDir, 'newer-data');
    mkdirSync(dataDir, { recursive: true });

    // Write a newer version (simulating downgrade scenario)
    const packageInfo = await getPackageInfo();
    const newerVersion = `${parseVersion(packageInfo.version).major + 1}.0.0`;
    const versionPath = path.join(dataDir, 'version.txt');
    writeFileSync(versionPath, `${packageInfo.name}@${newerVersion}`);

    const consoleSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    // This will call upgradeVersion which just logs for now
    await initDataDir(dataDir);

    // Should log the upgrade message (even for "downgrades")
    expect(consoleSpy).toHaveBeenCalledWith(
      expect.stringContaining(`Upgrading from version ${newerVersion}`)
    );
  });
});

describe('initDataDir legacy JSON layout', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = path.join(
      tmpdir(),
      `workflow-init-layout-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(
      path.join(dataDir, 'version.txt'),
      '@workflow/world-local@4.1.0'
    );
    mkdirSync(path.join(dataDir, 'runs'));
    writeFileSync(path.join(dataDir, 'runs', 'wrun_A.json'), '{}');
  });

  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('leaves the JSON data of earlier releases in place', async () => {
    mkdirSync(path.join(dataDir, 'events', 'wrun_A'), { recursive: true });
    writeFileSync(
      path.join(dataDir, 'events', 'wrun_A', 'wrun_A-evnt_1.json'),
      '{}'
    );
    mkdirSync(path.join(dataDir, '.locks', 'runs'), { recursive: true });
    writeFileSync(path.join(dataDir, '.locks', 'runs', 'wrun_A.terminal'), '');
    mkdirSync(path.join(dataDir, 'streams'));
    writeFileSync(path.join(dataDir, 'streams', 'user-notes.txt'), 'x');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await initDataDir(dataDir);

    for (const kept of [
      path.join('runs', 'wrun_A.json'),
      path.join('events', 'wrun_A', 'wrun_A-evnt_1.json'),
      path.join('.locks', 'runs', 'wrun_A.terminal'),
      path.join('streams', 'user-notes.txt'),
    ]) {
      expect(existsSync(path.join(dataDir, kept))).toBe(true);
    }
    expect(warn).not.toHaveBeenCalledWith(
      expect.stringContaining('Deleting local workflow data')
    );
  });

  it('starts next to the JSON data, with or without a version file or database', async () => {
    rmSync(path.join(dataDir, 'version.txt'));
    writeFileSync(path.join(dataDir, 'world.db'), '');

    await expect(initDataDir(dataDir)).resolves.toBeUndefined();
    expect(existsSync(path.join(dataDir, 'runs', 'wrun_A.json'))).toBe(true);
  });
});

describe('DataDirVersionError', () => {
  it('should store version information', () => {
    const oldVersion = parseVersion('1.0.0');
    const newVersion = parseVersion('2.0.0');

    const error = new DataDirVersionError(
      'Incompatible',
      oldVersion,
      newVersion,
      '1.5.0'
    );

    expect(error.name).toBe('DataDirVersionError');
    expect(error.oldVersion).toBe(oldVersion);
    expect(error.newVersion).toBe(newVersion);
    expect(error.suggestedVersion).toBe('1.5.0');
    expect(error.message).toBe('Incompatible');
  });

  it('should work without suggested version', () => {
    const oldVersion = parseVersion('1.0.0');
    const newVersion = parseVersion('2.0.0');

    const error = new DataDirVersionError(
      'Incompatible',
      oldVersion,
      newVersion
    );

    expect(error.suggestedVersion).toBeUndefined();
  });
});

describe('getPackageInfo', () => {
  const expectedPkg = JSON.parse(
    readFileSync(
      fileURLToPath(new URL('../package.json', import.meta.url)),
      'utf-8'
    )
  ) as { name: string; version: string };

  it('returns the build-time embedded package name and valid semver version', async () => {
    const info = await getPackageInfo();
    expect(info).toEqual({
      name: expectedPkg.name,
      version: expectedPkg.version,
    });
    expect(parseVersion(info.version).raw).toBe(expectedPkg.version);
  });

  it('does not read package.json or fall back to "bundled" when bundled', async () => {
    const dataDir = path.join(
      tmpdir(),
      `workflow-bundled-init-test-${Date.now()}-${Math.random().toString(36).slice(2)}`
    );
    const packageJsonReads: string[] = [];

    vi.resetModules();
    vi.doMock('node:fs/promises', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:fs/promises')>();
      return {
        ...actual,
        readFile: vi.fn((filePath: unknown, ...args: unknown[]) => {
          if (String(filePath).endsWith('package.json')) {
            packageJsonReads.push(String(filePath));
            return Promise.reject(
              Object.assign(new Error('ENOENT: no such file'), {
                code: 'ENOENT',
              })
            );
          }
          return (actual.readFile as (...a: unknown[]) => unknown)(
            filePath,
            ...args
          );
        }),
      };
    });

    try {
      const bundledInit = await import('./init.js');
      const info = await bundledInit.getPackageInfo();
      expect(info).toEqual({
        name: expectedPkg.name,
        version: expectedPkg.version,
      });
      expect(packageJsonReads).toEqual([]);

      await bundledInit.initDataDir(dataDir);
      expect(readFileSync(path.join(dataDir, 'version.txt'), 'utf-8')).toBe(
        `${expectedPkg.name}@${expectedPkg.version}`
      );
    } finally {
      vi.doUnmock('node:fs/promises');
      vi.resetModules();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});
