// Existing Vitest titles, not replacement fixtures. A title normally names
// one passing test and one completed run. Declare exceptions explicitly.
export const spec10Cases = [
  {
    title: 'experimental_lock: fails a run created below spec 11',
    outcome: 'failed',
    resourceRefusal: true,
  },
  {
    title:
      'experimental_rateLimit: calls on one key in a run are spaced period / limit apart',
  },
  {
    title:
      'experimental_rateLimit: calls made at once in a run each get their own slot',
  },
  {
    title: 'experimental_rateLimit: runs calling one key share its rate',
    runs: 4,
  },
  {
    title:
      'experimental_rateLimit: burst lets an idle key admit that many calls at once',
  },
  {
    title:
      'experimental_rateLimit: a call past its maxWait rejects with RateLimitMaxWaitError and reserves nothing',
  },
  {
    title:
      'experimental_rateLimit: an uncaught RateLimitMaxWaitError fails the run',
    outcome: 'failed',
  },
];

export const lockCases = [
  { title: 'experimental_lock: holds a free key at once and gives it back' },
  {
    title:
      'experimental_lock: runs on one key hold it one at a time, in increasing token order',
    runs: 3,
  },
  {
    title: 'experimental_lock: a key admits up to its concurrency at once',
    runs: 4,
  },
  { title: 'experimental_lock: the async disposer gives the slot back once' },
  {
    title:
      'experimental_lock: await using gives the slot back at the end of its block',
  },
  {
    title:
      'experimental_lock: a second call in the same run waits for the first',
  },
  {
    title:
      'experimental_lock: a slot a run never released is reclaimed when it ends',
    runs: 2,
  },
  {
    title:
      'experimental_lock: refuses work after the lease of a held slot passed, and lets the workflow release and reconcile',
  },
];

