import { readFile } from 'node:fs/promises';
import { normalize, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { ERROR_SLUGS } from '@workflow/errors';
import builtinModules from 'builtin-modules';
import enhancedResolveOriginal from 'enhanced-resolve';
import type * as esbuild from 'esbuild';

const enhancedResolve = promisify(enhancedResolveOriginal);

// Match exact Node.js built-in module names:
// - "fs", "path", "stream" etc. (exact match)
// - "node:fs", "node:path" etc. (with node: prefix)
// But NOT "some-package/stream" or "eventsource-parser/stream"
const nodeModulesPattern = `(${builtinModules.join('|')})`;

// Match Bun modules:
// - "bun" (exact match)
// - "bun:sqlite", "bun:ffi" etc. (with bun: prefix)
const bunModulesRegex = /^bun(:|$)/;

// Combined regex for both Node.js and Bun modules
const runtimeModulesRegex = new RegExp(
  `^((node:)?${nodeModulesPattern}|bun(:.*)?)$`
);

type PackageViolation = {
  packageName: string;
  importer: string;
  path: string;
  location: Partial<esbuild.Location>;
};

/**
 * Get the package name from a file path.
 * @param filePath - The file path to get the package name from.
 * @returns The package name.
 */
export function getPackageName(filePath: string) {
  const normalized = filePath.replace(/\\/g, '/');
  const marker = '/node_modules/';
  const idx = normalized.lastIndexOf(marker);
  if (idx === -1) return null;

  const after = normalized.slice(idx + marker.length); // e.g. ".pnpm/node-fetch@3.3.2/node_modules/node-fetch/src/index.js"
  const segments = after.split('/');
  if (!segments.length) return null;

  let packageName = segments[0];

  // pnpm nests: ".pnpm/<pkg>@<version>/node_modules/<pkg>/..."
  if (packageName === '.pnpm' && segments.length >= 3) {
    packageName = segments[2];
  } else if (packageName.startsWith('@') && segments.length >= 2) {
    packageName = `${segments[0]}/${segments[1]}`;
  }

  return packageName;
}

/**
 * Get the package name from an import specifier.
 * @param specifier - The import specifier to parse.
 * @returns The package name (for bare package imports), otherwise null.
 */
function getPackageNameFromSpecifier(specifier: string) {
  // Not a bare package specifier (relative, absolute, or URL-like)
  if (
    !specifier ||
    specifier.startsWith('.') ||
    specifier.startsWith('/') ||
    /^[A-Za-z]:[\\/]/.test(specifier)
  ) {
    return null;
  }

  // Ignore runtime built-ins and URL-like specifiers
  if (
    runtimeModulesRegex.test(specifier) ||
    specifier.includes('://') ||
    specifier.startsWith('#')
  ) {
    return null;
  }

  const normalized = specifier.replace(/\\/g, '/');
  if (normalized.startsWith('@')) {
    const [scope, name] = normalized.split('/');
    if (!scope || !name) {
      return null;
    }
    return `${scope}/${name}`;
  }

  const [name] = normalized.split('/');
  return name ?? null;
}

/**
 * Escape a regular expression string.
 * @param value - The string to escape.
 * @returns The escaped string.
 */
export function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Get the runtime bindings an import clause introduces.
 * @param specifier - The import clause, e.g. `fs, { readFile as read }`.
 * @returns The local identifiers, skipping type-only imports.
 */
export function getImportedIdentifiers(specifier: string) {
  // `import type ...` is erased at compile time
  if (/^type\s/.test(specifier)) {
    return [];
  }

  const defaultImport = specifier.match(/^([A-Za-z_$][\w$]*)\s*(?:,|$)/)?.[1];
  const namespaceImport = specifier.match(/\*\s*as\s+([A-Za-z_$][\w$]*)/)?.[1];
  const namedImports = (specifier.match(/\{([^}]*)\}/)?.[1].split(',') ?? [])
    .map((token) => token.trim())
    // `type Foo` is erased; `type as foo` renames an export called `type`
    .filter((token) => !/^type\s+(?!as\b)/.test(token))
    // The local name follows `as` when the import is renamed
    .map((token) => token.match(/^(?:[\w$]+\s+as\s+)?([A-Za-z_$][\w$]*)/)?.[1]);

  return [defaultImport, namespaceImport, ...namedImports].filter(
    (identifier) => identifier !== undefined
  );
}

/**
 * Find the first usage of any of the identifiers in a list of lines.
 * @param lines - The list of lines to search in.
 * @param startIndex - The index to start searching from.
 * @param identifiers - The identifiers to search for.
 * @returns The first usage of any of the identifiers.
 */
