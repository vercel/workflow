import type { ParseOptions } from 'devalue';

/** The largest array index, and so the largest key V8 stores as an element. */
const MAX_INDEX_KEY = 2 ** 32 - 2;

function isIndexKey(key: string): boolean {
  const first = key.charCodeAt(0);
  // Most keys are names, which this settles without a number conversion.
  if (first < 48 || first > 57) return false;
  const index = Number(key);
  return index <= MAX_INDEX_KEY && String(index) === key;
}

/**
 * Call before assigning `key` to a plain object that is being built from
 * decoded data, so that the object's memory stays proportional to its number
 * of keys.
 *
 * V8 stores integer-like keys apart from named ones, by default in an array
 * as long as the largest key: `{"999":0,"2539":0}` reserves about 30 KB, so a
 * payload of many such objects takes over a thousand times its own size.
 * Assigning the largest index first makes V8 keep this object's integer keys
 * in a hash table instead, for as long as the object lives. devalue protects
 * sparse arrays the same way, but not plain objects.
 *
 * Objects without integer-like keys are left alone: the hash table costs
 * memory and time that they would get nothing for.
 */
export function prepareIndexKey(target: object, key: string): void {
  // An object that really has the largest index is already in that mode, and
  // the delete below would drop its value.
  if (!isIndexKey(key) || Object.hasOwn(target, MAX_INDEX_KEY)) return;
  const elements = target as Record<number, unknown>;
  elements[MAX_INDEX_KEY] = undefined;
  delete elements[MAX_INDEX_KEY];
}

/**
 * devalue parse options for every host-side read of a persisted or streamed
 * payload. Payloads hold values that came from outside the app (a webhook
 * body, the arguments of `start()`), and are read before the app's own code
 * can validate them.
 */
export const payloadParseOptions = {
  operations: {
    set(target, key, value) {
      // Arrays are written with number keys and are sized by devalue.
      if (typeof key === 'string') prepareIndexKey(target, key);
      (target as Record<string | number, unknown>)[key] = value;
    },
  },
} satisfies ParseOptions;
