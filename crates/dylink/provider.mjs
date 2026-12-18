// This loader deliberately has no dependency on a guest runtime.
import { readFileSync } from 'node:fs';

export const read = (name) =>
  readFileSync(
    new URL(`../../target/workflow-dylink/${name}`, import.meta.url)
  );
export const providerBytes = read('workflow.so');
export const provider = new WebAssembly.Module(providerBytes);
const reactor = new WebAssembly.Module(read('reactor.wasm'));

export function verifyImports(module, main, hook) {
  const names = new Set(WebAssembly.Module.exports(main).map((e) => e.name));
  for (const { module: ns, name } of WebAssembly.Module.imports(module)) {
    if (
      ns === 'env' &&
      (names.has(name) || name === '__table_base' || name === '__memory_base')
    )
      continue;
    if (ns === 'wasi_snapshot_preview1' && name === hook) continue;
    throw new Error(`Unexpected side module import ${ns}.${name}`);
  }
}
verifyImports(provider, reactor, 'workflow_publish_v1');

// Minimal loader for the independent C reactor. Only the MEM_INFO subsection
// of the exact dylink.0 profile produced by this build is supported.
function layout(module) {
  const [section] = WebAssembly.Module.customSections(module, 'dylink.0');
  const data = new Uint8Array(section);
  let offset = 0;
  function uleb() {
    let value = 0;
    for (let shift = 0; shift < 32 && offset < data.length; shift += 7) {
      const b = data[offset++];
      value += (b & 127) * 2 ** shift;
      if (b < 128) return value;
    }
    throw new Error('Invalid dylink.0 integer');
  }
  if (uleb() !== 1 || uleb() + offset !== data.length)
    throw new Error('Expected only MEM_INFO');
  const size = uleb(),
    alignment = uleb(),
    slots = uleb(),
    tableAlignment = uleb();
  if (alignment > 3 || tableAlignment || offset !== data.length)
    throw new Error('Unsupported DLL layout');
  return { size, slots };
}

export function bareSession() {
  const main = new WebAssembly.Instance(reactor).exports;
  main._initialize();
  const { size, slots } = layout(provider);
  const base = main.malloc(size);
  if (!base) throw new Error('DLL allocation failed');
  new Uint8Array(main.memory.buffer, base, size).fill(0);
  const dll = new WebAssembly.Instance(provider, {
    env: {
      ...main,
      __memory_base: base,
      __table_base: main.__indirect_function_table.grow(slots),
    },
    wasi_snapshot_preview1: { workflow_publish_v1: main.bind_workflow },
  }).exports;
  dll.__wasm_apply_data_relocs();
  dll.__wasm_call_ctors?.();
  if (dll.workflow_provider_init() !== 0)
    throw new Error('C reactor rejected provider');
  function call(operation, bytes) {
    const input = main.malloc(bytes.length);
    if (!input) throw new Error('Input allocation failed');
    new Uint8Array(main.memory.buffer, input, bytes.length).set(bytes);
    const len = operation(input, bytes.length);
    main.free(input);
    if (!len) throw new Error('Reactor rejected delivery');
    return Buffer.from(main.memory.buffer, main.output(), len);
  }
  return {
    advance: (bytes) => call(main.deliver, bytes),
    forward: (bytes) => call(main.forward_delivery, bytes),
    dispose: () => main.close_workflow(),
  };
}
