import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { QuickJS } from 'quickjs-wasi';
import { expect, it, vi } from 'vitest';
import { StateContext } from '../serialization/state-refs.js';
import { serialize } from '../serialization/workflow.js';
import { createQuickJSSerde } from './quickjs-serde.js';

it('passes the payload into the guest once for many whole records and preserves aliases', async () => {
  const wasm = readFileSync(
    createRequire(import.meta.url).resolve('quickjs-wasi/quickjs.wasm')
  );
  const vm = await QuickJS.create({ wasm });
  const serde = createQuickJSSerde(vm);
  try {
    const states = Array.from({ length: 200 }, (_, i) =>
      Object.freeze({ child: Object.freeze({ i }) })
    );
    const bytes = serialize(
      { states, alias: states[199].child },
      { stateContext: new StateContext() }
    );
    const payload = new TextDecoder().decode(bytes.subarray(4));
    expect(payload.match(/"StateRefV1"/g)).toHaveLength(200);
    const strings = vi.spyOn(vm, 'newString');
    using result = serde.deserialize(bytes);
    expect(strings.mock.calls.filter(([s]) => s === payload)).toHaveLength(1);
    using check = vm.evalCode(
      '(x) => x.states.every(Object.isFrozen) && x.states[199].child === x.alias'
    );
    using ok = vm.callFunction(check, vm.undefined, result);
    expect(ok.toBoolean()).toBe(true);
  } finally {
    serde.dispose();
    vm.dispose();
  }
});
