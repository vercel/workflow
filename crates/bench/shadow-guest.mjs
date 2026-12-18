// Serialized into a trusted guest realm. Subscription state lives with the
// promises. The Rust reader owns the durable order and buffered payloads.
export function installShadow({ step, sleep, issue, request, snapshot }) {
  const hooks = new Map();
  const metadata = new Map();
  const disposed = new Set();
  if (!Symbol.dispose)
    Object.defineProperty(Symbol, 'dispose', {
      value: Symbol('Symbol.dispose'),
    });

  function createHook({ token, metadata: data }) {
    const id = issue({ Hook: { token } });
    if (data !== undefined) metadata.set(id, snapshot(data));
    const state = {};
    hooks.set(id, state);
    const dispose = () => {
      hooks.delete(id);
      disposed.add(id);
    };
    return {
      token,
      getConflict() {
        if (state.registered) return Promise.resolve(null);
        state.registration ??= Promise.withResolvers();
        return state.registration.promise;
      },
      // biome-ignore lint/suspicious/noThenProperty: the SDK hook is an awaitable stream
      then(accept, reject) {
        // Concurrent awaits share one pending receipt on both engines.
        state.payload ??= Promise.withResolvers();
        return state.payload.promise.then(accept, reject);
      },
      async *[Symbol.asyncIterator]() {
        while (hooks.has(id)) yield await this;
      },
      dispose,
      [Symbol.dispose]: dispose,
    };
  }

  function delay(value) {
    if (typeof value === 'number') return value;
    const parts = /^(\d+)(ms|s|m|h|d)$/.exec(value);
    if (!parts) throw Error('Unsupported shadow duration');
    return (
      Number(parts[1]) *
      { ms: 1, s: 1000, m: 60000, h: 3600000, d: 86400000 }[parts[2]]
    );
  }

  globalThis[Symbol.for('WORKFLOW_USE_STEP')] =
    (name) =>
    (...args) =>
      step(name, args);
  globalThis[Symbol.for('WORKFLOW_SLEEP')] = (value) => sleep(delay(value));
  globalThis[Symbol.for('WORKFLOW_CREATE_HOOK')] = createHook;
  globalThis[Symbol.for('WORKFLOW_SET_ATTRIBUTES')] = (changes, options) =>
    request({
      SetAttributes: {
        changes: snapshot(changes),
        allow_reserved: options?.allowReservedAttributes === true,
      },
    });

  return {
    interest() {
      const registrations = [];
      const payloads = [];
      for (const [id, state] of hooks) {
        if (state.registration) registrations.push(id);
        if (state.payload) payloads.push(id);
      }
      const interest = { registrations, payloads, disposed: [...disposed] };
      if (metadata.size) interest.metadata = [...metadata];
      return interest;
    },
    settle(id, value) {
      const state = hooks.get(id);
      if (!state) return false;
      // A null payload has an explicit wire tag. Only a registration has
      // no payload. Drop the waiter before resuming the next iteration.
      metadata.delete(id);
      if (value === undefined) {
        state.registered = true;
        state.registration.resolve(null);
        state.registration = undefined;
      } else {
        state.payload.resolve(value);
        state.payload = undefined;
      }
      return true;
    },
  };
}