export const cases = [
  {
    title:
      'stateRefsWorkflow - workflow/state stored by reference through a retry, a replay and a wide fan-out',
    queued: true,
    state: true,
  },
  {
    title:
      'WorkflowNotRegisteredError fails the run when workflow does not exist',
    outcome: 'failed',
    missingWorkflow: true,
  },
  { title: 'StepNotRegisteredError fails the step but workflow can catch it' },
  {
    title: 'StepNotRegisteredError fails the run when not caught in workflow',
    outcome: 'failed',
  },
  { title: 'start() runtime option: quickjs', guest: 'quickjs' },
  ...[
    'promiseRaceWorkflow',
    'readableStreamWorkflow',
    'hookWorkflow',
    'sleepingWorkflow',
    'workflowAndStepMetadataWorkflow',
    'closureVariableWorkflow - nested step functions with closure variables',
    'customSerializationWorkflow - custom class serialization with WORKFLOW_SERIALIZE/WORKFLOW_DESERIALIZE',
  ].map((title) => ({
    title: `${title} (QuickJS via start())`,
    guest: 'quickjs',
  })),
  {
    title:
      'nested function calls preserve message and stack trace (QuickJS via start())',
    guest: 'quickjs',
    outcome: 'failed',
  },
  ...[
    'readableStreamWorkflow',
    'no startIndex (reads all chunks)',
    'reads of a completed stream: startIndex, getTailIndex and getChunks',
    'getTailIndex returns -1 before any chunks are written',
    'outputStreamInsideStepWorkflow - getWritable() called inside step functions',
    'utf8StreamWorkflow',
    'distributedAbortController - manual abort triggers signal',
    'distributedAbortController - TTL expiration triggers signal',
    'distributedAbortController - reconnect to existing controller',
    'workflowAndStepMetadataWorkflow',
    'metadataFromHelperWorkflow - getWorkflowMetadata/getStepMetadata work from module-level helper (#1577)',
    'webhookWorkflow',
    'parallelStepsThenWebhookWorkflow - no hook_conflict from same-tick replay race',
    'resume-or-start route pattern - resumeHook retried after start() reaches the new run',
    'plainModuleDoneHook resumed via plain API route (o2flow shape)',
    'addTenWorkflow via pages router',
    'resilient start: addTenWorkflow completes when run_created returns 500',
    'fetchWorkflow',
  ].map((title) => ({ title })),
  { title: 'writableForwardedFromWorkflowWorkflow', descendants: 1 },
  { title: 'writableForwardedFromStepWorkflow', descendants: 1 },
  ...[
    'stepFunctionPassingWorkflow - step function references can be passed as arguments (without closure vars)',
    'stepFunctionWithClosureWorkflow - step function with closure variables passed as argument',
    'closureVariableWorkflow - nested step functions with closure variables',
    'stepFunctionAsStartArgWorkflow - step function reference passed as start() argument',
    'Calculator.calculate - static workflow method using static step methods from another class',
    'AllInOneService.processNumber - static workflow method using sibling static step methods',
    'ChainableService.processWithThis - static step methods using `this` to reference the class',
    'thisSerializationWorkflow - step function invoked with .call() and .apply()',
    'customSerializationWorkflow - custom class serialization with WORKFLOW_SERIALIZE/WORKFLOW_DESERIALIZE',
    'instanceMethodStepWorkflow - instance methods with "use step" directive',
    'crossContextSerdeWorkflow - classes defined in step code are deserializable in workflow context',
    'importedSerdeKeyWorkflow - classes keyed by imported WORKFLOW_SERIALIZE symbols round-trip through steps',
    'errorSubclassRoundTripWorkflow - first-class Error subclasses survive every serialization boundary',
    'providerModelSerdeWorkflow - an AI SDK model created in the workflow body deserializes in a step',
    'getterStepWorkflow - getter functions with "use step" directive',
  ].map((title) => ({ title })),
  {
    title: 'step-argument serialization failure is catchable in workflow code',
  },
  {
    title:
      'uncaught step-argument serialization failure fails the run as USER_ERROR without redelivery retries',
    outcome: 'failed',
  },
  {
    title:
      'step-return-value serialization failure is catchable in workflow code',
  },
  {
    title:
      'uncaught step-return-value serialization failure fails the run as USER_ERROR',
    outcome: 'failed',
  },
  { title: 'addTenWorkflow', copies: 2 },
  { title: "deploymentId: 'latest' is a no-op in non-Vercel worlds" },
  { title: 'stamps the spec version the lane runs at' },
  { title: 'start() runtime option: node', guest: 'node' },
  { title: 'wellKnownAgentWorkflow (.well-known/agent)' },
  { title: 'should work with react rendering in step' },
  { title: 'importedStepOnlyWorkflow' },
  { title: 'pathsAliasWorkflow - TypeScript path aliases resolve correctly' },
  {
    title:
      'importMetaUrlWorkflow - import.meta.url is available in step bundles',
  },
  { title: 'nullByteWorkflow' },
  { title: 'promiseAllWorkflow', queued: true },
  { title: 'promiseAnyWorkflow' },
  { title: 'promiseRaceWorkflow' },
  { title: 'promiseRaceStressTestWorkflow', queued: true },
  { title: 'parallelBranchesAdvanceIndependentlyWorkflow' },
  { title: 'retainedInterleavingWorkflow' },
  { title: 'sleepingWorkflow' },
  { title: 'parallelSleepWorkflow' },
  { title: 'sleepWinsRaceWorkflow' },
  { title: 'stepWinsRaceWorkflow' },
  {
    title:
      'sleepInLoopWorkflow - sleep inside loop with steps actually delays each iteration',
  },
  {
    title:
      'sleepWithSequentialStepsWorkflow - sequential steps work with concurrent sleep (control)',
  },
  {
    title: 'cancelRun via CLI - cancelling a running workflow',
    outcome: 'cancelled',
  },

  // Step retry policies, caught failures and uncaught throws.
  { title: 'usingDisposalErrorWorkflow' },
  {
    title: 'nested function calls preserve message and stack trace',
    outcome: 'failed',
  },
  {
    title: 'cross-file imports preserve message and stack trace',
    outcome: 'failed',
  },
  { title: 'regular Error retries until success', queued: true },
  { title: 'FatalError fails immediately without retries', outcome: 'failed' },
  { title: 'RetryableError respects custom retryAfter delay', queued: true },
  { title: 'maxRetries=0 disables retries' },
  { title: 'FatalError can be caught and detected with FatalError.is()' },
  {
    title:
      'step throw round-trips FatalError with cause chain to workflow catch',
  },
  {
    title:
      'workflow throw round-trips FatalError + cause through run_failed event',
    outcome: 'failed',
  },
  {
    title: 'workflow throw of a non-Error value round-trips verbatim as cause',
    outcome: 'failed',
  },
  {
    title:
      'step throw of a non-Error value preserves it as cause on the wrapping FatalError',
  },
  { title: 'basic step error preserves message and stack trace' },
  {
    title:
      'cross-file step error preserves message and function names in stack',
  },

  // Registration, payload delivery, abandoned waiters and token reuse.
  { title: 'hookWorkflow' },
  { title: 'hookWorkflow is not resumable via public webhook endpoint' },
  {
    title:
      'hookDisposeTestWorkflow - hook token reuse after explicit disposal while workflow still running',
    runs: 2,
  },
  {
    title:
      'hookTokenReuseLoopWorkflow - same run recreates a hook with the same token after dispose()',
  },
  {
    title:
      'hookCleanupTestWorkflow - hook token reuse after workflow completion',
    runs: 2,
  },
  {
    title:
      'hookGetConflictWorkflow - awaiting hook.getConflict() registers hook without payload',
  },
  {
    title:
      'hookGetConflictWithPriorStepWorkflow - hook.getConflict() does not block step execution',
  },
  {
    title:
      'hookGetConflictWithParallelStepWorkflow - hook.getConflict() does not block step execution',
  },
  {
    title:
      'hookGetConflictThenStepParallelWorkflow - hook.getConflict() continuation step runs alongside other steps',
  },
  {
    title:
      'hookRaceAfterLostRaceWorkflow - payload reaches the pending await after a hook lost a race to sleep',
  },
  {
    title:
      'hookRaceLoopAfterLostRacesWorkflow - payload reaches the pending await after several lost races, and the next await gets the next payload',
  },
  { title: 'hookWithSleepFinalStepWorkflow - step only on final payload' },
  ...[
    'abortTimeoutWorkflow: timeout cancels long-running step',
    'abortParallelWorkflow: abort cancels all parallel steps',
    'abortFromStepWorkflow: step abort cancels an in-flight sibling step',
    'abortAlreadyAbortedWorkflow: pre-aborted signal seen by step',
    'abortReasonWorkflow: abort reason preserved across boundaries',
    'abortAfterCompletionWorkflow: abort after step completes is a no-op',
    'abortViaHookWorkflow: external hook triggers abort on in-flight step',
    'abortExternalSignalWorkflow: signal passed as workflow input',
    'abortExternalSignalInFlightWorkflow: external abort fires mid-flight, propagates to nested steps',
    'abortAnyInWorkflowWorkflow: AbortSignal.any composes signals inside the workflow VM',
    'abortAnyInStepWorkflow: AbortSignal.any inside a step composes deserialized signals',
    'abortSurvivesReplayWorkflow: controller state consistent across replay',
    'abortThrowIfAbortedWorkflow: throwIfAborted causes FatalError, no retries',
    'abortReasonTypesWorkflow: various abort reason types propagate correctly',
    'abortFetchUncaughtWorkflow: uncaught fetch AbortError is FatalError, no retries',
    'abortFetchInFlightWorkflow: aborting cancels an in-flight fetch',
    'abortVoidSleepTimeoutWorkflow: documented `void sleep().then(abort)` pattern works',
    'abortDeterministicBranchWorkflow: if-check takes same path on first-run and replay',
    'abortListenerWorkflow: signal.addEventListener fires on the deserialized step signal',
    'abortThrowIfAbortedMidFlightWorkflow: throwIfAborted in a polling loop bails when abort fires',
    'abortDeterministicBranchFromStepWorkflow: branches stay consistent when abort comes from a step',
    'abortHookOrderingWorkflow [listener-first-abort-first]: addEventListener → hook.then → abort() → resumeHook',
    'abortHookOrderingWorkflow [listener-first-hook-first]: addEventListener → hook.then → resumeHook → abort()',
    'abortHookOrderingWorkflow [hook-first-abort-first]: hook.then → addEventListener → abort() → resumeHook',
    'abortHookOrderingWorkflow [hook-first-hook-first]: hook.then → addEventListener → resumeHook → abort()',
  ].map((title) => ({ title })),
  {
    title:
      'concurrent hook token conflict - two workflows cannot use the same hook token simultaneously',
    outcomes: ['completed', 'failed'],
  },
  {
    title:
      'hookClaimOnlyMutexWorkflow - hook works as a pure run mutex without payload data',
    runs: 3,
  },
  {
    title:
      'resumes the owner immediately after admission, before the run has started',
  },
  {
    title:
      'payloads resumed before createHook() are consumed in order once it is called',
  },
  {
    title:
      'a run that never opens its start Hook completes; leftover payloads do not fail it',
    runs: 2,
  },
  {
    title:
      'admits exactly one of several concurrent starts; the rest name the owner',
    runs: 2,
  },
  {
    title:
      'start or resume: every caller either starts the run or resumes its owner',
  },
  {
    title:
      'a duplicate start is refused naming the owner, and no run is created for it',
  },
  {
    title:
      'admits through the queued copy when run_created lands late, and refuses a duplicate there too',
  },
  {
    title: 'with no retention, the token is released when the run ends',
    runs: 2,
  },
  { title: 'an explicit minRetention keeps the token after the run ends' },
  {
    title: 'disposing the start Hook frees the token even with a retention',
    runs: 2,
  },
  {
    title:
      'dispose frees the token: a duplicate start is admitted, and the re-created Hook conflicts naming it',
    runs: 2,
  },
  {
    title:
      'dispose frees the token: with no other claimant, createHook() claims it again with a new Hook',
  },
  {
    title:
      'payloads a run opens but never reads are left in its log, and the run completes',
  },
  {
    title:
      'createHook() on the start token refuses options that belong on start({ hook })',
    runs: 2,
    outcome: 'failed',
  },
  {
    title:
      'a second live createHook() on the start token conflicts with its own run',
  },
  {
    title: 'cancelling a run with its start Hook open releases the token',
    outcomes: ['cancelled', 'completed'],
  },
  {
    title:
      'cancelling a run that never opened its start Hook releases the token',
    outcomes: ['cancelled', 'completed'],
  },
  {
    title:
      'force-claim takes an unopened start Hook; the owner opening it later sees HookForceClaimedError',
    runs: 2,
  },
  {
    title:
      'force-claim takes the start Hook of a run that never opens it; that run completes normally',
    runs: 2,
  },
  {
    title:
      'takes the token over: the victim is woken and rejects with HookForceClaimedError, resumes reach the claimer',
    runs: 2,
  },
  {
    title:
      'payloads delivered before the takeover stay with the victim; the iterator then throws',
    runs: 2,
  },
  {
    title:
      'resumes in flight during the takeover are never lost: each lands in exactly one log',
    runs: 2,
  },
  {
    title:
      'a chain of takeovers: each victim ends with HookForceClaimedError, deliveries follow the current owner',
    runs: 3,
  },
  {
    title:
      'takes a retained token from a finished run without touching its log',
    runs: 2,
  },
  { title: 'a run can take over its own earlier hook' },
  { title: 'a forced create on an unowned token is an ordinary hook' },
  {
    title:
      'spawnWorkflowFromStepWorkflow - spawning a child workflow using start() inside a step',
    descendants: 1,
  },
  {
    title:
      'hookGetConflictWorkflow - hook.getConflict() resolves with the conflicting run when token is already registered',
    runs: 2,
  },
  {
    title:
      'hookMinRetentionWorkflow - terminal Hook cannot resume and its token stays unavailable',
    runs: 2,
  },
  {
    title:
      'hookAdoptOwnerResultWorkflow - duplicate adopts the owner result via conflict.returnValue',
    runs: 2,
  },
  {
    title:
      'hookSignalOwnerWorkflow - duplicate forwards its payload to the owner via resumeHook',
    runs: 2,
  },
  {
    title:
      'hookSupersedeOwnerWorkflow - duplicate cancels the owner and claims the released token',
    outcomes: ['cancelled', 'completed'],
  },
  {
    title:
      'hookRaceOncePromiseWorkflow - a hook promise raced again receives a payload recorded during a step between the races',
  },
  {
    title:
      'hookWithSleepWorkflow - hook payloads delivered correctly with concurrent sleep',
  },
  {
    title:
      'runClassSerializationWorkflow - Run instances serialize across workflow/step boundaries',
    descendants: 1,
  },
  {
    title:
      'startFromWorkflow - calling start() directly inside a workflow function with hook communication',
    runs: 2,
    tracks: [2, 1],
  },
  {
    title:
      'awaitStartHookedChildWorkflow - a parent awaits a start-Hooked child on the child-run completion hook',
    runs: 2,
    tracks: [2, 1],
  },
  {
    title:
      'awaitChildReturnValueWorkflow - parent waits on the child-run completion hook (fail: false)',
    runs: 2,
    tracks: [2, 1],
  },
  {
    title:
      'awaitChildReturnValueWorkflow - parent waits on the child-run completion hook (fail: true)',
    outcomes: ['completed', 'failed'],
    tracks: [2, 1],
  },
  {
    title:
      "awaitChildrenFanOutWorkflow - every child resumes the parent's one completion hook",
    runs: 5,
    tracks: [2, 1, 1, 1, 1],
  },
  {
    title: 'fibonacciWorkflow - recursive workflow composition via start()',
    descendants: 14,
    tracks: 2,
  },
  {
    title: 'onRunCompleted receives the Run and can read its return value',
    runs: 2,
  },
  {
    title: 'onRunFailed receives the hydrated error with errorCode and cause',
    // The observer completes; the target started afterwards fails.
    outcomes: ['completed', 'failed'],
  },

  // Attribute writes, including the terminal drain and failed workflows.
  { title: 'start: initial attributes are seeded on run creation' },
  {
    title:
      'start: reserved-prefix initial attributes are seeded with allowReservedAttributes',
  },
  {
    title:
      'setAttributesWorkflow: workflow-body calls append native attr_set events and merge correctly',
  },
  {
    title:
      'setAttributesInsideStepWorkflow: step-body calls append attributed native events',
  },
  { title: 'fire-and-forget: void setAttributes lands without awaiting' },
  { title: 'Promise.all of disjoint-key writes: every key lands' },
  {
    title:
      'workflow throws after awaited setAttributes: attribute still persists on the failed run',
    outcome: 'failed',
  },
  {
    title:
      'validation DX: invalid writes throw catchable FatalErrors naming rule and limit',
  },
];
