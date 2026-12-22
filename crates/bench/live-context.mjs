// The serialization wrappers load before the workflow VM. Keep their
// delivery context independent of the VM and its SDK imports.
import { AsyncLocalStorage } from 'node:async_hooks';

export const active = new AsyncLocalStorage();
export function currentDriver() {
  return active.getStore()?.driver;
}
