/**
 * End-to-end tests for `collectUIMessages`, run through the real
 * streamTextIterator with a mock language model.
 */
import type { UIMessageChunk } from 'ai';
import { stepCountIs, tool } from 'ai';
import { convertArrayToReadableStream, MockLanguageModelV3 } from 'ai/test';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { DurableAgent } from './durable-agent.js';

const usage = {
  inputTokens: {
    total: 3,
    noCache: 3,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: { total: 10, text: 10, reasoning: undefined },
};

function createToolCallThenTextModel() {
  let callCount = 0;
  return new MockLanguageModelV3({
    doStream: async () => {
      if (callCount++ === 0) {
        return {
          stream: convertArrayToReadableStream([
            { type: 'stream-start' as const, warnings: [] },
            {
              type: 'tool-call' as const,
              toolCallId: 'call-1',
              toolName: 'testTool',
              input: '{ "value": "test" }',
            },
            {
              type: 'finish' as const,
              finishReason: { unified: 'tool-calls' as const, raw: undefined },
              usage,
            },
          ]),
        };
      }
      return {
        stream: convertArrayToReadableStream([
          { type: 'stream-start' as const, warnings: [] },
          { type: 'text-start' as const, id: '1' },
          { type: 'text-delta' as const, id: '1', delta: 'done' },
          { type: 'text-end' as const, id: '1' },
          {
            type: 'finish' as const,
            finishReason: { unified: 'stop' as const, raw: 'stop' },
            usage,
          },
        ]),
      };
    },
  });
}

function createAgent() {
  const model = createToolCallThenTextModel();
  return new DurableAgent({
    model: async () => model,
    tools: {
      testTool: tool({
        inputSchema: z.object({ value: z.string() }),
        execute: async ({ value }: { value: string }) => `${value}-result`,
      }),
    },
  });
}

function toolParts(uiMessages: Array<{ parts: Array<{ type: string }> }>) {
  return uiMessages
    .flatMap((message) => message.parts)
    .filter((part) => part.type === 'tool-testTool');
}

describe('DurableAgent collectUIMessages', () => {
  it('includes tool output when stopWhen fires on a tool-call step', async () => {
    const result = await createAgent().stream({
      messages: [{ role: 'user', content: 'test' }],
      writable: new WritableStream<UIMessageChunk>(),
      stopWhen: stepCountIs(1),
      collectUIMessages: true,
    });

    expect(result.steps).toHaveLength(1);
    expect(result.toolResults).toMatchObject([
      { toolCallId: 'call-1', output: 'test-result' },
    ]);
    expect(toolParts(result.uiMessages ?? [])).toMatchObject([
      {
        toolCallId: 'call-1',
        state: 'output-available',
        output: 'test-result',
      },
    ]);
  });

  it('includes tool output when maxSteps ends the loop on a tool-call step', async () => {
    const result = await createAgent().stream({
      messages: [{ role: 'user', content: 'test' }],
      writable: new WritableStream<UIMessageChunk>(),
      maxSteps: 1,
      collectUIMessages: true,
    });

    expect(result.steps).toHaveLength(1);
    expect(result.toolResults).toMatchObject([
      { toolCallId: 'call-1', output: 'test-result' },
    ]);
    expect(toolParts(result.uiMessages ?? [])).toMatchObject([
      {
        toolCallId: 'call-1',
        state: 'output-available',
        output: 'test-result',
      },
    ]);
  });

  it('includes tool output once when the loop continues past the tool call', async () => {
    const result = await createAgent().stream({
      messages: [{ role: 'user', content: 'test' }],
      writable: new WritableStream<UIMessageChunk>(),
      collectUIMessages: true,
    });

    expect(result.steps).toHaveLength(2);
    expect(toolParts(result.uiMessages ?? [])).toMatchObject([
      {
        toolCallId: 'call-1',
        state: 'output-available',
        output: 'test-result',
      },
    ]);
  });
});
