/**
 * Hook tokens of `AbortController`s created in workflow code, and the rule a
 * World applies to the in-band-only ones. No imports: the workflow runtime
 * reads this module too.
 */

/** Every `AbortController` hook token is `abrt_{id}`. */
export const ABORT_HOOK_TOKEN_PREFIX = 'abrt_';

/**
 * The id prefix of an `AbortController` created with `{ inBandOnly: true }`:
 * its hook token is `abrt_inband_{ulid}`. A ULID is uppercase, so no other
 * abort token starts this way.
 */
export const IN_BAND_ONLY_ABORT_ID_PREFIX = 'inband_';

/**
 * The whole token, ULID included (26 Crockford base32 characters), so a user
 * hook whose token merely starts with the prefix is not mistaken for one.
 */
const IN_BAND_ONLY_ABORT_TOKEN_PATTERN = new RegExp(
  `^${ABORT_HOOK_TOKEN_PREFIX}${IN_BAND_ONLY_ABORT_ID_PREFIX}[0-9A-HJKMNP-TV-Z]{26}$`
);

/** Whether `token` is the hook token of an in-band-only `AbortController`. */
export function isInBandOnlyAbortToken(token: string): boolean {
  return IN_BAND_ONLY_ABORT_TOKEN_PATTERN.test(token);
}

/**
 * Error code of the 409 a World answers an out-of-band `hook_received` with
 * when its hook belongs to an in-band-only `AbortController` on a
 * single-orchestrator run (see {@link refusesOutOfBandHookReceived}).
 */
export const HOOK_RESUME_IN_BAND_ONLY_CODE = 'hook-resume-in-band-only';

/** Message of that refusal, shared so every World words it the same. */
export const HOOK_RESUME_IN_BAND_ONLY_MESSAGE =
  "This hook belongs to an AbortController created with { inBandOnly: true }: on a single-orchestrator run its hook_received is written only by the run's orchestrator.";

/**
 * Whether a World must refuse a `hook_received`. On a single-orchestrator run
 * the orchestrator runs steps ahead of their writes while an in-band-only
 * abort hook is open, on the assumption that it alone resumes that hook; a
 * resume from any other writer could land below its speculative writes, after
 * it decided steps without the abort. Refuse before a position is taken, so
 * the refusal allocates nothing.
 */
export function refusesOutOfBandHookReceived(input: {
  /** The stored hook's token, not the one the request carries. */
  hookToken: string;
  /** `CreateEventParams.inBand` of the write. */
  inBand: boolean | undefined;
  /** Whether the run is at the single-orchestrator spec version or later. */
  singleOrchestratorRun: boolean;
}): boolean {
  return (
    input.inBand !== true &&
    input.singleOrchestratorRun &&
    isInBandOnlyAbortToken(input.hookToken)
  );
}
