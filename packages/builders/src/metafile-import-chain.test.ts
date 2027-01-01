import type * as esbuild from 'esbuild';
import { describe, expect, it } from 'vitest';
import {
  buildImportChainIndex,
  formatImportChain,
  importChainTo,
  rootsReaching,
} from './metafile-import-chain.js';

function metafileFrom(
  entry: string,
  edges: Record<string, string[]>
): esbuild.Metafile {
  const inputs: esbuild.Metafile['inputs'] = {};
  for (const [input, imports] of Object.entries(edges)) {
    inputs[input] = {
      bytes: 0,
      imports: imports.map((path) => ({ path, kind: 'import-statement' })),
    };
    for (const path of imports) {
      inputs[path] ??= { bytes: 0, imports: [] };
    }
  }
  return {
    inputs,
    outputs: {
      'out.js': {
        bytes: 0,
        inputs: {},
        imports: [],
        exports: [],
        entryPoint: entry,
      },
    },
  };
}

describe('metafile import chains', () => {
  const metafile = metafileFrom('<stdin>', {
    '<stdin>': ['workflows/a.ts', 'workflows/b.ts', 'workflows/c.ts'],
    'workflows/a.ts': ['lib/index.ts'],
    'workflows/b.ts': ['lib/index.ts'],
    'workflows/c.ts': ['lib/other.ts'],
    'lib/index.ts': ['lib/format.ts', 'lib/hash.ts'],
  });

  it('finds the shortest chain and drops the virtual entry', () => {
    const index = buildImportChainIndex(metafile);
    expect(importChainTo(index, 'lib/hash.ts')).toEqual([
      'workflows/a.ts',
      'lib/index.ts',
      'lib/hash.ts',
    ]);
  });

  it('keeps a real entry point at the head of the chain', () => {
    const index = buildImportChainIndex(
      metafileFrom('workflow.ts', { 'workflow.ts': ['lib.ts'] })
    );
    expect(importChainTo(index, 'lib.ts')).toEqual(['workflow.ts', 'lib.ts']);
    expect(rootsReaching(index, 'lib.ts')).toEqual(['workflow.ts']);
  });

  it('lists every workflow file that reaches a module', () => {
    const index = buildImportChainIndex(metafile);
    expect(rootsReaching(index, 'lib/hash.ts')).toEqual([
      'workflows/a.ts',
      'workflows/b.ts',
    ]);
    expect(rootsReaching(index, 'workflows/c.ts')).toEqual(['workflows/c.ts']);
  });

  it('terminates on import cycles', () => {
    const index = buildImportChainIndex(
      metafileFrom('<stdin>', {
        '<stdin>': ['w.ts'],
        'w.ts': ['x.ts'],
        'x.ts': ['y.ts'],
        'y.ts': ['x.ts'],
      })
    );
    expect(importChainTo(index, 'y.ts')).toEqual(['w.ts', 'x.ts', 'y.ts']);
    expect(rootsReaching(index, 'y.ts')).toEqual(['w.ts']);
  });
});

describe('formatImportChain', () => {
  it('prints one module per line', () => {
    expect(formatImportChain(['a.ts', 'b.ts', '"fs"'])).toBe(
      '  a.ts\n  → b.ts\n  → "fs"'
    );
  });

  it('keeps the head and tail of a long chain', () => {
    const chain = Array.from({ length: 12 }, (_, i) => `m${i}.ts`);
    expect(formatImportChain(chain, { maxModules: 6, indent: '' })).toBe(
      [
        'm0.ts',
        '→ m1.ts',
        '→ … 7 more modules',
        '→ m9.ts',
        '→ m10.ts',
        '→ m11.ts',
      ].join('\n')
    );
  });

  it('leaves a chain at the limit untouched', () => {
    const chain = Array.from({ length: 8 }, (_, i) => `m${i}.ts`);
    expect(formatImportChain(chain).split('\n')).toHaveLength(8);
  });
});
