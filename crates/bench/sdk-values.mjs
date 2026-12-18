// Compiled into the guest too. Only registered classes are revived, using the
// receiving realm's registrations. A class ID never names a module to load.
export function sdkValues({ Signal, stepReducer, stepReviver, web } = {}) {
  const stream = Symbol.for('WORKFLOW_ABORT_STREAM_NAME');
  const token = Symbol.for('WORKFLOW_ABORT_HOOK_TOKEN');
  const webTypes = new Set([
    'js.Request',
    'js.Response',
    'js.Headers',
    'js.ReadableStream',
    'js.WritableStream',
  ]);
  const errorTypes = new Set([
    'Error',
    'TypeError',
    'EvalError',
    'RangeError',
    'ReferenceError',
    'SyntaxError',
    'URIError',
    'AggregateError',
    'FatalError',
    'RetryableError',
  ]);
  function tag(name, data) {
    return { $workflow: 'extension', type: `js.${name}`, version: 1, data };
  }

  function registeredClass(classId) {
    return globalThis[Symbol.for('workflow-class-registry')]?.get(classId);
  }

  // An application instance with no serializer cannot be sent as a plain
  // object. Keep native, tagged, and SDK-managed types on their own paths.
  function unregistered(value) {
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      ArrayBuffer.isView(value)
    )
      return false;
    const proto = Object.getPrototypeOf(value);
    if (
      !proto ||
      proto === Object.prototype ||
      Object.getPrototypeOf(proto) !== Object.prototype
    )
      return false;
    const cls = Object.getOwnPropertyDescriptor(proto, 'constructor')?.value;
    if (
      typeof cls !== 'function' ||
      Symbol.for('workflow-serialize') in cls ||
      Symbol.toStringTag in value
    )
      return false;
    return Object.prototype.toString.call(value) === '[object Object]';
  }

  const unavailable = () => tag('UnserializableStepInput', null);
  const isUnavailable = (value) =>
    value?.$workflow === 'extension' &&
    value.type === 'js.UnserializableStepInput' &&
    value.version === 1;

  function reduceFunction(value) {
    if (typeof value.workflowId === 'string')
      return tag('WorkflowFunction', { workflowId: value.workflowId });
    if (value.classId && registeredClass(value.classId) === value)
      return tag('Class', { classId: value.classId });
    const reference = stepReducer?.(value);
    if (reference) return tag('StepFunction', reference);
    return value;
  }

  function reduce(value) {
    if (value === undefined) return tag('Undefined', null);
    if (typeof value === 'function') return reduceFunction(value);
    if (!value || typeof value !== 'object') return value;
    if (Object.hasOwn(value, stream)) return reduceAbort(value);
    const proto = Object.getPrototypeOf(value);
    if (!proto || proto === Object.prototype || proto === Array.prototype)
      return value;
    return reduceObject(value, proto);
  }

  function reduceObject(value, proto) {
    if (proto === Date.prototype)
      return !Number.isFinite(Date.prototype.getTime.call(value))
        ? value
        : {
            $workflow: 'date',
            value: Date.prototype.toISOString.call(value),
          };
    if (proto === ArrayBuffer.prototype)
      return tag('ArrayBuffer', new Uint8Array(value));
    if (web) {
      const reference = web.reduce(value, tag);
      if (reference !== value) return reference;
    }
    if (proto === globalThis.DOMException?.prototype)
      return tag(
        'DOMException',
        project({
          message: value.message,
          name: value.name,
          stack: value.stack,
        })
      );
    return reduceInstance(value, proto);
  }

  function reduceInstance(value, proto) {
    const cls = Object.getOwnPropertyDescriptor(proto, 'constructor')?.value;
    const id = cls && Object.getOwnPropertyDescriptor(cls, 'classId')?.value;
    if (
      id &&
      registeredClass(id) === cls &&
      typeof cls[Symbol.for('workflow-serialize')] === 'function'
    )
      return tag('Instance', {
        classId: id,
        data: cls[Symbol.for('workflow-serialize')](value),
      });
    if (value instanceof Error) return reduceError(value);
    return value;
  }

  function reduceError(error) {
    const type = errorTypes.has(error.name) ? error.name : 'Error';
    return tag(type, {
      ...(type === 'Error' && { name: error.name }),
      message: error.message,
      stack: error.stack,
      ...('cause' in error && { cause: error.cause }),
      ...(type === 'AggregateError' && { errors: error.errors }),
      ...(type === 'RetryableError' && { retryAfter: +error.retryAfter }),
    });
  }

  function makeError(type, { message, name, errors, retryAfter }) {
    if (type === 'AggregateError') return new AggregateError(errors, message);
    if (type === 'Error') return Object.assign(new Error(message), { name });
    if (type !== 'FatalError' && type !== 'RetryableError')
      return new globalThis[type](message);
    const Ctor = globalThis[Symbol.for(`@workflow/errors//${type}`)];
    const options =
      type === 'RetryableError'
        ? { retryAfter: new Date(retryAfter) }
        : { fatal: true };
    return Ctor
      ? new Ctor(message, options)
      : Object.assign(new Error(message), { name: type, ...options });
  }

  function reviveError(type, data, revivers) {
    const fields = restore(data, revivers);
    if (revivers) return revivers()[type](fields);
    const { stack, cause } = fields;
    const error = makeError(type, fields);
    if (stack !== undefined) error.stack = stack;
    if ('cause' in fields) error.cause = cause;
    return error;
  }

  function reviveClass(type, data, revivers) {
    const cls = registeredClass(data.classId);
    if (!cls) throw Error(`Unregistered class ${data.classId}`);
    if (type === 'js.Class') return cls;
    return cls[Symbol.for('workflow-deserialize')](
      restore(data.data, revivers)
    );
  }

  function reviveStep(data, revivers) {
    const fn = revivers ? revivers().StepFunction : stepReviver;
    if (!fn) throw Error('No step registry in this realm');
    return fn(restore(data, revivers));
  }

  function reduceAbort(value) {
    if (!value[stream])
      throw Error('AbortController/AbortSignal stream name is not set');
    const signal = value.signal ?? value;
    return tag(value.signal ? 'AbortController' : 'AbortSignal', {
      streamName: value[stream],
      hookToken: value[token],
      aborted: signal.aborted,
      reason: project(signal.aborted ? signal.reason : undefined),
    });
  }

  function reviveAbort(type, data, revivers) {
    const fields = restore(data);
    if (revivers) return revivers()[type](fields);
    if (!Signal) throw Error('No signal class in this realm');
    const signal = new Signal(fields.streamName, fields.hookToken);
    if (fields.aborted) signal._setAborted(fields.reason);
    if (type === 'AbortSignal') return signal;
    return {
      [stream]: fields.streamName,
      [token]: fields.hookToken,
      signal,
      abort() {},
    };
  }

  function revive(value, revivers) {
    if (value?.$workflow === 'date') return new Date(value.value);
    if (value?.$workflow !== 'extension' || value.version !== 1) return value;
    const { data } = value;
    if (webTypes.has(value.type))
      return reviveWeb(value.type.slice(3), data, revivers);
    switch (value.type) {
      case 'js.ArrayBuffer':
        return new Uint8Array(data).buffer;
      case 'js.Undefined':
        return undefined;
      case 'js.AbortController':
      case 'js.AbortSignal':
        return reviveAbort(value.type.slice(3), data, revivers);
      case 'js.DOMException': {
        const error = new DOMException(data.message, data.name);
        if (data.stack) error.stack = data.stack;
        return error;
      }
      case 'js.WorkflowFunction':
        return Object.assign(
          () => {
            throw Error(
              'Workflow functions cannot be called directly. Use start() to invoke them.'
            );
          },
          { workflowId: data.workflowId }
        );
      case 'js.StepFunction':
        return reviveStep(data, revivers);
      case 'js.Class':
      case 'js.Instance':
        return reviveClass(value.type, data, revivers);
      default:
        return reviveNamed(value.type, data, revivers);
    }
  }

  function reviveWeb(type, data, revivers) {
    const fields = restore(data, revivers);
    return revivers ? revivers()[type](fields) : web.revive(type, fields);
  }

  function reviveNamed(type, data, revivers) {
    if (type.startsWith('js.') && errorTypes.has(type.slice(3)))
      return reviveError(type.slice(3), data, revivers);
    throw Error(`Unsupported SDK value ${type}`);
  }

  // Retain an own property with value undefined, distinct from a missing
  // key, a null, or an absent promise settlement. Only copy changed paths.
  function mapTree(value, convert, depth = 0) {
    if (depth > 64) throw RangeError('Payload nested too deeply');
    const converted = convert(value, depth);
    if (converted !== value || !value || typeof value !== 'object')
      return converted;
    if (ArrayBuffer.isView(value)) return value;
    let out = value;
    for (const key of Object.keys(value)) {
      const original = value[key];
      const child = mapTree(original, convert, depth + 1);
      if (child === original) continue;
      if (out === value) out = copy(value);
      out[key] = child;
    }
    return out;
  }

  function copy(value) {
    return Array.isArray(value) ? value.slice() : { ...value };
  }

  function projectChild(value, depth) {
    const reduced = reduce(value);
    if (
      reduced !== value &&
      (reduced.type === 'js.Instance' ||
        reduced.type === 'js.StepFunction' ||
        webTypes.has(reduced.type) ||
        value instanceof Error)
    )
      reduced.data = mapTree(reduced.data, projectChild, depth + 1);
    return reduced;
  }
  const project = (value) => mapTree(value, projectChild);
  const restore = (value, revivers) =>
    mapTree(value, (child) => revive(child, revivers));

  function invocation(args, receiver, closureVars) {
    const hasReceiver = receiver != null && receiver !== globalThis;
    // Give registered reducers (including abort signals) first refusal.
    // An instance left after projection has no portable representation.
    const projected = project(args);
    if (projected.some(unregistered)) return unavailable();
    if (!hasReceiver && closureVars === undefined) return projected;
    const thisVal = hasReceiver ? project(receiver) : undefined;
    if (unregistered(thisVal)) return unavailable();
    return tag('Method', {
      args: projected,
      ...(closureVars !== undefined && { closureVars: project(closureVars) }),
      ...(hasReceiver && { thisVal }),
    });
  }

  function hydrate(input, revivers) {
    if (Array.isArray(input)) return { args: restore(input, revivers) };
    if (input?.type !== 'js.Method' || input.version !== 1)
      throw Error('Unsupported step invocation');
    return restore(input.data, revivers);
  }

  return {
    tag,
    reduce,
    project,
    restore,
    invocation,
    hydrate,
    Signal,
    unregistered,
    unavailable,
    isUnavailable,
  };
}
