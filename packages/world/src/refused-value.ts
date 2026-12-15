/**
 * A refused option value as a validation message shows it: a number as
 * itself (`NaN`, `Infinity` and `1.5` included), anything else by its type
 * alone (`a string`, `an object`, `null`). A value that is not a number may
 * come from a workflow's encrypted input, and a message can reach plaintext
 * logs, so it never carries the value itself.
 */
export function describeRefusedValue(value: unknown): string {
  if (typeof value === 'number') return String(value);
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  const type = typeof value;
  return /^[aeiou]/.test(type) ? `an ${type}` : `a ${type}`;
}
