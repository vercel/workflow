// Optional wall-time probes. World writes can overlap the other spans;
// the measurements are not additive. Never log messages or guest values.
export function guestProbe(create, trace) {
  return async (...params) => {
    const start = performance.now();
    const vm = await create(...params);
    trace.guestSetupMs += performance.now() - start;
    trace.guests++;
    if (vm.boot === 'restored') trace.bootstrapRestores++;
    for (const entry of ['runValue', 'runBinary']) {
      const run = vm[entry];
      if (!run) continue;
      vm[entry] = (input) => {
        const at = performance.now();
        const reply = run(input);
        trace.guestRunMs += performance.now() - at;
        trace.activations++;
        return reply;
      };
    }
    const dispose = vm.dispose;
    vm.dispose = () => {
      const at = performance.now();
      dispose();
      trace.guestDisposeMs += performance.now() - at;
      trace.disposals++;
    };
    return vm;
  };
}

// Install once on the host's private codec. Resolve the active delivery
// on each call so concurrent requests don't share counters.
const profiled = new WeakSet();
export function profileTransfer(transfer, currentDriver) {
  if (profiled.has(transfer)) return;
  profiled.add(transfer);
  for (const op of ['encode', 'decode']) {
    const original = transfer[op];
    transfer[op] = function (...args) {
      const profile = currentDriver()?.stats.profile;
      if (!profile) return original.apply(this, args);
      const start = performance.now();
      const result = original.apply(this, args);
      profile.codecMs += performance.now() - start;
      return result;
    };
  }
}

export function profileDriver(driver, stats) {
  const profile = {
    sessions: 0,
    setupMs: 0,
    calls: 0,
    bytes: 0,
    replayBytes: 0,
    registrationBytes: 0,
    codecBytes: 0,
    encodeMs: 0,
    compressMs: 0,
    decompressMs: 0,
    encryptMs: 0,
    decryptMs: 0,
    compressCount: 0,
    decompressCount: 0,
    encryptCount: 0,
    decryptCount: 0,
    prewarmCount: 0,
    rawBytes: 0,
    compressedBytes: 0,
    storedBytes: 0,
    advanceMs: 0,
    codecMs: 0,
    guests: 0,
    bootstrapRestores: 0,
    activations: 0,
    disposals: 0,
    guestSetupMs: 0,
    guestRunMs: 0,
    guestDisposeMs: 0,
    programMs: 0,
    writeMs: 0,
    compactBatches: 0,
    startWriteMs: 0,
    terminalWriteMs: 0,
    stepWriteMs: 0,
    maxWriteMs: 0,
    receiptMs: 0,
    collectionMs: 0,
    collections: 0,
    sizes: [],
  };
  stats.profile = profile;
  return {
    ...driver,
    wrapGuest: (create) => guestProbe(create, profile),
    programFor(...args) {
      const at = performance.now();
      const program = driver.programFor(...args);
      profile.programMs += performance.now() - at;
      return program;
    },
    create() {
      const at = performance.now();
      const session = driver.create();
      profile.setupMs += performance.now() - at;
      profile.sessions++;
      return {
        close: () => session.close?.(),
        advance(bytes) {
          const start = performance.now();
          const frame = session.advance(bytes);
          profile.advanceMs += performance.now() - start;
          profile.calls++;
          const size = bytes.length + frame.length;
          profile.bytes += size;
          // Include replies. A fused LB write returns both a reference
          // and the durable frame and is charged only to registration.
          switch (bytes.toString('ascii', 0, 2)) {
            case 'LS':
            case 'LG':
            case 'LA':
            case 'LR':
              profile.replayBytes += size;
              break;
            case 'LB':
            case 'LI':
              profile.registrationBytes += size;
              break;
            case 'LX':
            case 'PE':
            case 'PH':
              profile.codecBytes += size;
              break;
          }
          return frame;
        },
      };
    },
  };
}
