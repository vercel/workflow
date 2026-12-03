/**
 * Which objects of a whole state record a flattened devalue payload also
 * holds from outside that record.
 *
 * devalue writes each object once and refers to it by index, so a step output
 * like `{ state, first: state.log[0] }` revives with `first === state.log[0]`.
 * A reader that rebuilds a whole record on the previous version of its log
 * (see `shareState`) swaps the record's objects for equal earlier ones. An
 * object the payload also holds elsewhere must stay as read, and so must every
 * object that contains it, or `first` would keep an object the record let go.
 */

/** devalue's marker for a sparse array: `[SPARSE, length, index, value, ...]`. */
const SPARSE = -7;

type FlatObject = Record<string, unknown>;

export class PayloadAliases {
  /** Nodes devalue wrote; it may append more while reading. */
  private readonly length: number;
  private refs: Uint32Array | undefined;
  private records: Map<string, number> | undefined;

  constructor(
    private readonly flat: readonly unknown[],
    private readonly recordTag: string
  ) {
    this.length = flat.length;
  }

  /**
   * The objects of the whole record `logId`/`version`, revived as `value`,
   * that the payload holds from outside the record, and every object of the
   * record that contains one. Undefined when the payload holds no such record.
   */
  pinned(
    logId: string,
    version: string,
    value: unknown
  ): WeakSet<object> | undefined {
    const root = this.recordValues().get(recordKey(logId, version));
    if (root === undefined) return undefined;
    const refs = this.references();
    const internal = new Map<number, number>();
    const inside = new Set<number>([root]);
    const stack = [root];
    while (stack.length > 0) {
      const index = stack.pop() as number;
      for (const child of childIndices(this.flat[index])) {
        internal.set(child, (internal.get(child) ?? 0) + 1);
        if (!inside.has(child)) {
          inside.add(child);
          stack.push(child);
        }
      }
    }
    // The record's own entry refers to its value once.
    const heldOutside = (index: number) =>
      refs[index] - (internal.get(index) ?? 0) - (index === root ? 1 : 0) > 0;

    const pins = new WeakSet<object>();
    // Whether a node or anything below it is held outside. A node reached
    // again while it is being walked (a cycle) counts as held.
    const holds = new Map<number, boolean>();
    const heldBelow = (index: number): boolean => {
      const known = holds.get(index);
      if (known !== undefined) return known;
      holds.set(index, true);
      const below = childIndices(this.flat[index])
        .map(heldBelow)
        .includes(true);
      const result = below || heldOutside(index);
      holds.set(index, result);
      return result;
    };
    const visit = (index: number, object: unknown): boolean => {
      if (object === null || typeof object !== 'object') return false;
      if (!holds.has(index)) {
        holds.set(index, true);
        // Every child is visited, so each held object below is pinned too.
        const below = childrenHeld(index, object);
        holds.set(index, below || heldOutside(index));
      }
      const result = holds.get(index) === true;
      if (result) pins.add(object);
      return result;
    };
    const childrenHeld = (index: number, object: object): boolean => {
      const pairs = pairedChildren(this.flat[index], object);
      // A Map, Set or reviver-built value: kept whole when anything in it is held.
      if (pairs === undefined)
        return childIndices(this.flat[index]).map(heldBelow).includes(true);
      return pairs.map(([child, item]) => visit(child, item)).includes(true);
    };
    visit(root, value);
    return pins;
  }

  /** How many nodes refer to each node. */
  private references(): Uint32Array {
    if (this.refs !== undefined) return this.refs;
    const refs = new Uint32Array(this.length);
    for (let i = 0; i < this.length; i++)
      for (const child of childIndices(this.flat[i]))
        if (child < this.length) refs[child]++;
    this.refs = refs;
    return refs;
  }

  /** The node of each whole record's value, by log and version. */
  private recordValues(): Map<string, number> {
    if (this.records !== undefined) return this.records;
    const records = new Map<string, number>();
    for (let i = 0; i < this.length; i++) {
      const node = this.flat[i];
      if (
        !Array.isArray(node) ||
        node[0] !== this.recordTag ||
        typeof node[1] !== 'number'
      )
        continue;
      const record = this.flat[node[1]];
      if (!isPlainObjectNode(record)) continue;
      const at = (key: string) =>
        typeof record[key] === 'number'
          ? this.flat[record[key] as number]
          : undefined;
      const logId = at('logId');
      const version = at('version');
      if (
        at('kind') !== 'full' ||
        typeof logId !== 'string' ||
        typeof version !== 'string' ||
        typeof record.value !== 'number'
      )
        continue;
      records.set(recordKey(logId, version), record.value);
    }
    this.records = records;
    return records;
  }
}

function recordKey(logId: string, version: string): string {
  return JSON.stringify([logId, version]);
}

function isPlainArrayNode(node: unknown): node is unknown[] {
  return (
    Array.isArray(node) && typeof node[0] !== 'string' && node[0] !== SPARSE
  );
}

function isPlainObjectNode(node: unknown): node is FlatObject {
  return node !== null && typeof node === 'object' && !Array.isArray(node);
}

/**
 * A plain object's or array's child nodes, each with the revived object's
 * value at the same key. Undefined for a node revived as a whole.
 */
function pairedChildren(
  node: unknown,
  object: object
): [number, unknown][] | undefined {
  const at = object as Record<string | number, unknown>;
  if (Array.isArray(node) && node[0] === 'null') {
    const pairs: [number, unknown][] = [];
    for (let i = 1; i < node.length; i += 2)
      pairs.push([node[i + 1] as number, at[node[i] as string]]);
    return pairs;
  }
  if (isPlainArrayNode(node))
    return node.flatMap((child, i): [number, unknown][] =>
      typeof child === 'number' && child >= 0 ? [[child, at[i]]] : []
    );
  if (isPlainObjectNode(node))
    return Object.keys(node).map((key): [number, unknown] => [
      node[key] as number,
      at[key],
    ]);
  return undefined;
}

/** The nodes a flattened devalue node refers to. */
function childIndices(node: unknown): number[] {
  if (node === null || typeof node !== 'object') return [];
  if (!Array.isArray(node)) return indices(Object.values(node));
  const head = node[0];
  if (typeof head === 'string') {
    if (head === 'Map' || head === 'Set') return indices(node.slice(1));
    // `['null', key, value, key, value, ...]`
    if (head === 'null')
      return indices(node.filter((_, i) => i >= 2 && i % 2 === 0));
    // Typed arrays, boxed primitives and custom reducers refer to one node;
    // dates, regexps and bigints hold their value inline.
    return typeof node[1] === 'number' ? indices([node[1]]) : [];
  }
  // `[SPARSE, length, index, value, index, value, ...]`
  if (head === SPARSE)
    return indices(node.filter((_, i) => i >= 3 && i % 2 === 1));
  return indices(node);
}

function indices(values: readonly unknown[]): number[] {
  return values.filter(
    (value): value is number => typeof value === 'number' && value >= 0
  );
}
