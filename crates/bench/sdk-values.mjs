// Compiled into the guest too. Only SDK roles are revived, using the
// receiving realm's registrations. A class ID never names a module to load.
export function sdkValues(Signal) {
  const stream = Symbol.for('WORKFLOW_ABORT_STREAM_NAME');
  const token = Symbol.for('WORKFLOW_ABORT_HOOK_TOKEN');
  function tag(name, data) {
    return { $workflow: 'extension', type: `js.${name}`, version: 1, data };
  }

  function runClass(classId) {
    const classes = globalThis[Symbol.for('workflow-class-registry')];
    const Run = classes?.get(classId);
    if (
      Run &&
      Run.classId === classId &&
      (Run === classes.get('class//workflow//Run') ||
        /^class\/\/@workflow\/core\/runtime\/run@[^/]+\/\/Run$/.test(classId))
    )
      return Run;
  }

  function reduceFunction(value) {
    if (typeof value.workflowId === 'string')
      return tag('WorkflowFunction', { workflowId: value.workflowId });
    if (value.classId && runClass(value.classId) === value)
      return tag('Class', { classId: value.classId });
    return value;
  }

  function reduce(value) {
    if (value === undefined) return tag('Undefined', null);
    if (typeof value === 'function') return reduceFunction(value);
    if (!value || typeof value !== 'object') return value;
    if (Object.hasOwn(value, stream)) return reduceAbort(value);
    const proto = Object.getPrototypeOf(value);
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
    if (!proto || proto === Object.prototype || proto === Array.prototype)
      return value;
    const cls = Object.getOwnPropertyDescriptor(proto, 'constructor')?.value;
    const id = cls && Object.getOwnPropertyDescriptor(cls, 'classId')?.value;
    if (id && runClass(id) === cls)
      return tag('Instance', {
        classId: id,
        data: cls[Symbol.for('workflow-serialize')](value),
      });
    return value;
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
    if (value?.$workflow !== 'extension' || value.version !== 1) return value;
    const { data } = value;
    switch (value.type) {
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
      case 'js.Class':
      case 'js.Instance': {
        const Run = runClass(data.classId);
        if (!Run) throw Error(`Unregistered Run class ${data.classId}`);
        return value.type === 'js.Class'
          ? Run
          : Run[Symbol.for('workflow-deserialize')](data.data);
      }
      default:
        throw Error(`Unsupported SDK value ${value.type}`);
    }
  }

  // Retain an own property with value undefined, distinct from a missing
  // key, a null, or an absent promise settlement. Only copy changed paths.
  function mapTree(value, convert, depth = 0) {
    if (depth > 64) throw RangeError('Payload nested too deeply');
    const converted = convert(value);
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

  const project = (value) => mapTree(value, reduce);
  const restore = (value) => mapTree(value, revive);

  function invocation(args, receiver) {
    const reduced = project(args);
    return receiver == null || receiver === globalThis
      ? reduced
      : tag('Method', { args: reduced, thisVal: reduce(receiver) });
  }

  function hydrate(input, revivers) {
    const args = (list) => mapTree(list, (value) => revive(value, revivers));
    if (Array.isArray(input)) return { args: args(input) };
    if (input?.type !== 'js.Method' || input.version !== 1)
      throw Error('Unsupported step invocation');
    return {
      args: args(input.data.args),
      thisVal: revive(input.data.thisVal),
    };
  }

  return { reduce, project, restore, invocation, hydrate, Signal };
}
