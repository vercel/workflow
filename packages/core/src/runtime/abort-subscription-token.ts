/** The system hook of one child subscribed to one workflow abort source. */
export function childAbortToken(childRunId: string, originalHookToken: string) {
  return `__workflow_abort:${childRunId}:${originalHookToken}`;
}
