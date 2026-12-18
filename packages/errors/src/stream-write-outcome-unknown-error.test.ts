import { describe, expect, test } from 'vitest';
import {
  StreamError,
  StreamWriteOutcomeUnknownError,
  WorkflowWorldError,
} from './index.js';

describe('StreamWriteOutcomeUnknownError', () => {
  test('is a StreamError with its own name', () => {
    const cause = new Error('stream WebSocket closed before reply');
    const err = new StreamWriteOutcomeUnknownError('write outcome unknown', {
      cause,
    });
    expect(err.name).toBe('StreamWriteOutcomeUnknownError');
    expect(err).toBeInstanceOf(StreamError);
    expect(err).toBeInstanceOf(WorkflowWorldError);
    expect(err.cause).toBe(cause);
  });

  test('StreamError.is matches it, and its own is() discriminates', () => {
    const err = new StreamWriteOutcomeUnknownError('write outcome unknown');
    const plain = new StreamError('stream failed');
    expect(StreamError.is(err)).toBe(true);
    expect(StreamWriteOutcomeUnknownError.is(err)).toBe(true);
    expect(StreamWriteOutcomeUnknownError.is(plain)).toBe(false);
    expect(StreamWriteOutcomeUnknownError.is(new Error('x'))).toBe(false);
  });

  test('matches by name across realms', () => {
    const foreign = Object.assign(new Error('write outcome unknown'), {
      name: 'StreamWriteOutcomeUnknownError',
    });
    expect(StreamWriteOutcomeUnknownError.is(foreign)).toBe(true);
    expect(StreamError.is(foreign)).toBe(true);
  });
});
