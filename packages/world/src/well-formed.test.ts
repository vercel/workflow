import { describe, expect, it } from 'vitest';
import { hasLoneSurrogate } from './well-formed.js';

describe('hasLoneSurrogate', () => {
  it('finds an unpaired high or low surrogate anywhere', () => {
    for (const value of [
      '\ud800',
      '\udc00',
      'a\ud800',
      '\ud800a',
      'a\udfffb',
    ]) {
      expect(hasLoneSurrogate(value)).toBe(true);
    }
    // A low surrogate before its high one is not a pair.
    expect(hasLoneSurrogate('\ude00\ud83d')).toBe(true);
  });

  it('accepts pairs and text without surrogates', () => {
    for (const value of ['', 'abc', 'é', '😀', 'a😀b😀', '😀']) {
      expect(hasLoneSurrogate(value)).toBe(false);
    }
  });
});
