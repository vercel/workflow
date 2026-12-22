// Use the same exact importer/specifier pairs at build time and in the
// unbundled simulator. Imports from other modules keep the stock SDK.
export const delivery = new URL(
  '../../packages/core/dist/runtime/spec9/delivery.js',
  import.meta.url
).href;
const stepHandler = new URL('./step-handler.js', delivery).href;
export const adapters = new Map();
function replace(parent, source, adapter) {
  adapters.set(`${parent}#${source}`, new URL(adapter, import.meta.url).href);
}
replace(delivery, '../../workflow.js', './live-workflow.mjs');
replace(delivery, '../../replay-payload-cache.js', './live-workflow.mjs');
const serialization = new URL('../../serialization.js', delivery).href;
for (const layer of ['compression', 'encryption']) {
  replace(serialization, `./serialization/${layer}.js`, './live-envelopes.mjs');
}
replace(delivery, '../vm-mode.js', './live-vm.mjs');
replace(delivery, './in-band-writer.js', './live-writer.mjs');
replace(delivery, './first-delivery.js', './live-dispatch.mjs');
replace(delivery, './step-wait-creation.js', './live-creation.mjs');
replace(
  new URL('./step-executor.js', delivery).href,
  '../../serialization.js',
  './live-serialization.mjs'
);
for (const source of [
  '../out-of-band-observation.js',
  './run-ahead.js',
  './speculative-placement.js',
]) {
  replace(delivery, source, './live-ahead.mjs');
}
for (const file of [
  'log-state',
  'step-message',
  'creator-rules',
  'wait-timer',
  'step-retention',
]) {
  replace(delivery, `./${file}.js`, './live-dispatch.mjs');
}
for (const file of ['step-delivery', 'step-retention']) {
  replace(stepHandler, `./${file}.js`, './live-dispatch.mjs');
}
