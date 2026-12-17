import type { JSValueHandle, QuickJS } from 'quickjs-wasi';

export interface ContinuationVM extends QuickJS {
  supportsContinuations: boolean;
  loadContinuationCode(code: string, filename: string): void;
  runContinuationCode(): JSValueHandle;
  getGlobalLexicalObject(): JSValueHandle;
  setContinuationRealmReferences(values: JSValueHandle): void;
  getChangedContinuationRealmReferences(): JSValueHandle;
  restoreGlobalLexicalObject(value: JSValueHandle): void;
  writeContinuation(root: JSValueHandle): Uint8Array;
  readContinuation(bytes: Uint8Array): JSValueHandle;
}

const COMPACT_STATE_VERSION = 1;

// Retain pristine helpers in a host-owned closure. Descriptor reads never
// invoke a guest global accessor, including one installed by the workflow.
export const GLOBAL_CHECKPOINT = `(() => {
  const global = globalThis;
  const { ownKeys } = Reflect;
  const uncurry = Function.prototype.bind.bind(Function.prototype.call);
  const { getOwnPropertyDescriptor, defineProperty, is, getPrototypeOf,
    isExtensible, setPrototypeOf, preventExtensions } = Object;
  const { deleteProperty } = Reflect;
  const hasOwn = uncurry(Object.prototype.hasOwnProperty);
  const create = Object.create;
  const keys = ownKeys(global);
  const before = keys.map(key => getOwnPropertyDescriptor(global, key));
  const globalPrototype = getPrototypeOf(global);
  const globalExtensible = isExtensible(global);
  // Only syntax and method results lead to these prototypes.
  const hiddenPrototypes = [
    async function () {}, function* () {}, async function* () {},
    [].values(), new Map().values(), new Set().values(), ""[Symbol.iterator](),
    "".matchAll(/a/g), Iterator.from({ next() {} }), [].values().take(0),
  ].map(value => getPrototypeOf(value));
  const indexOf = uncurry(Array.prototype.indexOf);
  const seen = new WeakSet();
  const add = WeakSet.prototype.add.bind(seen);
  const has = WeakSet.prototype.has.bind(seen);
  const natives = [];
  let sealedGlobalKeys;
  let sealed = false;
  const text = String;
  const fnSource = uncurry(Function.prototype.toString);
  const join = uncurry(Array.prototype.join);
  // Everything that identifies the realm, in walk order. The host hashes it.
  let layout = [];
  function note(value) {
    layout[layout.length] = text(value);
  }

  function track(value) {
    if ((!value || (typeof value !== "object" && typeof value !== "function")) ||
        value === global || has(value)) return;
    add(value);
    const own = ownKeys(value);
    const descriptors = own.map(key => getOwnPropertyDescriptor(value, key));
    const prototype = getPrototypeOf(value);
    natives[natives.length] = [value, own, descriptors, prototype, isExtensible(value)];
    note(typeof value === "function" ? fnSource(value) : "object");
    note(own.length);
    track(prototype);
    for (let i = 0; i < own.length; i++) {
      const descriptor = descriptors[i];
      note(own[i]);
      track(descriptor.value);
      track(descriptor.get);
      track(descriptor.set);
    }
  }

  function own(descriptor, key) {
    return hasOwn(descriptor, key) ? descriptor[key] : undefined;
  }

  function equal(a, b) {
    return a && b && a.configurable === b.configurable &&
      a.enumerable === b.enumerable && own(a, "writable") === own(b, "writable") &&
      is(own(a, "value"), own(b, "value")) &&
      own(a, "get") === own(b, "get") && own(a, "set") === own(b, "set");
  }

  function sameKeys(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function copyDescriptor(descriptor) {
    const copy = create(null);
    copy.configurable = descriptor.configurable;
    copy.enumerable = descriptor.enumerable;
    if (hasOwn(descriptor, "value")) {
      copy.value = descriptor.value;
      copy.writable = descriptor.writable;
    } else {
      copy.get = descriptor.get;
      copy.set = descriptor.set;
    }
    return copy;
  }

  function captureObject(object, keys, before, prototype, extensible, bootKeys = keys) {
    const now = ownKeys(object);
    const nextPrototype = getPrototypeOf(object);
    const nextExtensible = isExtensible(object);
    const changes = create(null);
    let changed = !sameKeys(keys, now) || nextPrototype !== prototype ||
      nextExtensible !== extensible;
    // Until a key is deleted or reordered, both lists share a prefix.
    let aligned = true;
    for (let i = 0; i < now.length; i++) {
      const key = now[i];
      const d = getOwnPropertyDescriptor(object, key);
      if (aligned && i < keys.length && keys[i] !== key) aligned = false;
      const previous = aligned ? i : indexOf(keys, key);
      if (!equal(d, before[previous])) {
        changes[key] = copyDescriptor(d);
        changed = true;
      }
    }
    for (let i = 0; i < bootKeys.length; i++) {
      const key = bootKeys[i];
      if (!getOwnPropertyDescriptor(object, key)) {
        changes[key] = null;
        changed = true;
      }
    }
    return changed ? { changes, keys: now, prototype: nextPrototype,
      extensible: nextExtensible } : null;
  }

  function isOrderedKey(key, symbols) {
    if (typeof key === "symbol") return symbols;
    const index = key >>> 0;
    return !symbols && (index === 0xffffffff || text(index) !== key);
  }

  // Integer indices sort by value. Strings and symbols each retain insertion
  // order. Keep the longest prefix already in order and reinsert the suffix.
  function restoreKeyOrder(object, expected, symbols) {
    const actual = ownKeys(object);
    const suffix = create(null);
    let cursor = 0;
    let moving = false;
    for (let i = 0; i < expected.length; i++) {
      const key = expected[i];
      if (!isOrderedKey(key, symbols)) continue;
      if (!moving) {
        while (cursor < actual.length && actual[cursor] !== key) cursor++;
        if (cursor < actual.length) {
          cursor++;
          continue;
        }
        moving = true;
      }
      const descriptor = getOwnPropertyDescriptor(object, key);
      if (!descriptor || !descriptor.configurable || !isExtensible(object))
        throw new Error("Unsupported property order in compact checkpoint at " + text(key));
      suffix[key] = copyDescriptor(descriptor);
    }
    const moved = ownKeys(suffix);
    for (let i = 0; i < moved.length; i++) {
      if (!deleteProperty(object, moved[i]))
        throw new Error("Could not restore workflow property order");
    }
    for (let i = 0; i < moved.length; i++)
      defineProperty(object, moved[i], suffix[moved[i]]);
  }

  function applyObject(object, patch) {
    if (patch === null) return;
    const keys = ownKeys(patch.changes);
    const lock = create(null);
    for (let i = 0; i < keys.length; i++) {
      const key = keys[i];
      const descriptor = patch.changes[key];
      if (descriptor === null) {
        if (!deleteProperty(object, key))
          throw new Error("Could not restore deleted workflow property");
      } else {
        const previous = getOwnPropertyDescriptor(object, key);
        if (!descriptor.configurable && (!previous || previous.configurable)) {
          const provisional = copyDescriptor(descriptor);
          provisional.configurable = true;
          defineProperty(object, key, provisional);
          lock[key] = descriptor;
        } else {
          defineProperty(object, key, descriptor);
        }
      }
    }
    if (!sameKeys(ownKeys(object), patch.keys)) {
      restoreKeyOrder(object, patch.keys, false);
      restoreKeyOrder(object, patch.keys, true);
      if (!sameKeys(ownKeys(object), patch.keys))
        throw new Error("Unsupported property order in compact checkpoint");
    }
    const locked = ownKeys(lock);
    for (let i = 0; i < locked.length; i++)
      defineProperty(object, locked[i], lock[locked[i]]);
    if (getPrototypeOf(object) !== patch.prototype)
      setPrototypeOf(object, patch.prototype);
    if (!patch.extensible) preventExtensions(object);
  }

  return {
    seal() {
      if (sealed) throw new Error("Compact checkpoint baseline already sealed");
      for (let i = 0; i < before.length; i++) {
        note(keys[i]);
        track(before[i].value);
        track(before[i].get);
        track(before[i].set);
      }
      for (let i = 0; i < hiddenPrototypes.length; i++) track(hiddenPrototypes[i]);
      sealedGlobalKeys = ownKeys(global);
      sealed = true;
      note(natives.length);
      const realmLayout = join(layout, "\\uffff");
      layout = undefined;
      return { references: natives.map(entry => entry[0]), layout: realmLayout };
    },
    // The engine lists the natives that may have changed. Only those need
    // a descriptor comparison.
    capture(candidates) {
      if (!sealed) throw new Error("Compact checkpoint baseline has not been sealed");
      const realm = create(null);
      for (let i = 0; i < candidates.length; i++) {
        const index = candidates[i];
        const entry = natives[index];
        const patch = captureObject(entry[0], entry[1], entry[2], entry[3], entry[4]);
        if (patch !== null) realm[index] = patch;
      }
      const patch = captureObject(global, keys, before, globalPrototype,
        globalExtensible, sealedGlobalKeys);
      // Every restore installs the current environment over this binding.
      // Keep the old one, secrets included, out of storage. A reference the
      // workflow holds to it is still captured where it is held.
      const env = patch && patch.changes.process;
      if (env && hasOwn(env, "value")) env.value = undefined;
      return { global: patch, realm };
    },
    restore(captured) {
      const indices = ownKeys(captured.realm);
      for (let i = 0; i < indices.length; i++) {
        const index = indices[i];
        applyObject(natives[index][0], captured.realm[index]);
      }
      applyObject(global, captured.global);
    },
  };
})()`;

