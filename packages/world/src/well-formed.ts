/**
 * Whether `value` holds a lone surrogate: a UTF-16 code unit from
 * U+D800–U+DFFF that is not half of a pair, which `slice()` through an emoji
 * leaves behind. A World keeps a key as UTF-8, where a lone surrogate has no
 * encoding and becomes U+FFFD, so two such keys would be one key and a key
 * read back from the log would not be the key the workflow asked for.
 *
 * A loop rather than `String.prototype.isWellFormed`, which not every
 * runtime that runs workflow code has.
 */
export function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    if (unit < 0xd800 || unit > 0xdfff) continue;
    if (unit <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i++;
        continue;
      }
    }
    return true;
  }
  return false;
}