function findIdentifierUsage(
  lines: string[],
  startIndex: number,
  identifiers: string[],
  skipLines: ReadonlySet<number> = new Set()
) {
  // `\b` treats `$` as a non-word character, so it can't bound identifiers
  // such as Bun's `$`; look around for identifier characters instead.
  const usageRegex = new RegExp(
    `(?<![\\w$])(?:${identifiers.map(escapeRegExp).join('|')})(?![\\w$])`
  );
  let inBlockComment = false;

  for (let i = startIndex; i < lines.length; i += 1) {
    if (skipLines.has(i)) continue;
    // Strip string literals first so that comment delimiters inside strings
    // (e.g. `const s = "/*";`) don't confuse the comment scanner.
    const stringsStripped = lines[i]
      .replace(/'(?:[^'\\]|\\.)*'/g, (s) => ' '.repeat(s.length))
      .replace(/"(?:[^"\\]|\\.)*"/g, (s) => ' '.repeat(s.length))
      .replace(/`(?:[^`\\]|\\.)*`/g, (s) => ' '.repeat(s.length));

    let line = stringsStripped;

    // Handle multi-line block comments (including JSDoc)
    if (inBlockComment) {
      const endIdx = line.indexOf('*/');
      if (endIdx === -1) {
        continue;
      }
      line = ' '.repeat(endIdx + 2) + line.slice(endIdx + 2);
      inBlockComment = false;
    }

    // Scan for comments, replacing them with spaces
    let processed = '';
    let j = 0;
    while (j < line.length) {
      if (line[j] === '/' && line[j + 1] === '/') {
        processed += ' '.repeat(line.length - j);
        break;
      }
      if (line[j] === '/' && line[j + 1] === '*') {
        const endIdx = line.indexOf('*/', j + 2);
        if (endIdx !== -1) {
          const len = endIdx + 2 - j;
          processed += ' '.repeat(len);
          j = endIdx + 2;
        } else {
          processed += ' '.repeat(line.length - j);
          inBlockComment = true;
          break;
        }
      } else {
        processed += line[j];
        j += 1;
      }
    }

    const match = processed.match(usageRegex);
    if (match && match.index !== undefined) {
      return {
        line: i,
        column: match.index,
        lineText: lines[i],
        length: match[0].length,
      };
    }
  }
}

/**
 * Get the location of a violation.
 * @param cwd - The current working directory.
 * @param relativePath - The relative path to the file.
 * @param packageName - The name of the package.
 * @returns The location of the violation.
 */
export async function getViolationLocation(
  cwd: string,
  relativePath: string,
  packageName: string
) {
  try {
    const absolutePath = resolve(cwd, relativePath);
    const contents = await readFile(absolutePath, 'utf8');
    const lines = contents.split(/\r?\n/);

    // Match against the whole file so imports spanning several lines are
    // found. The specifier excludes `;` and quotes so a match can't start at
    // an earlier import statement and run on into this one. The match must
    // also start a statement (line start or after `;`), allowing whitespace
    // (including a BOM) and block comments before the import keyword.
    const importRegex = new RegExp(
      `(?:^|;)(?:\\s|/\\*[\\s\\S]*?\\*/)*import\\s+([^;'"]+?)\\s+from\\s+['"]${escapeRegExp(packageName)}(?:/[^'"]*)?['"]`,
      'gm'
    );
    // The module can be imported more than once (e.g. `import type` next to
    // a value import), so collect the bindings of every import. A binding can
    // be used before a later import of the same module, so search from the
    // end of the first import and skip the lines of every import, whose
    // bindings would otherwise read as usages.
    const importMatches = [...contents.matchAll(importRegex)];
    const importLines = importMatches.map((match) => {
      // Skip the leading `;`, whitespace and comments allowed before the
      // `import` keyword so earlier lines aren't treated as import lines.
      const prefixLength =
        match[0].match(/^;?(?:\s|\/\*[\s\S]*?\*\/)*/)?.[0].length ?? 0;
      const importText = match[0].slice(prefixLength);
      const start =
        contents.slice(0, (match.index ?? 0) + prefixLength).split(/\r?\n/)
          .length - 1;
      return { start, end: start + importText.split(/\r?\n/).length - 1 };
    });

    if (importLines.length > 0) {
      const endLine = importLines[0].end;
      const skipLines = new Set(
        importLines.flatMap(({ start, end }) =>
          Array.from({ length: end - start + 1 }, (_, k) => start + k)
        )
      );

      const identifiers = importMatches.flatMap((match) =>
        getImportedIdentifiers(match[1].trim())
      );
      if (identifiers.length > 0) {
        const usage = findIdentifierUsage(
          lines,
          endLine + 1,
          identifiers,
          skipLines
        );
        if (usage) {
          return {
            file: relativePath,
            line: usage.line + 1,
            column: usage.column,
            lineText: usage.lineText,
            length: usage.length,
          };
        }

        // Identifiers exist but are never referenced; surface no location
        return undefined;
      }

      // Fallback: if we can't extract identifier, point to package name
      const line = lines[endLine];
      const columnIndex = line.indexOf(packageName);
      if (columnIndex !== -1) {
        return {
          file: relativePath,
          line: endLine + 1,
          column: columnIndex,
          lineText: line,
          length: packageName.length,
        };
      }
    }
  } catch {
    // ignore file read failures, fallback to no location info
  }
}

/**
 * Get the module type label for error messages.
 * @param modulePath - The module path to check.
 * @returns The module type label.
 */
function getModuleTypeLabel(modulePath: string): string {
  if (bunModulesRegex.test(modulePath)) {
    return 'Bun';
  }
  return 'Node.js';
}

