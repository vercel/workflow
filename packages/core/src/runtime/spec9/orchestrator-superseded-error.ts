/**
 * Shared with the held-start client without loading the in-band writer and
 * its event-writing dependencies into the API bundle.
 */
export class OrchestratorSupersededError extends Error {
  constructor(readonly cause: unknown) {
    super(
      'This orchestrator invocation was superseded by another invocation of the same run'
    );
    this.name = 'OrchestratorSupersededError';
  }

  static is(value: unknown): value is OrchestratorSupersededError {
    return (
      value instanceof Error && value.name === 'OrchestratorSupersededError'
    );
  }
}
