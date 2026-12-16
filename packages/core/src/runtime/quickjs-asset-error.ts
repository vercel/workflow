// A cold engine load can be shared by multiple bundle layers. Recognize
// its rejection across those copies without matching user error names.
const marker = Symbol.for('@workflow/core//QuickJSAssetError');

export class QuickJSAssetError extends Error {
  readonly [marker] = true;

  constructor(cause: unknown) {
    super(
      `QuickJS engine startup failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause }
    );
    this.name = 'QuickJSAssetError';
  }

  static is(error: unknown): error is QuickJSAssetError {
    return error instanceof Error && marker in error;
  }
}