/**
 * Create an esbuild plugin to detect violations of the Node.js module usage rule.
 * This plugin prevents workflow functions from importing Node.js or Bun built-in
 * modules, which are not available in the sandboxed workflow runtime.
 */
export function createNodeModuleErrorPlugin(): esbuild.Plugin {
  return {
    name: 'workflow-node-module-error',
    setup(build) {
      const cwd = process.cwd();
      const importParents = new Map<string, string>();
      const packageViolations: PackageViolation[] = [];
      const seenViolations = new Set<string>();

      // Track ALL import relationships to build the dependency graph.
      // This is necessary to trace transitive dependencies back to user code.
      // Performance impact is minimal as we only store path mappings.
      build.onResolve({ filter: /.*/ }, async (args) => {
        if (!args.importer) return null;

        const parentValue = normalize(args.importer);
        const specifierPackageName = getPackageNameFromSpecifier(args.path);

        try {
          const resolvedChild = await enhancedResolve(
            args.resolveDir,
            args.path
          );

          if (resolvedChild) {
            const childKey = normalize(resolvedChild);
            importParents.set(childKey, parentValue);

            // Record the resolved package edge so transitive builtin usage can
            // still trace back even when esbuild and enhanced-resolve pick
            // different entry files (e.g. `module` vs `main`).
            const resolvedPackageName = getPackageName(childKey);
            if (resolvedPackageName) {
              importParents.set(resolvedPackageName, parentValue);
            }
          }

          // Also preserve the bare package-specifier edge (e.g. "postgres"),
          // which is the fallback key used when tracing from files in
          // node_modules back to user code.
          if (specifierPackageName) {
            importParents.set(specifierPackageName, parentValue);
          }
        } catch {
          // For built-in modules that can't be resolved, still track using the import path
          const childKey = args.path;
          importParents.set(childKey, parentValue);

          if (specifierPackageName) {
            importParents.set(specifierPackageName, parentValue);
          }
        }
        return null;
      });

      // Detect Node.js and Bun module imports
      build.onResolve({ filter: runtimeModulesRegex }, async (args) => {
        const importerPath = resolve(cwd, args.importer);
        let current = importerPath;
        const chain: string[] = [];
        const visited = new Set<string>();
        while (current) {
          if (visited.has(current)) {
            break;
          }
          visited.add(current);
          chain.push(current);
          let next = importParents.get(current);

          // If we can't find the parent and current is in node_modules,
          // try looking up by potential package import strings
          if (!next && current.includes('node_modules')) {
            const packageName = getPackageName(current);
            if (packageName) {
              // Try the package name directly
              next = importParents.get(packageName);
              if (!next) {
                // Try with node: prefix
                next = importParents.get(`node:${packageName}`);
              }
            }
          }

          current = next ?? '';
        }
        const filteredChain = chain.filter(
          (path) => !path.includes('node_modules')
        );

        const workflowFile = filteredChain[0] ?? importerPath;

        if (!workflowFile || workflowFile.includes('node_modules')) {
          return {
            path: args.path,
            external: true,
          };
        }

        const packageName = importerPath.includes('node_modules')
          ? (getPackageName(importerPath) ?? args.path)
          : args.path;

        const relativeWorkflowFile = relative(cwd, workflowFile);
        const violationKey = `${packageName}:${relativeWorkflowFile}`;

        if (!seenViolations.has(violationKey)) {
          seenViolations.add(violationKey);
          const location = await getViolationLocation(
            cwd,
            relativeWorkflowFile,
            packageName
          );
          // Only report violations where we can find the import location.
          // If we can't find it, the package is likely a transitive dependency
          // that the user didn't directly import - we'll report the top-level
          // package they did import instead.
          if (location) {
            packageViolations.push({
              path: args.path,
              importer: relativeWorkflowFile,
              packageName,
              location,
            });
          }
        }

        return {
          path: args.path,
          external: true,
        };
      });

      // Report all violations at the end of the build
      build.onEnd(() => {
        if (packageViolations.length > 0) {
          return {
            errors: packageViolations.map((violation) => {
              const isBuiltinModule = runtimeModulesRegex.test(
                violation.packageName
              );
              const moduleType = getModuleTypeLabel(violation.path);

              // Different messages for built-in modules vs npm packages that use them
              const text = isBuiltinModule
                ? `You are attempting to use "${violation.packageName}" which is a ${moduleType} module. ${moduleType} modules are not available in workflow functions.\n\nLearn more: https://useworkflow.dev/err/${ERROR_SLUGS.NODE_JS_MODULE_IN_WORKFLOW}`
                : `You are attempting to use "${violation.packageName}" which depends on ${moduleType} modules. Packages that depend on ${moduleType} modules are not available in workflow functions.\n\nLearn more: https://useworkflow.dev/err/${ERROR_SLUGS.NODE_JS_MODULE_IN_WORKFLOW}`;

              return {
                text,
                location: violation.location
                  ? {
                      ...violation.location,
                      suggestion: 'Move this function into a step function.',
                    }
                  : undefined,
              };
            }),
          };
        }
      });
    },
  };
}
