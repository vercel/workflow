// Compiled into the guest too. Only SDK roles are revived, using the
// receiving realm's registrations. A class ID never names a module to load.
export function sdkValues() {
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
    const proto = Object.getPrototypeOf(value);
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

  function revive(value) {
    if (value?.$workflow !== 'extension' || value.version !== 1) return value;
    const { data } = value;
    switch (value.type) {
      case 'js.Undefined':
        return undefined;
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

  function hydrate(input) {
    if (Array.isArray(input)) return { args: restore(input) };
    if (input?.type !== 'js.Method' || input.version !== 1)
      throw Error('Unsupported step invocation');
    return {
      args: restore(input.data.args),
      thisVal: revive(input.data.thisVal),
    };
  }

  return { reduce, project, restore, invocation, hydrate };
}
