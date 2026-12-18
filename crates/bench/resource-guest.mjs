// The guest owns promises and JS slot objects. Only an acquisition's guest
// ID goes back on release: Rust supplies the recorded correlation and fence.
export function installResources({ request, nextOperation, resolve }) {
  const leases = new Map();
  const error = (name, ...args) => {
    const Ctor = globalThis[Symbol.for(`@workflow/errors//${name}`)];
    if (Ctor) return new Ctor(...args);
    return Object.assign(Error(`${name}: ${args[0]}`), { name, key: args[0] });
  };
  function protect() {
    for (const lease of leases.values()) {
      if (Date.now() >= lease.expires)
        throw error(
          'LockLostError',
          lease.key,
          lease.token,
          new Date(lease.expires)
        );
    }
  }

  function options(type, input) {
    const response = JSON.parse(
      resolve(JSON.stringify([type, input, Date.now()]))
    );
    if (response.error) {
      const Ctor = response.name === 'TypeError' ? TypeError : RangeError;
      throw new Ctor(response.error);
    }
    protect();
    return response;
  }

  globalThis[Symbol.for('WORKFLOW_RATE_LIMIT')] = async (input) => {
    const call = options('rate', input);
    call.expiresAt = BigInt(call.expiresAt);
    const decision = await request({ Resource: { Rate: call } });
    if (decision.rateFailed) {
      const at = decision.rateFailed.acquireAt;
      throw error(
        'RateLimitMaxWaitError',
        call.key,
        at == null ? undefined : new Date(at)
      );
    }
    if (decision !== 'rateAcquired') throw Error('Expected rate outcome');
  };

  function failed(call, failure) {
    switch (failure.reason) {
      case 'waitlist_full':
        return error('LockWaitlistFullError', call.key);
      case 'concurrency_too_high':
        return error(
          'LockConcurrencyTooHighError',
          call.key,
          call.concurrency,
          failure.maxConcurrency ?? undefined
        );
      default:
        return error('LockFailedError', call.key, failure.reason);
    }
  }

  globalThis[Symbol.for('WORKFLOW_LOCK')] = async (key, input) => {
    const call = options('lock', { key, options: input });
    const acquisition = nextOperation();
    const result = await request({ Resource: { Lock: call } });
    if (result.lockFailed) throw failed(call, result.lockFailed);
    const { fencingToken, leaseExpiresAt } = result.lockAcquired;
    leases.set(acquisition, {
      key,
      token: fencingToken,
      expires: leaseExpiresAt,
    });
    let releasing;
    const release = () => {
      leases.delete(acquisition);
      releasing ??= request({ Resource: { Release: { acquisition } } }).then(
        (r) => r.lockReleased
      );
      return releasing;
    };
    const slot = {
      key,
      concurrency: call.concurrency,
      fencingToken,
      leaseExpiresAt: new Date(leaseExpiresAt),
      release,
    };
    const dispose = async () => {
      await release();
    };
    for (const symbol of new Set([
      Symbol.asyncDispose,
      Symbol.for('Symbol.asyncDispose'),
    ]))
      if (symbol) Object.defineProperty(slot, symbol, { value: dispose });
    return slot;
  };
  return protect;
}
