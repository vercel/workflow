/**
 * `code` on the error a request is aborted with when no response arrived
 * within `responseTimeoutMs` (see `instrumentedFetch`). Lives in its own module
 * because both `http-core.ts`, which raises it, and `http-client.ts`, whose
 * dispatcher recycler counts it, need it, and the second imports the first.
 */
export const RESPONSE_DEADLINE_CODE = 'WORKFLOW_RESPONSE_DEADLINE';
