// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { parseBasename } from './server.js';

describe('parseBasename', () => {
  it.each([
    [undefined, ''],
    ['', ''],
    ['/', ''],
    ['/workflows', '/workflows'],
    ['/workflows/', '/workflows'],
    ['/ops/workflows', '/ops/workflows'],
  ])('%s -> %s', (input, expected) => {
    expect(parseBasename(input)).toBe(expected);
  });

  it.each([
    'workflows',
    '//evil.example.com',
    '/a/../b',
    '/a b',
    '/a?b',
  ])('refuses %s', (input) => {
    expect(() => parseBasename(input)).toThrow(/basename/);
  });
});
