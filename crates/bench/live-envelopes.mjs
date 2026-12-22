// Profile the very same SDK wrappers for speculative preparation, replay
// and the live codec. Never retain payloads, keys or envelope contents.
import * as compression from '../../packages/core/dist/serialization/compression.js';
import * as encryption from '../../packages/core/dist/serialization/encryption.js';
import { currentDriver } from './live-context.mjs';

export * from '../../packages/core/dist/serialization/compression.js';
export * from '../../packages/core/dist/serialization/encryption.js';

function measure(op, fn) {
  return function (data, ...args) {
    const profile = currentDriver()?.stats.profile;
    if (!profile || !(data instanceof Uint8Array)) return fn(data, ...args);
    const start = performance.now();
    return fn(data, ...args).then((result) => {
      profile[`${op}Ms`] += performance.now() - start;
      if (result !== data) profile[`${op}Count`]++;
      if (op === 'compress') {
        profile.rawBytes += data.length;
        profile.compressedBytes += result.length;
      }
      if (op === 'encrypt') profile.storedBytes += result.length;
      return result;
    });
  };
}

export const compress = measure('compress', compression.compress);
export const decompress = measure('decompress', compression.decompress);
export const encrypt = measure('encrypt', encryption.encrypt);
export const decrypt = measure('decrypt', encryption.decrypt);
