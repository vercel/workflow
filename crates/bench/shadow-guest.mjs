// Serialized into a trusted guest realm. Subscription state lives with the
// promises. The Rust reader owns the durable order and buffered payloads.
export function installShadow({
  step,
  sleep,
  issue,
  request,
  snapshot,
  sdk,
  generateToken,
  nextDraw,
  protect,
}) {
  const hooks = new Map();
  const metadata = new Map();
  const options = new Map();
  const aborts = new Map();
  const disposed = new Set();
  let startBound = false;
  if (!Symbol.dispose)
    Object.defineProperty(Symbol, 'dispose', {
      value: Symbol('Symbol.dispose'),
    });

  function bindStart(input) {
    const bindsStart =
      !startBound &&
      input.token != null &&
      globalThis[Symbol.for('WORKFLOW_CONTEXT')]?.startToken === input.token;
    if (bindsStart) {
      const rejected = [
        ...['metadata', 'minRetention', 'experimental_minRetention'].filter(
          (k) => input[k] !== undefined
        ),
        ...['isWebhook', 'experimental_force'].filter((k) => input[k] === true),
      ];
      if (rejected.length)
        throw Error(
          `\`createHook()\` was called with this run's start token and ${rejected.map((name) => `\`${name}\``).join(', ')}, but the start Hook was already created by \`start()\`, so they cannot apply. Set \`metadata\` and \`minRetention\` on \`start(workflow, args, { hook })\` instead; \`isWebhook\` and \`experimental_force\` are not available for a start Hook.`
        );
      startBound = true;
    }
    return bindsStart;
  }

  function hookToken(input) {
    if (input.experimental_force && input.token == null)
      throw Error('Force-claiming requires an explicit hook token');
    const token = input.token ?? generateToken();
    if (!token) throw Error('Expected a non-empty hook token');
    return token;
  }

  function createHook(input = {}) {
    if (!input.isSystem) protect();
    const {
      metadata: data,
      experimental_force: force,
      isSystem,
      isWebhook,
    } = input;
    const token = hookToken(input);
    const bindsStart = bindStart(input);
    const retention = input.minRetention ?? input.experimental_minRetention;
    const minRetentionMs =
      retention === undefined ? undefined : delay(retention);
    const id = issue({ Hook: { token } });
    if (data !== undefined) metadata.set(id, snapshot(sdk.project(data)));
    if (force || isSystem || isWebhook || minRetentionMs !== undefined)
      options.set(id, {
        force: !!force,
        isSystem: !!isSystem,
        isWebhook: !!isWebhook,
        minRetentionMs,
      });
    const state = { token, registered: bindsStart };
    hooks.set(id, state);
    const dispose = () => {
      hooks.delete(id);
      disposed.add(id);
    };
    return {
      token,
      getConflict() {
        if (state.conflict)
          return state.owner
            ? Promise.resolve(state.owner)
            : Promise.reject(state.error);
        if (state.registered) return Promise.resolve(null);
        state.registration ??= Promise.withResolvers();
        return state.registration.promise;
      },
      // biome-ignore lint/suspicious/noThenProperty: the SDK hook is an awaitable stream
      then(accept, reject) {
        try {
          if (!isSystem) protect();
        } catch (error) {
          return Promise.reject(error).then(accept, reject);
        }
        if (state.error)
          return Promise.reject(state.error).then(accept, reject);
        // Concurrent awaits share one pending receipt on both engines.
        state.payload ??= Promise.withResolvers();
        return state.payload.promise.then(accept, reject);
      },
      [Symbol.for('WORKFLOW_HOOK_RELEASE_AWAITER')]() {
        state.payload = undefined;
      },
      async *[Symbol.asyncIterator]() {
        while (hooks.has(id)) yield await this;
      },
      dispose,
      [Symbol.dispose]: dispose,
    };
  }

  const type = (name) => globalThis[Symbol.for(`@workflow/errors//${name}`)];

  function takeover(token, { runId, hookId }) {
    const Taken = type('HookForceClaimedError');
    if (Taken) return new Taken(token, runId, hookId ?? undefined);
    return Object.assign(
      Error(
        `Hook token "${token}" was force-claimed by another workflow (run "${runId}")`
      ),
      {
        name: 'HookForceClaimedError',
        token,
        claimedByRunId: runId,
        claimedByHookId: hookId ?? undefined,
      }
    );
  }

  function conflict(state, { conflictingRunId, unsupportedForce }) {
    const { token } = state;
    const owner = conflictingRunId ?? undefined;
    if (unsupportedForce) {
      const Fatal = type('FatalError') ?? Error;
      return new Fatal(
        `createHook({ experimental_force: true }) for token "${token}" was answered with a hook_conflict: the configured World does not support force-claiming hook tokens${owner ? ` (run "${owner}" holds it)` : ''}.`
      );
    }
    const Run = globalThis[Symbol.for('workflow-class-registry')]?.get(
      'class//workflow//Run'
    );
    if (Run && owner)
      state.owner = Run[Symbol.for('workflow-deserialize')]({ runId: owner });
    const Conflict = type('HookConflictError');
    if (Conflict) return new Conflict(token, owner);
    return Object.assign(
      Error(
        `Hook token "${token}" is already in use by another workflow${owner ? ` (run "${owner}")` : ''}`
      ),
      { name: 'HookConflictError', token, conflictingRunId: owner }
    );
  }

  function endHook(state, end) {
    if (end.taken) {
      state.error = takeover(state.token, end.taken);
      state.registered = true;
    } else {
      state.conflict = true;
      state.error = conflict(state, end.conflict);
    }
    state.payload?.reject(state.error);
    if (state.conflict && !state.owner) state.registration?.reject(state.error);
    else state.registration?.resolve(state.owner ?? null);
    state.payload = state.registration = undefined;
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

  let controllerCount = 0;
  globalThis.AbortController = class WorkflowAbortController {
    #id;
    constructor() {
      const draw = generateToken(nextDraw() + controllerCount++);
      const token = `abrt_${draw}`;
      const stream = `strm_${draw}_system_abort`;
      this[Symbol.for('WORKFLOW_ABORT_HOOK_TOKEN')] = token;
      this[Symbol.for('WORKFLOW_ABORT_STREAM_NAME')] = stream;
      this.signal = new sdk.Signal(stream, token);
      this.#id = issue({ Hook: { token } });
      hooks.set(this.#id, { signal: this.signal });
      options.set(this.#id, { isSystem: true, abortSignal: true });
    }

    abort(reason) {
      if (this.signal.aborted) return;
      this.signal._setAborted(reason);
      aborts.set(this.#id, snapshot(sdk.project(reason)));
    }
  };

  globalThis[Symbol.for('WORKFLOW_USE_STEP')] = (name, capture) => {
    function invokeStep(...args) {
      try {
        protect();
      } catch (error) {
        return Promise.reject(error);
      }
      return step(name, sdk.invocation(args, this, capture?.()));
    }
    const properties = {
      name: { value: name.split('//').at(-1) },
      stepId: { value: name },
      ...(capture && { __closureVarsFn: { value: capture } }),
    };
    Object.defineProperties(invokeStep, properties);
    // Native bind preserves the direct call semantics. The extra metadata
    // lets the SDK reducer also transport this proxy into another step.
    Object.defineProperty(invokeStep, 'bind', {
      value(receiver, ...args) {
        const bound = Function.prototype.bind.call(
          invokeStep,
          receiver,
          ...args
        );
        return Object.defineProperties(bound, {
          ...properties,
          __boundThis: { value: receiver },
          ...(args.length && { __boundArgs: { value: args } }),
        });
      },
    });
    return invokeStep;
  };
  globalThis[Symbol.for('WORKFLOW_SLEEP')] = (value) => {
    try {
      protect();
    } catch (error) {
      return Promise.reject(error);
    }
    return sleep(delay(value));
  };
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
        if (state.payload || state.signal) payloads.push(id);
      }
      const interest = { registrations, payloads, disposed: [...disposed] };
      if (metadata.size) interest.metadata = [...metadata];
      if (aborts.size) interest.aborts = [...aborts];
      if (options.size) {
        interest.options = [...options];
        options.clear();
      }
      return interest;
    },
    settle(id, value, end) {
      const state = hooks.get(id);
      if (!state) return false;
      // A null payload has an explicit wire tag. Only a registration has
      // no payload. Drop the waiter before resuming the next iteration.
      metadata.delete(id);
      if (state.signal) {
        if (end) throw Error('Unexpected abort hook termination');
        aborts.delete(id);
        hooks.delete(id);
        state.signal._setAborted(sdk.restore(value?.reason));
      } else if (end) {
        endHook(state, end);
      } else if (value === undefined) {
        state.registered = true;
        state.registration.resolve(null);
        state.registration = undefined;
      } else {
        state.payload.resolve(sdk.restore(value));
        state.payload = undefined;
      }
      return true;
    },
  };
}