/** Two independent 32-bit hashes of the realm's description. */
function hashRealmLayout(description: string): string {
  let a = 2166136261;
  let b = 5381;
  for (let i = 0; i < description.length; i++) {
    const unit = description.charCodeAt(i);
    a = Math.imul(a ^ unit, 16777619);
    b = Math.imul(b, 33) ^ unit;
  }
  return `${a}:${b}:${description.length}`;
}

// These bootstrap classes are recreated by the guest graph. The host serde
// must use the original captures, even if the workflow replaced a global.
const guestSerdeKeys = [
  'DOMException',
  'domExceptionPrototype',
  'Request',
  'Response',
  'ReadableStream',
  'WritableStream',
  'requestPrototype',
  'responsePrototype',
  'readableStreamPrototype',
  'writableStreamPrototype',
] as const;

export interface CompactRealmHandles {
  helperPtr: number;
  layout: string;
}

export function prepareCompactCheckpoint(
  vm: QuickJS,
  baseline?: CompactRealmHandles
) {
  const engine = vm as ContinuationVM;
  if (!engine.supportsContinuations) {
    throw new Error('The configured QuickJS reactor has no compact codec');
  }
  const helper = baseline
    ? vm.importHandle(baseline.helperPtr)
    : vm.evalCode(GLOBAL_CHECKPOINT, 'compact-checkpoint.js');
  let realmLayout = baseline?.layout;
  return {
    seal(): void {
      using seal = helper.getProp('seal');
      using state = vm.callFunction(seal, helper);
      using references = state.getProp('references');
      using layout = state.getProp('layout');
      realmLayout = hashRealmLayout(layout.toString());
      engine.setContinuationRealmReferences(references);
    },
    exportBaseline(): CompactRealmHandles {
      if (realmLayout === undefined) {
        throw new Error('Compact checkpoint baseline has not been sealed');
      }
      return { helperPtr: vm.exportHandle(helper), layout: realmLayout };
    },
    write(serdeRoot: JSValueHandle): Uint8Array {
      using capture = helper.getProp('capture');
      using root = vm.newObject();
      using version = vm.newNumber(COMPACT_STATE_VERSION);
      root.defineProp('version', version, { configurable: true });
      using candidates = engine.getChangedContinuationRealmReferences();
      using descriptors = vm.callFunction(capture, helper, candidates);
      using lexical = engine.getGlobalLexicalObject();
      root.defineProp('descriptors', descriptors, { configurable: true });
      root.defineProp('lexical', lexical, { configurable: true });
      using source = serdeRoot.getProp('intrinsics');
      using guestSerde = vm.newObject();
      for (const key of guestSerdeKeys) {
        using value = source.getProp(key);
        guestSerde.defineProp(key, value, { configurable: true });
      }
      root.defineProp('guestSerde', guestSerde, { configurable: true });
      using layout = vm.newString(realmLayout!);
      root.defineProp('realmLayout', layout, { configurable: true });
      return engine.writeContinuation(root);
    },
    restore(bytes: Uint8Array, serdeRoot: JSValueHandle): void {
      using root = engine.readContinuation(bytes);
      using version = root.getProp('version');
      if (!version.isNumber || version.toNumber() !== COMPACT_STATE_VERSION)
        throw new Error('Unsupported compact workflow state version');
      using layout = root.getProp('realmLayout');
      if (!realmLayout || layout.toString() !== realmLayout)
        throw new Error('Compact QuickJS checkpoint realm layout mismatch');
      using restore = helper.getProp('restore');
      using descriptors = root.getProp('descriptors');
      using lexical = root.getProp('lexical');
      engine.restoreGlobalLexicalObject(lexical);
      vm.callFunction(restore, helper, descriptors).dispose();
      using target = serdeRoot.getProp('intrinsics');
      using guestSerde = root.getProp('guestSerde');
      for (const key of guestSerdeKeys) {
        using value = guestSerde.getProp(key);
        target.setProp(key, value);
      }
    },
  };
}
