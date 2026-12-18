// Compiled into both guests. These are references, never active streams.
// Reading a body is a regular durable step with the HTTP value as receiver.
export function installWeb(streamId) {
  const streamName = Symbol.for('WORKFLOW_STREAM_NAME');
  const responseWritable = Symbol.for('WEBHOOK_RESPONSE_WRITABLE');
  const handles = new WeakMap();
  const unsupported = () => {
    throw new TypeError('Stream I/O must run in a step');
  };
  class ReadableStream {
    constructor() {
      unsupported();
    }
    get locked() {
      return false;
    }
    getReader() {
      unsupported();
    }
    [Symbol.asyncIterator]() {
      unsupported();
    }
  }
  class WritableStream {
    constructor() {
      unsupported();
    }
    get locked() {
      return false;
    }
    getWriter() {
      unsupported();
    }
    close() {
      unsupported();
    }
  }
  function handle(Class, fields) {
    const stream = Object.create(Class.prototype);
    handles.set(stream, fields);
    return stream;
  }
  function bodyOf(body) {
    if (body == null) return null;
    return body instanceof ReadableStream
      ? body
      : handle(ReadableStream, { bodyInit: body });
  }
  class Body {
    get bodyUsed() {
      return false;
    }
    async bytes() {
      return new Uint8Array(await this.arrayBuffer());
    }
  }
  for (const [method, suffix] of [
    ['text', 'text'],
    ['json', 'json'],
    ['arrayBuffer', 'array_buffer'],
  ]) {
    Object.defineProperty(Body.prototype, method, {
      value() {
        const step = globalThis[Symbol.for('WORKFLOW_USE_STEP')];
        return step(`__builtin_response_${suffix}`).call(this);
      },
    });
  }
  class Request extends Body {
    constructor(input, init = {}) {
      super();
      this.url = new URL(input?.url ?? input).href;
      this.method = (init.method ?? input?.method ?? 'GET').toUpperCase();
      this.headers = new Headers(init.headers ?? input?.headers);
      this.body = bodyOf(init.body ?? input?.body);
      if (this.body && ['GET', 'HEAD'].includes(this.method))
        throw new TypeError('Request with GET/HEAD method cannot have body.');
      this.duplex = 'half';
      this.signal = init.signal ?? input?.signal;
    }
  }
  class Response extends Body {
    constructor(body, init = {}) {
      super();
      this.type = 'default';
      this.url = '';
      this.status = init.status ?? 200;
      this.statusText = init.statusText ?? '';
      this.headers = new Headers(init.headers);
      this.redirected = false;
      if (body != null && [204, 205, 304].includes(this.status))
        throw new TypeError(
          `Response constructor: Invalid response status code ${this.status}`
        );
      this.body = bodyOf(body);
    }
    get ok() {
      return this.status >= 200 && this.status < 300;
    }
    static json(data, init = {}) {
      const headers = new Headers(init.headers);
      if (!headers.has('content-type'))
        headers.set('content-type', 'application/json');
      return new Response(JSON.stringify(data), { ...init, headers });
    }
  }
  Object.assign(globalThis, {
    ReadableStream,
    WritableStream,
    Request,
    Response,
  });
  globalThis.TransformStream ??= class TransformStream {
    constructor() {
      unsupported();
    }
  };
  globalThis[Symbol.for('WORKFLOW_GET_STREAM_ID')] = (namespace) =>
    streamId(
      globalThis[Symbol.for('WORKFLOW_CONTEXT')].workflowRunId,
      namespace
    );

  function reduce(value, tag) {
    if (value instanceof WritableStream)
      return tag(
        'WritableStream',
        handles.get(value) ?? { name: value[streamName] }
      );
    if (value instanceof ReadableStream)
      return tag('ReadableStream', handles.get(value));
    if (value instanceof Headers)
      return tag(
        'Headers',
        Array.from(value, (pair) => Array.from(pair))
      );
    if (value instanceof Response) {
      const { type, url, status, statusText, headers, body, redirected } =
        value;
      return tag('Response', {
        type,
        url,
        status,
        statusText,
        headers,
        body,
        redirected,
      });
    }
    if (value instanceof Request) {
      const { method, url, headers, body, duplex, signal } = value;
      return tag('Request', {
        method,
        url,
        headers,
        body,
        duplex,
        ...(value[responseWritable] && {
          responseWritable: value[responseWritable],
        }),
        ...(signal && { signal }),
      });
    }
    return value;
  }

  function revive(type, data) {
    switch (type) {
      case 'Headers':
        return new Headers(data);
      case 'WritableStream':
        return handle(WritableStream, data);
      case 'ReadableStream':
        return handle(ReadableStream, data);
      case 'Response':
        return Object.assign(Object.create(Response.prototype), data);
      case 'Request': {
        const { responseWritable: writable, ...fields } = data;
        const req = Object.assign(Object.create(Request.prototype), fields);
        if (writable) {
          req[responseWritable] = writable;
          req.respondWith = unsupported;
        }
        return req;
      }
      default:
        throw Error(`Unknown web value: ${type}`);
    }
  }
  return { reduce, revive };
}
