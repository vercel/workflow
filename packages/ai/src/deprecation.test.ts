import type { UIMessageChunk } from 'ai';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { doStreamStep } from './agent/do-stream-step.js';
import { DurableAgent } from './agent/durable-agent.js';
import {
  DEPRECATED_APIS,
  DEPRECATION_DOCS_URL,
  DEPRECATION_WARNING_CODE,
  type DeprecatedApi,
  deprecationMessage,
  resetDeprecationWarningsForTest,
  warnDeprecated,
} from './deprecation.js';
import { WorkflowChatTransport } from './workflow-chat-transport.js';

const DEPRECATED_API_NAMES = Object.keys(DEPRECATED_APIS) as DeprecatedApi[];

function stopModel() {
  return {
    specificationVersion: 'v3',
    provider: 'mock-provider',
    modelId: 'mock-model',
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: 'stream-start', warnings: [] });
          controller.enqueue({
            type: 'finish',
            finishReason: 'stop',
            usage: {
              inputTokens: { total: 1, noCache: 1 },
              outputTokens: { total: 1, text: 1, reasoning: 0 },
            },
          });
          controller.close();
        },
      }),
    }),
  };
}

async function callDoStreamStep() {
  const writable = new WritableStream<UIMessageChunk>();
  await doStreamStep(
    [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    async () => stopModel() as any,
    writable,
    undefined,
    { sendStart: false }
  );
}

function deprecationWarningsFor(
  emitWarning: ReturnType<typeof vi.spyOn>,
  api: DeprecatedApi
) {
  return emitWarning.mock.calls.filter(
    ([message]) => message === deprecationMessage(api)
  );
}

describe('deprecation warnings', () => {
  let emitWarning: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetDeprecationWarningsForTest();
    emitWarning = vi
      .spyOn(process, 'emitWarning')
      .mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetDeprecationWarningsForTest();
  });

  it('points each API at its @ai-sdk/workflow replacement and the docs', () => {
    for (const api of DEPRECATED_API_NAMES) {
      const message = deprecationMessage(api);
      expect(message).toContain(`\`${api}\` from \`@workflow/ai\``);
      expect(message).toContain(
        `\`${DEPRECATED_APIS[api]}\` from \`@ai-sdk/workflow\``
      );
      expect(message).toContain(DEPRECATION_DOCS_URL);
    }
  });

  it('emits a DeprecationWarning with a stable code, once per API', () => {
    for (const api of DEPRECATED_API_NAMES) {
      warnDeprecated(api);
      warnDeprecated(api);
    }

    expect(emitWarning).toHaveBeenCalledTimes(DEPRECATED_API_NAMES.length);
    for (const api of DEPRECATED_API_NAMES) {
      expect(emitWarning).toHaveBeenCalledWith(deprecationMessage(api), {
        type: 'DeprecationWarning',
        code: DEPRECATION_WARNING_CODE,
      });
    }
  });

  it('shares the once-only latch across module copies', async () => {
    warnDeprecated('DurableAgent');

    // A bundler can hold several copies of this module in one process.
    vi.resetModules();
    const copy = await import('./deprecation.js');
    copy.warnDeprecated('DurableAgent');

    expect(deprecationWarningsFor(emitWarning, 'DurableAgent')).toHaveLength(1);
  });

  it('falls back to console.warn once where process.emitWarning is missing', () => {
    vi.restoreAllMocks();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const original = process.emitWarning;
    // Browsers have no `process`, and bundler polyfills have no emitWarning.
    (process as { emitWarning?: unknown }).emitWarning = undefined;
    try {
      warnDeprecated('WorkflowChatTransport');
      warnDeprecated('WorkflowChatTransport');
    } finally {
      process.emitWarning = original;
    }

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining(deprecationMessage('WorkflowChatTransport'))
    );
  });

  it('warns once when WorkflowChatTransport is constructed', () => {
    new WorkflowChatTransport();
    new WorkflowChatTransport({ api: '/api/other' });

    expect(
      deprecationWarningsFor(emitWarning, 'WorkflowChatTransport')
    ).toHaveLength(1);
    expect(deprecationWarningsFor(emitWarning, 'DurableAgent')).toHaveLength(0);
  });

  it('does not warn when DurableAgent is constructed', () => {
    // The constructor runs inside the workflow sandbox, which re-runs it on
    // every replay, so it must stay silent.
    new DurableAgent({ model: async () => stopModel() as any });

    expect(emitWarning).not.toHaveBeenCalled();
  });

  it('warns once for DurableAgent across model calls', async () => {
    await callDoStreamStep();
    await callDoStreamStep();

    expect(deprecationWarningsFor(emitWarning, 'DurableAgent')).toHaveLength(1);
  });
});
