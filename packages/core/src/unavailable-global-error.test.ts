import { ERROR_SLUGS } from '@workflow/errors';
import { describe, expect, it } from 'vitest';
import {
  annotateUnavailableGlobalError,
  unavailableGlobalMessage,
  WORKFLOW_GLOBALS_URL,
} from './unavailable-global-error.js';

describe('unavailableGlobalMessage', () => {
  it('keeps the engine message and says to move the code into a step', () => {
    const message = unavailableGlobalMessage(
      'ReferenceError',
      'EventTarget is not defined'
    );
    expect(message?.split('\n')[0]).toBe('EventTarget is not defined');
    expect(message).toContain('"use step"');
    expect(message).toContain(WORKFLOW_GLOBALS_URL);
  });

  it.each([
    ['setTimeout', ERROR_SLUGS.TIMEOUT_FUNCTIONS_IN_WORKFLOW],
    ['clearImmediate', ERROR_SLUGS.TIMEOUT_FUNCTIONS_IN_WORKFLOW],
    ['fetch', ERROR_SLUGS.FETCH_IN_WORKFLOW_FUNCTION],
    ['require', ERROR_SLUGS.NODE_JS_MODULE_IN_WORKFLOW],
    ['__dirname', ERROR_SLUGS.NODE_JS_MODULE_IN_WORKFLOW],
  ])('links the error page for %s', (name, slug) => {
    expect(
      unavailableGlobalMessage('ReferenceError', `${name} is not defined`)
    ).toContain(`/err/${slug}`);
  });

  it('points Buffer at the Uint8Array encoding methods', () => {
    expect(
      unavailableGlobalMessage('ReferenceError', 'Buffer is not defined')
    ).toContain('toBase64()');
  });

  it.each([
    [
      'a name that is not a Node.js global',
      'ReferenceError',
      'myVar is not defined',
    ],
    [
      'another ReferenceError',
      'ReferenceError',
      "Cannot access 'Buffer' before initialization",
    ],
    ['an error of another class', 'TypeError', 'EventTarget is not defined'],
    ['a prototype key', 'ReferenceError', 'constructor is not defined'],
    ['a non-string message', 'ReferenceError', undefined],
  ])('leaves %s alone', (_case, name, message) => {
    expect(unavailableGlobalMessage(name, message)).toBeUndefined();
  });
});

describe('annotateUnavailableGlobalError', () => {
  it('rewrites the message and the stack header of a V8 error', () => {
    const error = new ReferenceError('EventTarget is not defined');
    const frames = String(error.stack).split('\n').slice(1);
    annotateUnavailableGlobalError(error);
    expect(error).toBeInstanceOf(ReferenceError);
    expect(error.message).toBe(
      unavailableGlobalMessage('ReferenceError', 'EventTarget is not defined')
    );
    expect(error.stack).toBe(
      [`ReferenceError: ${error.message}`, ...frames].join('\n')
    );
  });

  it('does not duplicate the hint in stack when stack has not been read yet', () => {
    const error = new ReferenceError('EventTarget is not defined');
    annotateUnavailableGlobalError(error);
    const stack = String(error.stack);
    expect(stack.startsWith(`ReferenceError: ${error.message}\n`)).toBe(true);
    expect(stack.split('╰▶ hint:')).toHaveLength(2);
  });

  it('rewrites the header after the source line V8 prepends on script evaluation', () => {
    const header = 'ReferenceError: Buffer is not defined';
    const error = new ReferenceError('Buffer is not defined');
    error.stack = `workflow:1\nBuffer.alloc(1)\n^\n\n${header}\n    at workflow:1:1`;
    annotateUnavailableGlobalError(error);
    expect(error.stack).toBe(
      `workflow:1\nBuffer.alloc(1)\n^\n\nReferenceError: ${error.message}\n    at workflow:1:1`
    );
  });

  it('is idempotent', () => {
    const error = new ReferenceError('Buffer is not defined');
    annotateUnavailableGlobalError(error);
    const { message, stack } = error;
    annotateUnavailableGlobalError(error);
    expect(error.message).toBe(message);
    expect(error.stack).toBe(stack);
  });

  it('leaves a frozen error and non-errors as they are', () => {
    const frozen = Object.freeze(new ReferenceError('Buffer is not defined'));
    expect(() => annotateUnavailableGlobalError(frozen)).not.toThrow();
    expect(frozen.message).toBe('Buffer is not defined');
    expect(() => annotateUnavailableGlobalError(undefined)).not.toThrow();
    expect(() =>
      annotateUnavailableGlobalError('Buffer is not defined')
    ).not.toThrow();
  });
});
