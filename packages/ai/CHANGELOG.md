# @workflow/ai

## 5.0.11

### Patch Changes

- Updated dependencies [[`7ed86df`](https://github.com/vercel/workflow/commit/7ed86dfbbab958b5a1af0d2d692099c406ac7b93)]:
  - @workflow/utils@5.2.2

## 5.0.10

### Patch Changes

- [#6122](https://github.com/vercel/workflow/pull/6122) [`f0b360b`](https://github.com/vercel/workflow/commit/f0b360b0e70fd1735e4097e0edcb3ac2a476ee19) Thanks [@VaguelySerious](https://github.com/VaguelySerious)! - Warn once per process that `DurableAgent` and `WorkflowChatTransport` are deprecated in favor of `@ai-sdk/workflow`

## 5.0.9

### Patch Changes

- [#5762](https://github.com/vercel/workflow/pull/5762) [`f63bf73`](https://github.com/vercel/workflow/commit/f63bf73437980bdb859ada441b21cf6c91b64105) Thanks [@div-cowboy](https://github.com/div-cowboy)! - Fix `DurableAgent` `uiMessages` missing tool output when `stopWhen` or `maxSteps` ends the loop on a tool call

## 5.0.8

### Patch Changes

- [#5961](https://github.com/vercel/workflow/pull/5961) [`333d390`](https://github.com/vercel/workflow/commit/333d390f2e4964b78daf46e9b043dc16dd445e4e) Thanks [@VaguelySerious](https://github.com/VaguelySerious)! - Fix `DurableAgent` rejecting tools whose input schema has no validator, such as MCP tools

## 5.0.7

### Patch Changes

- Updated dependencies [[`e74b97c`](https://github.com/vercel/workflow/commit/e74b97ccce4453bec7cd411c7edfcf055137c40f)]:
  - @workflow/utils@5.2.1

## 5.0.6

### Patch Changes

- Updated dependencies [[`dcd915c`](https://github.com/vercel/workflow/commit/dcd915c4d075e7e389236e32e7622b6b6b8ac7e0)]:
  - @workflow/utils@5.2.0

## 5.0.5

### Patch Changes

- [#5367](https://github.com/vercel/workflow/pull/5367) [`7404b8f`](https://github.com/vercel/workflow/commit/7404b8f4cae9c09887deb3bcb2bb1f646ee6db0f) Thanks [@pranaygp](https://github.com/pranaygp)! - Publish smaller packages: compiled tests and declaration maps are no longer included, `@workflow/world` no longer ships its TypeScript sources, and the inline source maps no longer embed the original sources. Stack traces still map to the original file, line and column, but since `src/` is not published, debuggers and dev-server error overlays no longer show source code for frames inside `@workflow/*` packages. `@workflow/web-shared` also stops publishing its tests.
- Updated dependencies [[`7404b8f`](https://github.com/vercel/workflow/commit/7404b8f4cae9c09887deb3bcb2bb1f646ee6db0f), [`8f748ba`](https://github.com/vercel/workflow/commit/8f748ba060e26b0787948d927ef07ee24c5d2c0c)]:
  - @workflow/serde@5.0.1
  - @workflow/utils@5.1.1

## 5.0.4

### Patch Changes

- [#5330](https://github.com/vercel/workflow/pull/5330) [`c386053`](https://github.com/vercel/workflow/commit/c386053ac93aced311af599c2d1f5931871fcd62) Thanks [@TooTallNate](https://github.com/TooTallNate)! - Bump `zod` to 4.6.7 and `undici` to 7.30.2 to pick up security fixes.

- [#5331](https://github.com/vercel/workflow/pull/5331) [`a8030ca`](https://github.com/vercel/workflow/commit/a8030caa601c67c62a8745a12a7764aa94ce981b) Thanks [@VaguelySerious](https://github.com/VaguelySerious)! - Upgrade dependencies to their latest patch and minor releases.

- [#5322](https://github.com/vercel/workflow/pull/5322) [`014ddde`](https://github.com/vercel/workflow/commit/014dddea4f9f501925c008fed9937aa2c5b6673e) Thanks [@pranaygp](https://github.com/pranaygp)! - Mark every public `@workflow/ai` export as deprecated, as it only supports AI SDK 6. Use `@ai-sdk/workflow` instead and upgrade to AI SDK 7.
- Updated dependencies [[`6e007c4`](https://github.com/vercel/workflow/commit/6e007c4a0254ca2c0d89103384a1f0ae1205007b), [`54f7fd4`](https://github.com/vercel/workflow/commit/54f7fd49bca10252db7691c5c73e74bc9a9f8ebf)]:
  - @workflow/utils@5.1.0

## 5.0.3

### Patch Changes

- Updated dependencies [[`fcb554b`](https://github.com/vercel/workflow/commit/fcb554b621eb846af808acd258f31a6e4348a349)]:
  - @workflow/utils@5.0.2

## 5.0.2

### Patch Changes

- Updated dependencies [[`a216e77`](https://github.com/vercel/workflow/commit/a216e77a3ead2efbfd881dc56333e735729a3f13)]:
  - @workflow/utils@5.0.1

## 5.0.1

### Patch Changes

- [#4548](https://github.com/vercel/workflow/pull/4548) [`662ff5d`](https://github.com/vercel/workflow/commit/662ff5d429d266498fe16b9968c154fcc2e84d9b) Thanks [@VaguelySerious](https://github.com/VaguelySerious)! - Publish the 5.x release of `@workflow/ai`. The `5.0.0` on npm is an old pre-release build that requires `workflow` 4.x; use `5.0.1` or later with `workflow` 5.

## 5.0.0

### Major Changes

- [#1217](https://github.com/vercel/workflow/pull/1217) [`e55c636`](https://github.com/vercel/workflow/commit/e55c63678b15b6687cc77efca705ee9fb40fabc3) Thanks [@pranaygp](https://github.com/pranaygp)! - Initial v5 beta release

### Minor Changes

- [#1863](https://github.com/vercel/workflow/pull/1863) [`d580326`](https://github.com/vercel/workflow/commit/d5803265d4fa616e61fae960916fe957b0b16ad0) Thanks [@VaguelySerious](https://github.com/VaguelySerious)! - Expose `totalUsage` and `finishReason` on the `DurableAgent.stream()` result, mirroring the AI SDK's `GenerateTextResult`/`StreamTextResult` and the existing `onFinish` event payload.

- [#2537](https://github.com/vercel/workflow/pull/2537) [`8cdfd85`](https://github.com/vercel/workflow/commit/8cdfd8591418b1c3e7d294b44f3003cc3fe7552f) Thanks [@VaguelySerious](https://github.com/VaguelySerious)! - `WorkflowChatTransport` now repairs UI message stream part framing, so duplicated or interleaved durable stream writes no longer crash the AI SDK consumer with `Received text-delta for missing text part`.

### Patch Changes

- [#2730](https://github.com/vercel/workflow/pull/2730) [`0f02af4`](https://github.com/vercel/workflow/commit/0f02af4cfb1c6529fc9c9d726d720b5d31cc51af) Thanks [@NathanColosimo](https://github.com/NathanColosimo)! - Continue DurableAgent tool loops whenever a model step contains tool calls, regardless of the reported finish reason.

- [#1769](https://github.com/vercel/workflow/pull/1769) [`5a42964`](https://github.com/vercel/workflow/commit/5a4296412f151c255a8d08c8870e511222c7c472) Thanks [@tomdale](https://github.com/tomdale)! - Embed source content in published sourcemaps.

- [#1707](https://github.com/vercel/workflow/pull/1707) [`86ebe9f`](https://github.com/vercel/workflow/commit/86ebe9fe9f17d36819bafef427a51f81e6045307) Thanks [@craze3](https://github.com/craze3)! - Preserve malformed streamed tool-call input until repair hooks can run

- [#1663](https://github.com/vercel/workflow/pull/1663) [`4d31619`](https://github.com/vercel/workflow/commit/4d31619eb724bf243b9775ef71a34f20668a9e2a) Thanks [@gr2m](https://github.com/gr2m)! - fix(ai): preserve provider tool identity across step boundaries
  
  Provider tools (e.g. `anthropic.tools.webSearch`) were being converted to plain function tools in `toolsToModelTools`, stripping `type: 'provider'`, `id`, and `args`. This caused providers like Anthropic Gateway to not recognize them as provider-executed tools.

- [#1544](https://github.com/vercel/workflow/pull/1544) [`3f6d98f`](https://github.com/vercel/workflow/commit/3f6d98f3f0b1e18af47a7665fa210d87f99ff979) Thanks [@iNishant](https://github.com/iNishant)! - Forward `strict`, `inputExamples`, and `providerOptions` tool properties to language model providers, and handle `type: 'dynamic'` tools

- [#3891](https://github.com/vercel/workflow/pull/3891) [`c29200f`](https://github.com/vercel/workflow/commit/c29200fac5848fb8e40bf77351b5b69d10a31357) Thanks [@NathanColosimo](https://github.com/NathanColosimo)! - Route Workflow AI examples through AI Gateway and recommend WorkflowAgent for Workflow 5.

- [#3728](https://github.com/vercel/workflow/pull/3728) [`f771585`](https://github.com/vercel/workflow/commit/f771585486b3019c8d68211b158dfeffc9e5ebe8) Thanks [@pranaygp](https://github.com/pranaygp)! - Hold process-wide state on `globalThis` rather than at module scope in the packages that get bundled into the host application's server build, where a bundler compiles one copy of each module per layer. Covers warn-once latches, lazy caches, the VM script and QuickJS asset caches, the dev-server port cache, and step single-flight, whose per-copy map was not actually single-flight. State that is deliberately per-copy is annotated with the reason.

- [#2082](https://github.com/vercel/workflow/pull/2082) [`eff215c`](https://github.com/vercel/workflow/commit/eff215ceeceaf87cc8704d7cc404b0f427a45b3c) Thanks [@VaguelySerious](https://github.com/VaguelySerious)! - `WorkflowChatTransport` now drops orphan UI chunks (deltas/ends with no matching `*-start` in the resumed window) when reconnecting with an `initialStartIndex` not matching a UI chunk boundary, instead of throwing.

- [#2699](https://github.com/vercel/workflow/pull/2699) [`654f959`](https://github.com/vercel/workflow/commit/654f95911b6260df56cd77a41ae82864461c7f2c) Thanks [@VaguelySerious](https://github.com/VaguelySerious)! - DurableAgent now recovers from invalid tool-call input by returning the validation error to the model instead of aborting the stream.

- [#1759](https://github.com/vercel/workflow/pull/1759) [`173756d`](https://github.com/vercel/workflow/commit/173756dc4d097fd90432e2c38c91ce1b959a6352) Thanks [@TooTallNate](https://github.com/TooTallNate)! - Rename `useworkflow.dev` URLs to `workflow-sdk.dev`

- [#2635](https://github.com/vercel/workflow/pull/2635) [`aa71766`](https://github.com/vercel/workflow/commit/aa71766bc9fac71d0f38b42f83151952193be579) Thanks [@NathanColosimo](https://github.com/NathanColosimo)! - Suppress chat transport console errors for intentional AbortError stream closes.

- [#1932](https://github.com/vercel/workflow/pull/1932) [`096faf0`](https://github.com/vercel/workflow/commit/096faf0ff6a8106522263971c899a68404f5e406) Thanks [@VaguelySerious](https://github.com/VaguelySerious)! - Reduce DurableAgent step boundary payload by reconstructing `StepResult` outside the step instead of inside.

- [#1799](https://github.com/vercel/workflow/pull/1799) [`503a929`](https://github.com/vercel/workflow/commit/503a929d347df46eb0ad63b068da7781762d0dc8) Thanks [@TooTallNate](https://github.com/TooTallNate)! - Use inline sourcemaps for all workspace packages; published packages no longer ship external `.js.map` files.

- [#3902](https://github.com/vercel/workflow/pull/3902) [`7a46a81`](https://github.com/vercel/workflow/commit/7a46a81a53d91ddcff75b073b917a900f3cb956b) Thanks [@NathanColosimo](https://github.com/NathanColosimo)! - Upgrade runtime validation to Zod 4.5 and enable compilation on SDK-owned Zod schemas.
- Updated dependencies [[`5a42964`](https://github.com/vercel/workflow/commit/5a4296412f151c255a8d08c8870e511222c7c472), [`f6772d9`](https://github.com/vercel/workflow/commit/f6772d95c81038bfa57aa14ea2cca20a07191475), [`1203dae`](https://github.com/vercel/workflow/commit/1203dae70c802eef114909e9476e19ec528550cd), [`f771585`](https://github.com/vercel/workflow/commit/f771585486b3019c8d68211b158dfeffc9e5ebe8), [`239031a`](https://github.com/vercel/workflow/commit/239031ad9e1d27942f8e30a59fd6fef254544fff), [`e55c636`](https://github.com/vercel/workflow/commit/e55c63678b15b6687cc77efca705ee9fb40fabc3), [`926a5e7`](https://github.com/vercel/workflow/commit/926a5e7c6a50c1e74f2e2cc37324caa0f6442d85), [`49276f2`](https://github.com/vercel/workflow/commit/49276f2d0b11d7552ac4504936cbca51df4ce98d), [`ffc5807`](https://github.com/vercel/workflow/commit/ffc58078d0c3cd2786d69bab7e41614566a9ea4e), [`173756d`](https://github.com/vercel/workflow/commit/173756dc4d097fd90432e2c38c91ce1b959a6352), [`62d570e`](https://github.com/vercel/workflow/commit/62d570ed4bf38db333ae9fe9ba513c0d6a9d6b91), [`0f557d5`](https://github.com/vercel/workflow/commit/0f557d5ae4b5ede07fd371988c6d0afda194555d), [`f771585`](https://github.com/vercel/workflow/commit/f771585486b3019c8d68211b158dfeffc9e5ebe8), [`503a929`](https://github.com/vercel/workflow/commit/503a929d347df46eb0ad63b068da7781762d0dc8)]:
  - @workflow/serde@5.0.0
  - @workflow/utils@5.0.0

## 5.0.0-beta.16

### Patch Changes

- [#3891](https://github.com/vercel/workflow/pull/3891) [`c29200f`](https://github.com/vercel/workflow/commit/c29200fac5848fb8e40bf77351b5b69d10a31357) Thanks [@NathanColosimo](https://github.com/NathanColosimo)! - Route Workflow AI examples through AI Gateway and recommend WorkflowAgent for Workflow 5.

- [#3902](https://github.com/vercel/workflow/pull/3902) [`7a46a81`](https://github.com/vercel/workflow/commit/7a46a81a53d91ddcff75b073b917a900f3cb956b) Thanks [@NathanColosimo](https://github.com/NathanColosimo)! - Upgrade runtime validation to Zod 4.5 and enable compilation on SDK-owned Zod schemas.

## 5.0.0-beta.15

### Patch Changes

- Updated dependencies [[`ffc5807`](https://github.com/vercel/workflow/commit/ffc58078d0c3cd2786d69bab7e41614566a9ea4e)]:
  - @workflow/utils@5.0.0-beta.10
  - workflow@5.0.0-beta.47

## 5.0.0-beta.14

### Patch Changes

- [#3728](https://github.com/vercel/workflow/pull/3728) [`f771585`](https://github.com/vercel/workflow/commit/f771585486b3019c8d68211b158dfeffc9e5ebe8) Thanks [@pranaygp](https://github.com/pranaygp)! - Hold process-wide state on `globalThis` rather than at module scope in the packages that get bundled into the host application's server build, where a bundler compiles one copy of each module per layer. Covers warn-once latches, lazy caches, the VM script and QuickJS asset caches, the dev-server port cache, and step single-flight, whose per-copy map was not actually single-flight. State that is deliberately per-copy is annotated with the reason.

- Updated dependencies [[`f771585`](https://github.com/vercel/workflow/commit/f771585486b3019c8d68211b158dfeffc9e5ebe8), [`9b1b8c7`](https://github.com/vercel/workflow/commit/9b1b8c711104fd507327aafc8cb965738f315e29), [`f771585`](https://github.com/vercel/workflow/commit/f771585486b3019c8d68211b158dfeffc9e5ebe8)]:
  - @workflow/utils@5.0.0-beta.9
  - workflow@5.0.0-beta.44

## 5.0.0-beta.13

### Patch Changes

- [#2730](https://github.com/vercel/workflow/pull/2730) [`0f02af4`](https://github.com/vercel/workflow/commit/0f02af4cfb1c6529fc9c9d726d720b5d31cc51af) Thanks [@NathanColosimo](https://github.com/NathanColosimo)! - Continue DurableAgent tool loops whenever a model step contains tool calls, regardless of the reported finish reason.

- [#2699](https://github.com/vercel/workflow/pull/2699) [`654f959`](https://github.com/vercel/workflow/commit/654f95911b6260df56cd77a41ae82864461c7f2c) Thanks [@VaguelySerious](https://github.com/VaguelySerious)! - DurableAgent now recovers from invalid tool-call input by returning the validation error to the model instead of aborting the stream.

- Updated dependencies [[`f6772d9`](https://github.com/vercel/workflow/commit/f6772d95c81038bfa57aa14ea2cca20a07191475)]:
  - workflow@5.0.0-beta.27

## 5.0.0-beta.12

### Minor Changes

- [#1863](https://github.com/vercel/workflow/pull/1863) [`d580326`](https://github.com/vercel/workflow/commit/d5803265d4fa616e61fae960916fe957b0b16ad0) Thanks [@VaguelySerious](https://github.com/VaguelySerious)! - Expose `totalUsage` and `finishReason` on the `DurableAgent.stream()` result, mirroring the AI SDK's `GenerateTextResult`/`StreamTextResult` and the existing `onFinish` event payload.

- [`8cdfd85`](https://github.com/vercel/workflow/commit/8cdfd8591418b1c3e7d294b44f3003cc3fe7552f) - `WorkflowChatTransport` now repairs UI message stream part framing, so duplicated or interleaved durable stream writes no longer crash the AI SDK consumer with `Received text-delta for missing text part`.

### Patch Changes

- [#2082](https://github.com/vercel/workflow/pull/2082) [`eff215c`](https://github.com/vercel/workflow/commit/eff215ceeceaf87cc8704d7cc404b0f427a45b3c) Thanks [@VaguelySerious](https://github.com/VaguelySerious)! - `WorkflowChatTransport` now drops orphan UI chunks (deltas/ends with no matching `*-start` in the resumed window) when reconnecting with an `initialStartIndex` not matching a UI chunk boundary, instead of throwing.

- [#2635](https://github.com/vercel/workflow/pull/2635) [`aa71766`](https://github.com/vercel/workflow/commit/aa71766bc9fac71d0f38b42f83151952193be579) Thanks [@NathanColosimo](https://github.com/NathanColosimo)! - Suppress chat transport console errors for intentional AbortError stream closes.

- [`096faf0`](https://github.com/vercel/workflow/commit/096faf0ff6a8106522263971c899a68404f5e406) - Reduce DurableAgent step boundary payload by reconstructing `StepResult` outside the step instead of inside.

- Updated dependencies []:
  - workflow@5.0.0-beta.25

## 5.0.0-beta.11

### Patch Changes

- Updated dependencies [[`926a5e7`](https://github.com/vercel/workflow/commit/926a5e7c6a50c1e74f2e2cc37324caa0f6442d85)]:
  - workflow@5.0.0-beta.17

## 5.0.0-beta.10

### Patch Changes

- Updated dependencies [[`628795a`](https://github.com/vercel/workflow/commit/628795aa8729bef442c7a1583cf2f3d986e9e4fc)]:
  - workflow@5.0.0-beta.16

## 5.0.0-beta.9

### Patch Changes

- Updated dependencies [[`303b6da`](https://github.com/vercel/workflow/commit/303b6da28affe2f6cec8651b3dd11ec922619784), [`01c8c08`](https://github.com/vercel/workflow/commit/01c8c0878a515bec4476ee2bc90b26d914822632), [`ae8d6fe`](https://github.com/vercel/workflow/commit/ae8d6feeda0d1d31da8da70156d6e04ebb0487d0)]:
  - workflow@5.0.0-beta.15

## 5.0.0-beta.8

### Patch Changes

- Updated dependencies []:
  - workflow@5.0.0-beta.14

## 5.0.0-beta.7

### Patch Changes

- Updated dependencies [[`8d75491`](https://github.com/vercel/workflow/commit/8d75491a074991dac3c7cf56823feb15354ab0f1), [`aa628b7`](https://github.com/vercel/workflow/commit/aa628b7a8fda1037100c1ac5515c6525f25decb8)]:
  - workflow@5.0.0-beta.13

## 5.0.0-beta.6

### Patch Changes

- [#1799](https://github.com/vercel/workflow/pull/1799) [`503a929`](https://github.com/vercel/workflow/commit/503a929d347df46eb0ad63b068da7781762d0dc8) Thanks [@TooTallNate](https://github.com/TooTallNate)! - Use inline sourcemaps for all workspace packages; published packages no longer ship external `.js.map` files.

- Updated dependencies [[`1e6b1fd`](https://github.com/vercel/workflow/commit/1e6b1fdea2010c1f55b3e6fb5386d436c4406eb4), [`2050656`](https://github.com/vercel/workflow/commit/2050656099349ededd11b33256e951cf97d88a76), [`62ec537`](https://github.com/vercel/workflow/commit/62ec5372fb7dc0d8d088be0c55db35d14eea5b14), [`503a929`](https://github.com/vercel/workflow/commit/503a929d347df46eb0ad63b068da7781762d0dc8)]:
  - workflow@5.0.0-beta.8
  - @workflow/serde@5.0.0-beta.2

## 5.0.0-beta.5

### Patch Changes

- Updated dependencies [[`9454151`](https://github.com/vercel/workflow/commit/9454151b0e3b8a4ceeb96de4d41c5937330e16a6), [`49da6c5`](https://github.com/vercel/workflow/commit/49da6c50b3d28f9c533ec0ee28437d7ed3887335)]:
  - workflow@5.0.0-beta.7

## 5.0.0-beta.4

### Patch Changes

- Updated dependencies [[`aee5699`](https://github.com/vercel/workflow/commit/aee56993c777e6fc8d40af8d90ec3d4fbd86cdfe), [`8ea1532`](https://github.com/vercel/workflow/commit/8ea1532e48ed86ef9a66231e474851bed85c737a), [`72911f7`](https://github.com/vercel/workflow/commit/72911f7356238b0ef803455641f8ef5c9dd1545c)]:
  - workflow@5.0.0-beta.5

## 5.0.0-beta.3

### Patch Changes

- [#1544](https://github.com/vercel/workflow/pull/1544) [`3f6d98f`](https://github.com/vercel/workflow/commit/3f6d98f3f0b1e18af47a7665fa210d87f99ff979) Thanks [@iNishant](https://github.com/iNishant)! - Forward `strict`, `inputExamples`, and `providerOptions` tool properties to language model providers, and handle `type: 'dynamic'` tools

- Updated dependencies [[`e295bae`](https://github.com/vercel/workflow/commit/e295bae417bd072f8e18e8d07c76d90d40ae7cec)]:
  - workflow@5.0.0-beta.3

## 5.0.0-beta.2

### Patch Changes

- [#1769](https://github.com/vercel/workflow/pull/1769) [`5a42964`](https://github.com/vercel/workflow/commit/5a4296412f151c255a8d08c8870e511222c7c472) Thanks [@tomdale](https://github.com/tomdale)! - Embed source content in published sourcemaps.

- [#1707](https://github.com/vercel/workflow/pull/1707) [`86ebe9f`](https://github.com/vercel/workflow/commit/86ebe9fe9f17d36819bafef427a51f81e6045307) Thanks [@craze3](https://github.com/craze3)! - Preserve malformed streamed tool-call input until repair hooks can run

- [#1759](https://github.com/vercel/workflow/pull/1759) [`173756d`](https://github.com/vercel/workflow/commit/173756dc4d097fd90432e2c38c91ce1b959a6352) Thanks [@TooTallNate](https://github.com/TooTallNate)! - Rename `useworkflow.dev` URLs to `workflow-sdk.dev`

- Updated dependencies [[`5a42964`](https://github.com/vercel/workflow/commit/5a4296412f151c255a8d08c8870e511222c7c472), [`173756d`](https://github.com/vercel/workflow/commit/173756dc4d097fd90432e2c38c91ce1b959a6352)]:
  - @workflow/serde@5.0.0-beta.1
  - workflow@5.0.0-beta.2

## 5.0.0-beta.1

### Patch Changes

- [#1663](https://github.com/vercel/workflow/pull/1663) [`4d31619`](https://github.com/vercel/workflow/commit/4d31619eb724bf243b9775ef71a34f20668a9e2a) Thanks [@gr2m](https://github.com/gr2m)! - fix(ai): preserve provider tool identity across step boundaries

  Provider tools (e.g. `anthropic.tools.webSearch`) were being converted to plain function tools in `toolsToModelTools`, stripping `type: 'provider'`, `id`, and `args`. This caused providers like Anthropic Gateway to not recognize them as provider-executed tools.

- Updated dependencies [[`c6b630f`](https://github.com/vercel/workflow/commit/c6b630fc07335e1439752fc4f1122625515d17ce), [`71d39d2`](https://github.com/vercel/workflow/commit/71d39d2f8d5739c22fb9d777e70d003b07d05987), [`0a86de3`](https://github.com/vercel/workflow/commit/0a86de3afd1b51efff32e1c3cefd7f384d1b2d8d)]:
  - workflow@5.0.0-beta.1

## 5.0.0-beta.0

### Major Changes

- [#1642](https://github.com/vercel/workflow/pull/1642) [`c5cdfc0`](https://github.com/vercel/workflow/commit/c5cdfc00751c5bef36c4be748d819081b934fbcd) Thanks [@VaguelySerious](https://github.com/VaguelySerious)! - Initial v5 beta release

### Patch Changes

- Updated dependencies [[`c5cdfc0`](https://github.com/vercel/workflow/commit/c5cdfc00751c5bef36c4be748d819081b934fbcd)]:
  - @workflow/serde@5.0.0-beta.0
  - workflow@5.0.0-beta.0

## 4.1.0-beta.61

### Patch Changes

- [#1444](https://github.com/vercel/workflow/pull/1444) [`e9ebe8f`](https://github.com/vercel/workflow/commit/e9ebe8faa3da673481a699d01c29a1726f15b042) Thanks [@gr2m](https://github.com/gr2m)! - Preserve reasoning content in DurableAgent conversation history across tool loop steps

- [#1608](https://github.com/vercel/workflow/pull/1608) [`70e89bf`](https://github.com/vercel/workflow/commit/70e89bfc96ef96f88a2534c2eae0f93c3745188d) Thanks [@VaguelySerious](https://github.com/VaguelySerious)! - DurableAgent telemetry: emit full AI SDK-compatible attributes on spans

- Updated dependencies []:
  - workflow@4.2.0-beta.78

## 4.1.0-beta.60

### Patch Changes

- [#1589](https://github.com/vercel/workflow/pull/1589) [`c0f07a9`](https://github.com/vercel/workflow/commit/c0f07a985cbbc5e122ca9e0a6c73de87ddf356b9) Thanks [@VaguelySerious](https://github.com/VaguelySerious)! - Fix fatal stream errors surfacing as `[object Object]` instead of real error messages

- Updated dependencies []:
  - workflow@4.2.0-beta.76

## 4.1.0-beta.59

### Patch Changes

- [#1529](https://github.com/vercel/workflow/pull/1529) [`a0a7195`](https://github.com/vercel/workflow/commit/a0a71957efe83a6e6223dd7c7c64a1bb65b9dabe) Thanks [@VaguelySerious](https://github.com/VaguelySerious)! - Fix `WorkflowChatTransport` blocking browser paint during stream reconnect by yielding to the macrotask queue between chunks

- Updated dependencies []:
  - workflow@4.2.0-beta.74

## 4.1.0-beta.58

### Patch Changes

- [#1489](https://github.com/vercel/workflow/pull/1489) [`90ea870`](https://github.com/vercel/workflow/commit/90ea870adda801c3649add7a5816712e51a129b2) Thanks [@openharness](https://github.com/apps/openharness)! - Allow `experimental_context` to be configured on `DurableAgentOptions` and used as the default context for `stream()` calls.

- [#1488](https://github.com/vercel/workflow/pull/1488) [`e4e0140`](https://github.com/vercel/workflow/commit/e4e0140482c8cdb12fcb24bbed8be8fa907def4f) Thanks [@openharness](https://github.com/apps/openharness)! - Expose configured tools on `DurableAgent` instances via `agent.tools`

- [#1470](https://github.com/vercel/workflow/pull/1470) [`01bbe66`](https://github.com/vercel/workflow/commit/01bbe66d5a60d50d71f5b1c82b002ca7fc6f8e0b) Thanks [@VaguelySerious](https://github.com/VaguelySerious)! - Add `getStreamChunks()` and `getStreamInfo()` to the Streamer interface, and `getTailIndex()` to the readable stream returned by `run.getReadable()`. `WorkflowChatTransport` now reads the `x-workflow-stream-tail-index` response header to resolve negative `initialStartIndex` values into absolute positions, fixing reconnection retries after a disconnect.

- Updated dependencies [[`2ef33d2`](https://github.com/vercel/workflow/commit/2ef33d2828ac06debf04ad9cc239d70fea6a8093), [`aee035f`](https://github.com/vercel/workflow/commit/aee035f94483ef3b842bb557e8c5b167dd0536c4)]:
  - workflow@4.2.0-beta.72

## 4.1.0-beta.57

### Minor Changes

- [#1362](https://github.com/vercel/workflow/pull/1362) [`74aea7b`](https://github.com/vercel/workflow/commit/74aea7b0af51a959b3e6efcc3c8e082ad14e86d4) Thanks [@pranaygp](https://github.com/pranaygp)! - **BREAKING CHANGE**: Migrate to AI SDK v6. Drop AI SDK v5 support.
  - Migrate all types from V2 to V3 (`LanguageModelV2*` → `LanguageModelV3*`)
  - Update peer dependency: `ai` `^5 || ^6` → `^6`, `@ai-sdk/provider` `^2 || ^3` → `^3`
  - Simplify `CompatibleLanguageModel` from V2|V3 union to `LanguageModelV3`
  - Remove `providerExecuted` guard on tool-result stream parts (V3: all tool-results are provider-executed)
  - Add `instructions` constructor option (replaces deprecated `system`)
  - Add `onStepFinish` and `onFinish` on constructor (merged with stream callbacks)
  - Add `timeout` stream option
  - Enrich `onFinish` event with `text`, `finishReason`, `totalUsage`
  - Add `@workflow/ai/test` export with `mockTextModel` and `mockSequenceModel` for workflow e2e testing
  - Update `OutputSpecification` to match AI SDK v6 Output interface
  - Fix `WorkflowChatTransport` to forward `body` and `headers` from `ChatRequestOptions` to `prepareSendMessagesRequest` and the default request body

### Patch Changes

- [#1385](https://github.com/vercel/workflow/pull/1385) [`2c80ec7`](https://github.com/vercel/workflow/commit/2c80ec721765e84592ca92ae12ff015f37179bfd) Thanks [@VaguelySerious](https://github.com/VaguelySerious)! - Add type helpers (`InferDurableAgentTools`, `InferDurableAgentUIMessage`), support `prepareStep` on `DurableAgent` constructor, fix `supportedUrls` causing `AI_DownloadError` for image URLs, and add telemetry span support for `experimental_telemetry`. Fix `LanguageModelV3ToolResultOutput` breaking response when not json compatible.

- [#1389](https://github.com/vercel/workflow/pull/1389) [`4a298b5`](https://github.com/vercel/workflow/commit/4a298b506891ef90bca3fe12a118d7d0891eec66) Thanks [@TooTallNate](https://github.com/TooTallNate)! - Fix `prepareStep` system message being discarded when `messages` is also returned

- Updated dependencies [[`dcb0761`](https://github.com/vercel/workflow/commit/dcb07617be46b83ce74a4932bf121b20cd3de597)]:
  - workflow@4.2.0-beta.71

## 4.0.1-beta.56

### Patch Changes

- [#1329](https://github.com/vercel/workflow/pull/1329) [`6d45c8e`](https://github.com/vercel/workflow/commit/6d45c8ec36990be55f5a8435992bf7efd01cb0c9) Thanks [@pranaygp](https://github.com/pranaygp)! - Support client-side tools in DurableAgent. Tools without an `execute` function now pause the agent loop and return `clientToolCalls` in the result instead of throwing an error.

- Updated dependencies []:
  - workflow@4.2.0-beta.69

## 4.0.1-beta.55

### Patch Changes

- [#1320](https://github.com/vercel/workflow/pull/1320) [`b28a5fd`](https://github.com/vercel/workflow/commit/b28a5fd0be591d88a38e8f9556d8bd44f927ff2f) Thanks [@TooTallNate](https://github.com/TooTallNate)! - Use `workspace:^` for the `workflow` peer dependency so that pnpm resolves the correct version range at publish time, fixing `changeset version` warnings about mismatched dependency versions.

- Updated dependencies []:
  - workflow@4.2.0-beta.68

## 4.0.1-beta.54

### Patch Changes

- [#1212](https://github.com/vercel/workflow/pull/1212) [`eea4a02`](https://github.com/vercel/workflow/commit/eea4a02f77a85307545d059c2ced57983303a63f) Thanks [@VaguelySerious](https://github.com/VaguelySerious)! - Convert tool call errors to error-text results, allowing the agent to recover from tool call failures

- [#1217](https://github.com/vercel/workflow/pull/1217) [`e55c636`](https://github.com/vercel/workflow/commit/e55c63678b15b6687cc77efca705ee9fb40fabc3) Thanks [@pranaygp](https://github.com/pranaygp)! - Upgrade dependencies across all packages

- [#1199](https://github.com/vercel/workflow/pull/1199) [`905b94a`](https://github.com/vercel/workflow/commit/905b94ac12bdedbeebc44b941c23e25a5ed02968) Thanks [@gsathya](https://github.com/gsathya)! - Pass AbortSignal option into WorkflowChatTransport reconnect handler, allowing it to prevent reconnection.

- Updated dependencies [[`e55c636`](https://github.com/vercel/workflow/commit/e55c63678b15b6687cc77efca705ee9fb40fabc3)]:
  - workflow@4.1.0-beta.62

## 4.0.1-beta.53

### Patch Changes

- [#1023](https://github.com/vercel/workflow/pull/1023) [`c8c98fe`](https://github.com/vercel/workflow/commit/c8c98fe463f4c8622988a2a9ff06a0234cb46a16) Thanks [@rovo89](https://github.com/rovo89)! - Pass optional request metadata through `WorkflowChatTransport`

- [#889](https://github.com/vercel/workflow/pull/889) [`71d09c5`](https://github.com/vercel/workflow/commit/71d09c57f2d6deca847d8f8c19fb73b065e96093) Thanks [@michael-han-dev](https://github.com/michael-han-dev)! - strip OpenAI itemId from providerMetadata to fix Responses API tool call errors

- Updated dependencies []:
  - workflow@4.1.0-beta.61

## 4.0.1-beta.52

### Patch Changes

- [#734](https://github.com/vercel/workflow/pull/734) [`8e87b24`](https://github.com/vercel/workflow/commit/8e87b24f7d7c49bd86487dff4442668aa5366533) Thanks [@pranaygp](https://github.com/pranaygp)! - Support provider-executed tools (e.g., googleSearch, WebSearch)

- [#862](https://github.com/vercel/workflow/pull/862) [`347ffbc`](https://github.com/vercel/workflow/commit/347ffbcabaef1ce5e752cfb16954de1c351f1cb3) Thanks [@gdaybrice](https://github.com/gdaybrice)! - Fix double-serialization of tool output in writeToolOutputToUI. The function was JSON.stringify-ing the entire LanguageModelV2ToolResultPart object instead of extracting the actual tool output value.

- Updated dependencies [[`50f50f4`](https://github.com/vercel/workflow/commit/50f50f44d79a3cf1102173ff1865cd8a01723ea3), [`4966b72`](https://github.com/vercel/workflow/commit/4966b728a8c8ac339fd98ed91af222f406479fae), [`409972e`](https://github.com/vercel/workflow/commit/409972e3b478e51972e17cb1ef6057f6a5b32c47)]:
  - workflow@4.1.0-beta.51

## 4.0.1-beta.51

### Patch Changes

- Updated dependencies []:
  - workflow@4.0.1-beta.50

## 4.0.1-beta.50

### Patch Changes

- Updated dependencies []:
  - workflow@4.0.1-beta.49

## 4.0.1-beta.49

### Patch Changes

- [#784](https://github.com/vercel/workflow/pull/784) [`f491237`](https://github.com/vercel/workflow/commit/f491237e1ed9a0054604b48ed8715dd27edf92c0) Thanks [@VaguelySerious](https://github.com/VaguelySerious)! - Fix `collectUIMessages` option failing in workflow context

## 4.0.1-beta.48

### Patch Changes

- [#790](https://github.com/vercel/workflow/pull/790) [`49a1c5f`](https://github.com/vercel/workflow/commit/49a1c5f2fc1c6726eaed8ed77cbe47010e23c446) Thanks [@TooTallNate](https://github.com/TooTallNate)! - Avoid attempting to serialize the "tool" during tool call execution

- Updated dependencies []:
  - workflow@4.0.1-beta.48

## 4.0.1-beta.47

### Patch Changes

- Updated dependencies []:
  - workflow@4.0.1-beta.47

## 4.0.1-beta.46

### Patch Changes

- [#768](https://github.com/vercel/workflow/pull/768) [`49bb48a`](https://github.com/vercel/workflow/commit/49bb48a25610c37da0e42e3b2c7aa07d9675688a) Thanks [@VaguelySerious](https://github.com/VaguelySerious)! - Accumulate and return `uiMessages: UIMessage[]` from DurableAgent's `agent.stream`. This allows persisting messages without having to read the run's stream.

- Updated dependencies [[`7906429`](https://github.com/vercel/workflow/commit/7906429541672049821ec8b74452c99868db6290)]:
  - workflow@4.0.1-beta.46

## 4.0.1-beta.45

### Patch Changes

- Updated dependencies []:
  - workflow@4.0.1-beta.45

## 4.0.1-beta.44

### Patch Changes

- Updated dependencies []:
  - workflow@4.0.1-beta.44

## 4.0.1-beta.43

### Patch Changes

- [#733](https://github.com/vercel/workflow/pull/733) [`4b43186`](https://github.com/vercel/workflow/commit/4b43186eeca64548d351a20b5845865086393960) Thanks [@pranaygp](https://github.com/pranaygp)! - fix: preserve providerMetadata in multi-turn tool calls for Gemini thinking models

- Updated dependencies []:
  - workflow@4.0.1-beta.43

## 4.0.1-beta.42

### Patch Changes

- Updated dependencies [[`01f59a3`](https://github.com/vercel/workflow/commit/01f59a3b960070e2e42804b259b6d789a9ea6789)]:
  - workflow@4.0.1-beta.42

## 4.0.1-beta.41

### Patch Changes

- [#714](https://github.com/vercel/workflow/pull/714) [`a531a74`](https://github.com/vercel/workflow/commit/a531a740094339ea7074b3f4145f9ce9e588adb6) Thanks [@TooTallNate](https://github.com/TooTallNate)! - Revert exporting `DurableAgent` from the root "@workflow/ai" package

- Updated dependencies []:
  - workflow@4.0.1-beta.41

## 4.0.1-beta.40

### Patch Changes

- Updated dependencies [[`307f4b0`](https://github.com/vercel/workflow/commit/307f4b0e41277f6b32afbfa361d8c6ca1b3d7f6c)]:
  - workflow@4.0.1-beta.40

## 4.0.1-beta.39

### Patch Changes

- Updated dependencies []:
  - workflow@4.0.1-beta.39

## 4.0.1-beta.38

### Patch Changes

- [#695](https://github.com/vercel/workflow/pull/695) [`25bfa52`](https://github.com/vercel/workflow/commit/25bfa52d02d8c5bb677a7effcb993d107f6ad130) Thanks [@ctate](https://github.com/ctate)! - Fix: Handle object-style finishReason for AI SDK v5/v6 compatibility

- Updated dependencies []:
  - workflow@4.0.1-beta.38

## 4.0.1-beta.37

### Patch Changes

- [#692](https://github.com/vercel/workflow/pull/692) [`b97b87b`](https://github.com/vercel/workflow/commit/b97b87b4fe4e6577ce65621de59878bb6bc2befb) Thanks [@ctate](https://github.com/ctate)! - Add support for AI SDK v6

- Updated dependencies []:
  - workflow@4.0.1-beta.37

## 4.0.1-beta.36

### Patch Changes

- [#668](https://github.com/vercel/workflow/pull/668) [`26d9769`](https://github.com/vercel/workflow/commit/26d9769335707985bddbb521d8f8e31bef7fe5ec) Thanks [@ctate](https://github.com/ctate)! - Improved AI SDK parity for `DurableAgent`

- Updated dependencies [[`8ba8b6b`](https://github.com/vercel/workflow/commit/8ba8b6be6b62c549bd6743a1e5eb96feee93b4d5)]:
  - workflow@4.0.1-beta.36

## 4.0.1-beta.35

### Patch Changes

- Updated dependencies []:
  - workflow@4.0.1-beta.35

## 4.0.1-beta.34

### Patch Changes

- Updated dependencies []:
  - workflow@4.0.1-beta.34

## 4.0.1-beta.33

### Patch Changes

- Updated dependencies []:
  - workflow@4.0.1-beta.33

## 4.0.1-beta.32

### Patch Changes

- Updated dependencies []:
  - workflow@4.0.1-beta.32

## 4.0.1-beta.31

### Patch Changes

- Updated dependencies []:
  - workflow@4.0.1-beta.31

## 4.0.1-beta.30

### Patch Changes

- [#586](https://github.com/vercel/workflow/pull/586) [`a4b67a9`](https://github.com/vercel/workflow/commit/a4b67a9b3aa0130785e6376fbeb636ca3c39b3a1) Thanks [@karthikscale3](https://github.com/karthikscale3)! - Show a conversation view in the trace viewer UI for `doStreamStep` steps from DurableAgent

- Updated dependencies []:
  - workflow@4.0.1-beta.30

## 4.0.1-beta.29

### Patch Changes

- Updated dependencies []:
  - workflow@4.0.1-beta.29

## 4.0.1-beta.28

### Patch Changes

- workflow@4.0.1-beta.28

## 4.0.1-beta.27

### Patch Changes

- workflow@4.0.1-beta.27

## 4.0.1-beta.26

### Patch Changes

- workflow@4.0.1-beta.26

## 4.0.1-beta.25

### Patch Changes

- workflow@4.0.1-beta.25

## 4.0.1-beta.24

### Patch Changes

- workflow@4.0.1-beta.24

## 4.0.1-beta.23

### Patch Changes

- 172e015: Add AI provider step wrapper functions
- Updated dependencies [1ac5592]
  - workflow@4.0.1-beta.23

## 4.0.1-beta.22

### Patch Changes

- 17904fc: Add `prepareStep` argument for DurableAgent to modify messages between AI loop steps
- 17904fc: Make current messages state available to tool calls
- Updated dependencies [6dd1750]
  - workflow@4.0.1-beta.22

## 4.0.1-beta.21

### Patch Changes

- aba5264: Add `onStepFinish` callback to `DurableAgent#stream()`
  - workflow@4.0.1-beta.21

## 4.0.1-beta.20

### Patch Changes

- 00e3345: Make `DurableAgent#stream()` return a `messages` array
  - workflow@4.0.1-beta.20

## 4.0.1-beta.19

### Patch Changes

- workflow@4.0.1-beta.19

## 4.0.1-beta.18

### Patch Changes

- 43a3f79: DurableAgent#stream now sends `start` and `finish` chunks properly at the start and end
- 154670a: Fix `DurableAgent` to propagate `FatalError` in tool calls
- 1e636e1: Make `writable` property be required in `DurableAgent#stream()`
  - workflow@4.0.1-beta.18

## 4.0.1-beta.17

### Patch Changes

- workflow@4.0.1-beta.17

## 4.0.1-beta.16

### Patch Changes

- workflow@4.0.1-beta.16

## 4.0.1-beta.15

### Patch Changes

- 566681a: Add stopCondition argument to DurableAgent and emit error parts to writeable stream
  - workflow@4.0.1-beta.15

## 4.0.1-beta.14

### Patch Changes

- 45b7b41: Add support for defining `model` as a step function initializer
- 23f5c1d: Make `tools` optional in DurableAgent
- Updated dependencies [b97b6bf]
- Updated dependencies [6419962]
- Updated dependencies [9335026]
  - workflow@4.0.1-beta.14

## 4.0.1-beta.13

### Patch Changes

- Updated dependencies [94d46d4]
  - workflow@4.0.1-beta.13

## 4.0.1-beta.12

### Patch Changes

- Updated dependencies [fb8153b]
  - workflow@4.0.1-beta.12

## 4.0.1-beta.11

### Patch Changes

- workflow@4.0.1-beta.11

## 4.0.1-beta.10

### Patch Changes

- workflow@4.0.1-beta.10

## 4.0.1-beta.9

### Patch Changes

- Updated dependencies [8a24093]
  - workflow@4.0.1-beta.9

## 4.0.1-beta.8

### Patch Changes

- 9e1ab0a: Add `preventClose` option to prevent closing writable after agent.stream
- Updated dependencies [05714f7]
- Updated dependencies [f563585]
  - workflow@4.0.1-beta.8

## 4.0.1-beta.7

### Patch Changes

- f973954: Update license to Apache 2.0
- Updated dependencies [f973954]
- Updated dependencies [fcadd7b]
  - workflow@4.0.1-beta.7

## 4.0.1-beta.6

### Patch Changes

- 577d212: Use instance API endpoint in WorkflowChatTransport
- Updated dependencies [70be894]
  - workflow@4.0.1-beta.6

## 4.0.1-beta.5

### Patch Changes

- workflow@4.0.1-beta.5

## 4.0.1-beta.4

### Patch Changes

- workflow@4.0.1-beta.4

## 4.0.1-beta.3

### Patch Changes

- Updated dependencies [7dad974]
  - workflow@4.0.1-beta.3

## 4.0.1-beta.2

### Patch Changes

- workflow@4.0.1-beta.2

## 4.0.1-beta.1

### Patch Changes

- 1408293: Add "description" field to `package.json` file
- 8422a32: Update Workflow naming convention
- e46294f: Add "license" and "repository" fields to `package.json` file
- Updated dependencies [1408293]
- Updated dependencies [cea8530]
- Updated dependencies [e46294f]
  - workflow@4.0.1-beta.1

## 4.0.1-beta.0

### Patch Changes

- fcf63d0: Initial publish
- Updated dependencies [fcf63d0]
  - workflow@4.0.1-beta.0
