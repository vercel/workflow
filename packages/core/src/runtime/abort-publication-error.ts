const publicationError = Symbol.for('@workflow/core//AbortPublicationError');

/** A committed abort still owes delivery to one or more child workflows. */
export class AbortPublicationError extends Error {
  readonly [publicationError] = true;
  constructor(cause: unknown) {
    super('Failed to publish a workflow abort to its subscribers', { cause });
    this.name = 'AbortPublicationError';
  }
  static is(value: unknown): value is AbortPublicationError {
    return (
      typeof value === 'object' && value !== null && publicationError in value
    );
  }
}
