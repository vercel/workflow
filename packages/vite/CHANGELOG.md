# @workflow/vite

## 5.1.5

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.4.2

## 5.1.4

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.4.1

## 5.1.3

### Patch Changes

- Updated dependencies [[`95e972a`](https://github.com/vercel/workflow/commit/95e972abe7f27a2d3ebfdc53f77432993ff9d1e6)]:
  - @workflow/builders@5.4.0

## 5.1.2

### Patch Changes

- Updated dependencies [[`ef8213e`](https://github.com/vercel/workflow/commit/ef8213e11548892559b519efd64ce67bd7df5ed9)]:
  - @workflow/builders@5.3.2

## 5.1.1

### Patch Changes

- Updated dependencies [[`926d0e2`](https://github.com/vercel/workflow/commit/926d0e2800b6a25249fbdada888873c5671f10ed), [`25e2e27`](https://github.com/vercel/workflow/commit/25e2e27d1203636f388f2364816ee1da84398c3d)]:
  - @workflow/builders@5.3.1

## 5.1.0

### Minor Changes

- [#4974](https://github.com/vercel/workflow/pull/4974) [`1c31007`](https://github.com/vercel/workflow/commit/1c3100704c9a30c7699687d742d49d8d0a907b52) Thanks [@TooTallNate](https://github.com/TooTallNate)! - Add `workflowFlowAssetsPlugin()`, which ships the files the workflow builder writes next to the flow route with a framework's Vite server build.

### Patch Changes

- Updated dependencies [[`f56d8fa`](https://github.com/vercel/workflow/commit/f56d8fa770b1fe8ffc288ad87c99cdc0d473451e), [`f182dde`](https://github.com/vercel/workflow/commit/f182dde5dab6c6162efc46f4215aa4f46d679017), [`1c31007`](https://github.com/vercel/workflow/commit/1c3100704c9a30c7699687d742d49d8d0a907b52), [`75d6142`](https://github.com/vercel/workflow/commit/75d614214d18758741ec4a540f6ab4194ce353de), [`77c1ade`](https://github.com/vercel/workflow/commit/77c1aded436fb5e23ac3818cfd86ee1ba57e08b0)]:
  - @workflow/builders@5.3.0

## 5.0.24

### Patch Changes

- [#5125](https://github.com/vercel/workflow/pull/5125) [`fc2ce1a`](https://github.com/vercel/workflow/commit/fc2ce1af0a625965cc80491f8349c2004cc65c36) Thanks [@abhiramshaji-cyber](https://github.com/abhiramshaji-cyber)! - Stop `vite dev` from running one full workflow build per deleted file. Deleting a file now rebuilds only when the file was in the workflow import graph the last discovery walked, and builds requested while another build runs are merged into one follow up build.
- Updated dependencies [[`2800528`](https://github.com/vercel/workflow/commit/2800528a9fa0462126491fdcf441533ef01b9812), [`7bbb99b`](https://github.com/vercel/workflow/commit/7bbb99bd4821649eb87d6020738cfaae2f9d5f0a), [`e295de3`](https://github.com/vercel/workflow/commit/e295de3db9cff61d5445ceb2662790dcbeb726e1), [`88c137d`](https://github.com/vercel/workflow/commit/88c137d047506f908f9dfc51c14659c6372d5d52), [`49cf016`](https://github.com/vercel/workflow/commit/49cf0166a587cf4fc44ffa0e7bbd5b0d8b2a807b), [`fc2ce1a`](https://github.com/vercel/workflow/commit/fc2ce1af0a625965cc80491f8349c2004cc65c36)]:
  - @workflow/builders@5.2.3

## 5.0.23

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.2.2

## 5.0.22

### Patch Changes

- Updated dependencies [[`8f0d2ae`](https://github.com/vercel/workflow/commit/8f0d2ae230d906f7b08cd04525d90bb1287eb990), [`08c541c`](https://github.com/vercel/workflow/commit/08c541c05a81c6d35c7c4e1258f71cbd22fcfaf1)]:
  - @workflow/builders@5.2.1

## 5.0.21

### Patch Changes

- Updated dependencies [[`6cc9d55`](https://github.com/vercel/workflow/commit/6cc9d55137cae1e2459e396e0c7e588bff0c64dd), [`4331190`](https://github.com/vercel/workflow/commit/4331190e50b521a1a7338f9cb55037bcebb41096), [`8237806`](https://github.com/vercel/workflow/commit/8237806a25e2639482bd23143201916e9c66a46a), [`5098b84`](https://github.com/vercel/workflow/commit/5098b84153044199ce5e74feb584db550003d35a)]:
  - @workflow/builders@5.2.0

## 5.0.20

### Patch Changes

- Updated dependencies [[`91f57da`](https://github.com/vercel/workflow/commit/91f57dacf229318ff0fdcb41dc9fcddc4b492ac9), [`e41a04a`](https://github.com/vercel/workflow/commit/e41a04ac8d0cf59416baf1b46fcbb94f158fba13)]:
  - @workflow/builders@5.1.11

## 5.0.19

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.1.10

## 5.0.18

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.1.9

## 5.0.17

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.1.8

## 5.0.16

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.1.7

## 5.0.15

### Patch Changes

- [#5676](https://github.com/vercel/workflow/pull/5676) [`7b2fc6c`](https://github.com/vercel/workflow/commit/7b2fc6c49436b8f86d8334f17f756c4ec34add15) Thanks [@VaguelySerious](https://github.com/VaguelySerious)! - Bump dev dependency `vite` to patched releases (7.3.8, 8.3.8) to pick up a security fix.
- Updated dependencies []:
  - @workflow/builders@5.1.6

## 5.0.14

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.1.5

## 5.0.13

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.1.4

## 5.0.12

### Patch Changes

- Updated dependencies [[`953e917`](https://github.com/vercel/workflow/commit/953e9174b116e8897ca802fcb1158c4f80ffe1cc)]:
  - @workflow/builders@5.1.3

## 5.0.11

### Patch Changes

- [#5367](https://github.com/vercel/workflow/pull/5367) [`7404b8f`](https://github.com/vercel/workflow/commit/7404b8f4cae9c09887deb3bcb2bb1f646ee6db0f) Thanks [@pranaygp](https://github.com/pranaygp)! - Publish smaller packages: compiled tests and declaration maps are no longer included, `@workflow/world` no longer ships its TypeScript sources, and the inline source maps no longer embed the original sources. Stack traces still map to the original file, line and column, but since `src/` is not published, debuggers and dev-server error overlays no longer show source code for frames inside `@workflow/*` packages. `@workflow/web-shared` also stops publishing its tests.
- Updated dependencies [[`7404b8f`](https://github.com/vercel/workflow/commit/7404b8f4cae9c09887deb3bcb2bb1f646ee6db0f)]:
  - @workflow/builders@5.1.2

## 5.0.10

### Patch Changes

- Updated dependencies [[`c88e158`](https://github.com/vercel/workflow/commit/c88e158eaed8c69a9aadb9ae0ef43d14d748ad25)]:
  - @workflow/builders@5.1.1

## 5.0.9

### Patch Changes

- [#5330](https://github.com/vercel/workflow/pull/5330) [`c386053`](https://github.com/vercel/workflow/commit/c386053ac93aced311af599c2d1f5931871fcd62) Thanks [@TooTallNate](https://github.com/TooTallNate)! - Bump dev dependencies `next` to 16.4.5 and `vite` to 7.3.7 to pick up security fixes.
- Updated dependencies [[`285c60d`](https://github.com/vercel/workflow/commit/285c60daf2eb35d5fa048ce064aea5470acf8198), [`e05186a`](https://github.com/vercel/workflow/commit/e05186ab2fc138a7b1b52b263cff0b3d4deaafb0), [`f61f410`](https://github.com/vercel/workflow/commit/f61f41006b23ad3659180f17c6a2a94e0ac3249e), [`b573022`](https://github.com/vercel/workflow/commit/b5730229e4dec88e18d32c05988efd5f05e27947), [`a8030ca`](https://github.com/vercel/workflow/commit/a8030caa601c67c62a8745a12a7764aa94ce981b)]:
  - @workflow/builders@5.1.0

## 5.0.8

### Patch Changes

- Updated dependencies [[`11a904f`](https://github.com/vercel/workflow/commit/11a904fe197483278c2eceb625c13d3c72933b41)]:
  - @workflow/builders@5.0.8

## 5.0.7

### Patch Changes

- Updated dependencies [[`a54154e`](https://github.com/vercel/workflow/commit/a54154e6e13c821f4de57f678d4ef8776b7cf05c), [`aed1a0d`](https://github.com/vercel/workflow/commit/aed1a0d8746f28c36b3684dcf1359ae6e22ab8e1)]:
  - @workflow/builders@5.0.7

## 5.0.6

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.0.6

## 5.0.5

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.0.5

## 5.0.4

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.0.4

## 5.0.3

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.0.3

## 5.0.2

### Patch Changes

- Updated dependencies [[`ab9e640`](https://github.com/vercel/workflow/commit/ab9e640f0db46e3708dcc7d915ef1241b777a795)]:
  - @workflow/builders@5.0.2

## 5.0.1

### Patch Changes

- Updated dependencies [[`ff4a0fd`](https://github.com/vercel/workflow/commit/ff4a0fd155bfe32e1e8df977dec6fc9e4e71dde0), [`65ca6c8`](https://github.com/vercel/workflow/commit/65ca6c893e83ef623fba370416ce9b88e9064df4), [`a11d037`](https://github.com/vercel/workflow/commit/a11d037cee76143a2060fb34698aec5fc9f9a270)]:
  - @workflow/builders@5.0.1

## 5.0.0

### Major Changes

- [#1217](https://github.com/vercel/workflow/pull/1217) [`e55c636`](https://github.com/vercel/workflow/commit/e55c63678b15b6687cc77efca705ee9fb40fabc3) Thanks [@pranaygp](https://github.com/pranaygp)! - Initial v5 beta release

### Patch Changes

- [#1769](https://github.com/vercel/workflow/pull/1769) [`5a42964`](https://github.com/vercel/workflow/commit/5a4296412f151c255a8d08c8870e511222c7c472) Thanks [@tomdale](https://github.com/tomdale)! - Embed source content in published sourcemaps.

- [#1759](https://github.com/vercel/workflow/pull/1759) [`173756d`](https://github.com/vercel/workflow/commit/173756dc4d097fd90432e2c38c91ce1b959a6352) Thanks [@TooTallNate](https://github.com/TooTallNate)! - Rename `useworkflow.dev` URLs to `workflow-sdk.dev`

- [#4370](https://github.com/vercel/workflow/pull/4370) [`38b5709`](https://github.com/vercel/workflow/commit/38b5709f779a70bc0ac4fc4e7f8d25c88abb7e86) Thanks [@alangenfeld](https://github.com/alangenfeld)! - Rebuild workflows once per file change instead of once per Vite environment.

- [#1799](https://github.com/vercel/workflow/pull/1799) [`503a929`](https://github.com/vercel/workflow/commit/503a929d347df46eb0ad63b068da7781762d0dc8) Thanks [@TooTallNate](https://github.com/TooTallNate)! - Use inline sourcemaps for all workspace packages; published packages no longer ship external `.js.map` files.
- Updated dependencies [[`35b539b`](https://github.com/vercel/workflow/commit/35b539b146015fd63ad71e0d08614de96d34aa45), [`df7e71d`](https://github.com/vercel/workflow/commit/df7e71de1c8e5407221219235f941c9fb58b6707), [`dc0c0dc`](https://github.com/vercel/workflow/commit/dc0c0dce7f4ef1a0919d7ecc7efe076564871d0c), [`011d482`](https://github.com/vercel/workflow/commit/011d482808793e8deb0e8523a9c16af129490ee6), [`e0ec429`](https://github.com/vercel/workflow/commit/e0ec429bb3baa4b3cb96373149a78dd514ebfe18), [`927b61a`](https://github.com/vercel/workflow/commit/927b61ab419e98c027c077af81273e73650cb94f), [`f806f8c`](https://github.com/vercel/workflow/commit/f806f8c258fb9ba45fec8b0e4919f55b0bf81a3f), [`532b0e1`](https://github.com/vercel/workflow/commit/532b0e10d6c3105aa86dc871a7a206f784d5a22d), [`cfe7570`](https://github.com/vercel/workflow/commit/cfe7570d67b585363644044f5ee9c9ea1fea1d24), [`a4d8de0`](https://github.com/vercel/workflow/commit/a4d8de03e6381d170ccf0c76ed77e05dc5545456), [`e436242`](https://github.com/vercel/workflow/commit/e4362421abf9c864c9c1064866ddfc16560649cb), [`88f5d21`](https://github.com/vercel/workflow/commit/88f5d214d48b15d3126943313ed03d48667e772c), [`f6772d9`](https://github.com/vercel/workflow/commit/f6772d95c81038bfa57aa14ea2cca20a07191475), [`5291f15`](https://github.com/vercel/workflow/commit/5291f1549fee4d8b042cc03b6696fd8b6cb798fc), [`5a42964`](https://github.com/vercel/workflow/commit/5a4296412f151c255a8d08c8870e511222c7c472), [`372abba`](https://github.com/vercel/workflow/commit/372abba55fc6d3d9ba8f6926d38e05d7a6d99011), [`e788e3b`](https://github.com/vercel/workflow/commit/e788e3b41cce49335f4a7b5bf12907e30f2fb5f0), [`7615d99`](https://github.com/vercel/workflow/commit/7615d999f1f72a1d2cbe36ba414155140195d014), [`7440244`](https://github.com/vercel/workflow/commit/744024458f44044c045fab188d46837347c3a998), [`2ca34ac`](https://github.com/vercel/workflow/commit/2ca34ac69c5c201ef85a61fe3a10cc75ca3c22c4), [`2bf5257`](https://github.com/vercel/workflow/commit/2bf5257f97fc4fea036717a7882dfd39bf2b3804), [`1203dae`](https://github.com/vercel/workflow/commit/1203dae70c802eef114909e9476e19ec528550cd), [`55e2110`](https://github.com/vercel/workflow/commit/55e211086d81c03f57d4f6bf56521b7c8cabdcc3), [`00a011d`](https://github.com/vercel/workflow/commit/00a011dee43b3ba7c399a97b9ed072cf4ce66816), [`b406a04`](https://github.com/vercel/workflow/commit/b406a04dfa86aae5d1482b71f18a8c7bfb1272ed), [`0d0bb01`](https://github.com/vercel/workflow/commit/0d0bb013d7073f964bb3aea7869e84ed762bf7a9), [`32a17b4`](https://github.com/vercel/workflow/commit/32a17b4033dea3d9fd496e77142c675b06f0e016), [`96e92c6`](https://github.com/vercel/workflow/commit/96e92c63702718c2beee0d42a0ed94534b48b2a1), [`5a05f40`](https://github.com/vercel/workflow/commit/5a05f409aa23f528f214640295f389cabdcb5a9d), [`239031a`](https://github.com/vercel/workflow/commit/239031ad9e1d27942f8e30a59fd6fef254544fff), [`baba580`](https://github.com/vercel/workflow/commit/baba580794f636fa371d86634a2eac7bf367da12), [`7830169`](https://github.com/vercel/workflow/commit/78301695eae3641ec4235d2066eba48f7448c5be), [`e55c636`](https://github.com/vercel/workflow/commit/e55c63678b15b6687cc77efca705ee9fb40fabc3), [`25b1509`](https://github.com/vercel/workflow/commit/25b1509e19badb6498927d3fc0d6f23b65329396), [`d62b444`](https://github.com/vercel/workflow/commit/d62b44473b43e183e71386fe84b33f5e7bb5445c), [`4670c4b`](https://github.com/vercel/workflow/commit/4670c4b92d7386dfd74728538c7e24fe8c07b0af), [`3fd4cc5`](https://github.com/vercel/workflow/commit/3fd4cc5f3a852da08cc173b5254905e3b03df7ba), [`b713d84`](https://github.com/vercel/workflow/commit/b713d8417b1334abd1e30bdc50701d0d96dee39d), [`417c493`](https://github.com/vercel/workflow/commit/417c4930be3d21768c7efd4d224510a33d8c468c), [`57cccaf`](https://github.com/vercel/workflow/commit/57cccaf3734f4afa8218e1ea729a9bb886c691f3), [`a00d169`](https://github.com/vercel/workflow/commit/a00d16947085f8e94cf191c4d8850121cf201a94), [`89d242f`](https://github.com/vercel/workflow/commit/89d242fae2233c52153315d63e1eacb4c0ca5527), [`173756d`](https://github.com/vercel/workflow/commit/173756dc4d097fd90432e2c38c91ce1b959a6352), [`62d570e`](https://github.com/vercel/workflow/commit/62d570ed4bf38db333ae9fe9ba513c0d6a9d6b91), [`0f557d5`](https://github.com/vercel/workflow/commit/0f557d5ae4b5ede07fd371988c6d0afda194555d), [`8a2648e`](https://github.com/vercel/workflow/commit/8a2648e35f3ccfdffd275bc37470dd3396981773), [`6dd5c72`](https://github.com/vercel/workflow/commit/6dd5c72d8acd1377670da1b4a24abd6f3bea2f61), [`37312ed`](https://github.com/vercel/workflow/commit/37312edd0a9ae973113c9ef8d5fe6a25b603063a), [`c48d27b`](https://github.com/vercel/workflow/commit/c48d27b4f83996e68d1a48eeeeebe4a58a045a61), [`4ec7aca`](https://github.com/vercel/workflow/commit/4ec7acaa7196a6f2f5025a65f05d5bdaaf5705ba), [`8ea1532`](https://github.com/vercel/workflow/commit/8ea1532e48ed86ef9a66231e474851bed85c737a), [`f5f6d0e`](https://github.com/vercel/workflow/commit/f5f6d0ede6c44ec7cc6a861a78f5ec4ff26910ee), [`0c997ce`](https://github.com/vercel/workflow/commit/0c997ce571c9fb5d728d460d773040c1354d401e), [`503a929`](https://github.com/vercel/workflow/commit/503a929d347df46eb0ad63b068da7781762d0dc8), [`49a50e8`](https://github.com/vercel/workflow/commit/49a50e83d94656e1df123df1f27258fa7f1d3216), [`264ddff`](https://github.com/vercel/workflow/commit/264ddff67b3cfceea24235ee6d865c48e7982727)]:
  - @workflow/builders@5.0.0

## 5.0.0-beta.58

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.0.0-beta.58

## 5.0.0-beta.57

### Patch Changes

- [#4370](https://github.com/vercel/workflow/pull/4370) [`38b5709`](https://github.com/vercel/workflow/commit/38b5709f779a70bc0ac4fc4e7f8d25c88abb7e86) Thanks [@alangenfeld](https://github.com/alangenfeld)! - Rebuild workflows once per file change instead of once per Vite environment.
- Updated dependencies []:
  - @workflow/builders@5.0.0-beta.57

## 5.0.0-beta.56

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.0.0-beta.56

## 5.0.0-beta.55

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.0.0-beta.55

## 5.0.0-beta.54

### Patch Changes

- Updated dependencies [[`5a05f40`](https://github.com/vercel/workflow/commit/5a05f409aa23f528f214640295f389cabdcb5a9d)]:
  - @workflow/builders@5.0.0-beta.54

## 5.0.0-beta.53

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.0.0-beta.53

## 5.0.0-beta.52

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.0.0-beta.52

## 5.0.0-beta.51

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.0.0-beta.51

## 5.0.0-beta.50

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.0.0-beta.50

## 5.0.0-beta.49

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.0.0-beta.49

## 5.0.0-beta.48

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.0.0-beta.48

## 5.0.0-beta.47

### Patch Changes

- Updated dependencies [[`88f5d21`](https://github.com/vercel/workflow/commit/88f5d214d48b15d3126943313ed03d48667e772c)]:
  - @workflow/builders@5.0.0-beta.47

## 5.0.0-beta.46

### Patch Changes

- Updated dependencies [[`f806f8c`](https://github.com/vercel/workflow/commit/f806f8c258fb9ba45fec8b0e4919f55b0bf81a3f)]:
  - @workflow/builders@5.0.0-beta.46

## 5.0.0-beta.45

### Patch Changes

- Updated dependencies [[`d62b444`](https://github.com/vercel/workflow/commit/d62b44473b43e183e71386fe84b33f5e7bb5445c)]:
  - @workflow/builders@5.0.0-beta.45

## 5.0.0-beta.44

### Patch Changes

- Updated dependencies [[`8a2648e`](https://github.com/vercel/workflow/commit/8a2648e35f3ccfdffd275bc37470dd3396981773)]:
  - @workflow/builders@5.0.0-beta.44

## 5.0.0-beta.43

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.0.0-beta.43

## 5.0.0-beta.42

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.0.0-beta.42

## 5.0.0-beta.41

### Patch Changes

- Updated dependencies [[`4ec7aca`](https://github.com/vercel/workflow/commit/4ec7acaa7196a6f2f5025a65f05d5bdaaf5705ba), [`264ddff`](https://github.com/vercel/workflow/commit/264ddff67b3cfceea24235ee6d865c48e7982727)]:
  - @workflow/builders@5.0.0-beta.41

## 5.0.0-beta.40

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.0.0-beta.40

## 5.0.0-beta.39

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.0.0-beta.39

## 5.0.0-beta.38

### Patch Changes

- Updated dependencies [[`a09d001`](https://github.com/vercel/workflow/commit/a09d00135bd96f22bd1ae1dee6b5a6f797b7d804)]:
  - @workflow/builders@5.0.0-beta.38

## 5.0.0-beta.37

### Patch Changes

- Updated dependencies [[`cfe7570`](https://github.com/vercel/workflow/commit/cfe7570d67b585363644044f5ee9c9ea1fea1d24), [`b406a04`](https://github.com/vercel/workflow/commit/b406a04dfa86aae5d1482b71f18a8c7bfb1272ed), [`62d570e`](https://github.com/vercel/workflow/commit/62d570ed4bf38db333ae9fe9ba513c0d6a9d6b91)]:
  - @workflow/builders@5.0.0-beta.37

## 5.0.0-beta.36

### Patch Changes

- Updated dependencies [[`927b61a`](https://github.com/vercel/workflow/commit/927b61ab419e98c027c077af81273e73650cb94f)]:
  - @workflow/builders@5.0.0-beta.36

## 5.0.0-beta.35

### Patch Changes

- Updated dependencies [[`a00d169`](https://github.com/vercel/workflow/commit/a00d16947085f8e94cf191c4d8850121cf201a94)]:
  - @workflow/builders@5.0.0-beta.35

## 5.0.0-beta.34

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.0.0-beta.34

## 5.0.0-beta.33

### Patch Changes

- Updated dependencies [[`a4d8de0`](https://github.com/vercel/workflow/commit/a4d8de03e6381d170ccf0c76ed77e05dc5545456)]:
  - @workflow/builders@5.0.0-beta.33

## 5.0.0-beta.32

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.0.0-beta.32

## 5.0.0-beta.31

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.0.0-beta.31

## 5.0.0-beta.30

### Patch Changes

- Updated dependencies [[`df7e71d`](https://github.com/vercel/workflow/commit/df7e71de1c8e5407221219235f941c9fb58b6707), [`25b1509`](https://github.com/vercel/workflow/commit/25b1509e19badb6498927d3fc0d6f23b65329396)]:
  - @workflow/builders@5.0.0-beta.30

## 5.0.0-beta.29

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.0.0-beta.29

## 5.0.0-beta.28

### Patch Changes

- Updated dependencies [[`2ca34ac`](https://github.com/vercel/workflow/commit/2ca34ac69c5c201ef85a61fe3a10cc75ca3c22c4), [`239031a`](https://github.com/vercel/workflow/commit/239031ad9e1d27942f8e30a59fd6fef254544fff), [`0f557d5`](https://github.com/vercel/workflow/commit/0f557d5ae4b5ede07fd371988c6d0afda194555d), [`49a50e8`](https://github.com/vercel/workflow/commit/49a50e83d94656e1df123df1f27258fa7f1d3216)]:
  - @workflow/builders@5.0.0-beta.28

## 5.0.0-beta.27

### Patch Changes

- Updated dependencies [[`532b0e1`](https://github.com/vercel/workflow/commit/532b0e10d6c3105aa86dc871a7a206f784d5a22d), [`f6772d9`](https://github.com/vercel/workflow/commit/f6772d95c81038bfa57aa14ea2cca20a07191475), [`7615d99`](https://github.com/vercel/workflow/commit/7615d999f1f72a1d2cbe36ba414155140195d014)]:
  - @workflow/builders@5.0.0-beta.27

## 5.0.0-beta.26

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.0.0-beta.26

## 5.0.0-beta.25

### Patch Changes

- Updated dependencies [[`55e2110`](https://github.com/vercel/workflow/commit/55e211086d81c03f57d4f6bf56521b7c8cabdcc3)]:
  - @workflow/builders@5.0.0-beta.25

## 5.0.0-beta.24

### Patch Changes

- Updated dependencies [[`3fd4cc5`](https://github.com/vercel/workflow/commit/3fd4cc5f3a852da08cc173b5254905e3b03df7ba)]:
  - @workflow/builders@5.0.0-beta.24

## 5.0.0-beta.23

### Patch Changes

- Updated dependencies [[`2bf5257`](https://github.com/vercel/workflow/commit/2bf5257f97fc4fea036717a7882dfd39bf2b3804)]:
  - @workflow/builders@5.0.0-beta.23

## 5.0.0-beta.22

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.0.0-beta.22

## 5.0.0-beta.21

### Patch Changes

- Updated dependencies [[`5291f15`](https://github.com/vercel/workflow/commit/5291f1549fee4d8b042cc03b6696fd8b6cb798fc), [`b713d84`](https://github.com/vercel/workflow/commit/b713d8417b1334abd1e30bdc50701d0d96dee39d), [`57cccaf`](https://github.com/vercel/workflow/commit/57cccaf3734f4afa8218e1ea729a9bb886c691f3)]:
  - @workflow/builders@5.0.0-beta.21

## 5.0.0-beta.20

### Patch Changes

- Updated dependencies [[`37312ed`](https://github.com/vercel/workflow/commit/37312edd0a9ae973113c9ef8d5fe6a25b603063a)]:
  - @workflow/builders@5.0.0-beta.20

## 5.0.0-beta.19

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.0.0-beta.19

## 5.0.0-beta.18

### Patch Changes

- Updated dependencies [[`7440244`](https://github.com/vercel/workflow/commit/744024458f44044c045fab188d46837347c3a998)]:
  - @workflow/builders@5.0.0-beta.18

## 5.0.0-beta.17

### Patch Changes

- Updated dependencies [[`c48d27b`](https://github.com/vercel/workflow/commit/c48d27b4f83996e68d1a48eeeeebe4a58a045a61)]:
  - @workflow/builders@5.0.0-beta.17

## 5.0.0-beta.16

### Patch Changes

- Updated dependencies [[`011d482`](https://github.com/vercel/workflow/commit/011d482808793e8deb0e8523a9c16af129490ee6)]:
  - @workflow/builders@5.0.0-beta.16

## 5.0.0-beta.15

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.0.0-beta.15

## 5.0.0-beta.14

### Patch Changes

- Updated dependencies [[`4670c4b`](https://github.com/vercel/workflow/commit/4670c4b92d7386dfd74728538c7e24fe8c07b0af), [`f5f6d0e`](https://github.com/vercel/workflow/commit/f5f6d0ede6c44ec7cc6a861a78f5ec4ff26910ee)]:
  - @workflow/builders@5.0.0-beta.14

## 5.0.0-beta.13

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.0.0-beta.13

## 5.0.0-beta.12

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.0.0-beta.12

## 5.0.0-beta.11

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.0.0-beta.11

## 5.0.0-beta.10

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.0.0-beta.10

## 5.0.0-beta.9

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.0.0-beta.9

## 5.0.0-beta.8

### Patch Changes

- [#1799](https://github.com/vercel/workflow/pull/1799) [`503a929`](https://github.com/vercel/workflow/commit/503a929d347df46eb0ad63b068da7781762d0dc8) Thanks [@TooTallNate](https://github.com/TooTallNate)! - Use inline sourcemaps for all workspace packages; published packages no longer ship external `.js.map` files.

- Updated dependencies [[`0d0bb01`](https://github.com/vercel/workflow/commit/0d0bb013d7073f964bb3aea7869e84ed762bf7a9), [`503a929`](https://github.com/vercel/workflow/commit/503a929d347df46eb0ad63b068da7781762d0dc8)]:
  - @workflow/builders@5.0.0-beta.8

## 5.0.0-beta.7

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.0.0-beta.7

## 5.0.0-beta.6

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.0.0-beta.6

## 5.0.0-beta.5

### Patch Changes

- Updated dependencies [[`e0ec429`](https://github.com/vercel/workflow/commit/e0ec429bb3baa4b3cb96373149a78dd514ebfe18), [`1203dae`](https://github.com/vercel/workflow/commit/1203dae70c802eef114909e9476e19ec528550cd), [`00a011d`](https://github.com/vercel/workflow/commit/00a011dee43b3ba7c399a97b9ed072cf4ce66816), [`96e92c6`](https://github.com/vercel/workflow/commit/96e92c63702718c2beee0d42a0ed94534b48b2a1), [`7830169`](https://github.com/vercel/workflow/commit/78301695eae3641ec4235d2066eba48f7448c5be), [`6dd5c72`](https://github.com/vercel/workflow/commit/6dd5c72d8acd1377670da1b4a24abd6f3bea2f61), [`8ea1532`](https://github.com/vercel/workflow/commit/8ea1532e48ed86ef9a66231e474851bed85c737a), [`0c997ce`](https://github.com/vercel/workflow/commit/0c997ce571c9fb5d728d460d773040c1354d401e)]:
  - @workflow/builders@5.0.0-beta.5

## 5.0.0-beta.4

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@5.0.0-beta.4

## 5.0.0-beta.3

### Patch Changes

- Updated dependencies [[`baba580`](https://github.com/vercel/workflow/commit/baba580794f636fa371d86634a2eac7bf367da12), [`417c493`](https://github.com/vercel/workflow/commit/417c4930be3d21768c7efd4d224510a33d8c468c)]:
  - @workflow/builders@5.0.0-beta.3

## 5.0.0-beta.2

### Patch Changes

- [#1769](https://github.com/vercel/workflow/pull/1769) [`5a42964`](https://github.com/vercel/workflow/commit/5a4296412f151c255a8d08c8870e511222c7c472) Thanks [@tomdale](https://github.com/tomdale)! - Embed source content in published sourcemaps.

- [#1759](https://github.com/vercel/workflow/pull/1759) [`173756d`](https://github.com/vercel/workflow/commit/173756dc4d097fd90432e2c38c91ce1b959a6352) Thanks [@TooTallNate](https://github.com/TooTallNate)! - Rename `useworkflow.dev` URLs to `workflow-sdk.dev`

- Updated dependencies [[`5a42964`](https://github.com/vercel/workflow/commit/5a4296412f151c255a8d08c8870e511222c7c472), [`e788e3b`](https://github.com/vercel/workflow/commit/e788e3b41cce49335f4a7b5bf12907e30f2fb5f0), [`173756d`](https://github.com/vercel/workflow/commit/173756dc4d097fd90432e2c38c91ce1b959a6352)]:
  - @workflow/builders@5.0.0-beta.2

## 5.0.0-beta.1

### Patch Changes

- Updated dependencies [[`dc0c0dc`](https://github.com/vercel/workflow/commit/dc0c0dce7f4ef1a0919d7ecc7efe076564871d0c), [`e436242`](https://github.com/vercel/workflow/commit/e4362421abf9c864c9c1064866ddfc16560649cb), [`32a17b4`](https://github.com/vercel/workflow/commit/32a17b4033dea3d9fd496e77142c675b06f0e016), [`89d242f`](https://github.com/vercel/workflow/commit/89d242fae2233c52153315d63e1eacb4c0ca5527)]:
  - @workflow/builders@5.0.0-beta.1

## 5.0.0-beta.0

### Major Changes

- [#1642](https://github.com/vercel/workflow/pull/1642) [`c5cdfc0`](https://github.com/vercel/workflow/commit/c5cdfc00751c5bef36c4be748d819081b934fbcd) Thanks [@VaguelySerious](https://github.com/VaguelySerious)! - Initial v5 beta release

### Patch Changes

- Updated dependencies [[`35b539b`](https://github.com/vercel/workflow/commit/35b539b146015fd63ad71e0d08614de96d34aa45), [`372abba`](https://github.com/vercel/workflow/commit/372abba55fc6d3d9ba8f6926d38e05d7a6d99011), [`c5cdfc0`](https://github.com/vercel/workflow/commit/c5cdfc00751c5bef36c4be748d819081b934fbcd)]:
  - @workflow/builders@5.0.0-beta.0

## 4.0.0-beta.28

### Patch Changes

- Updated dependencies [[`f5d2aef`](https://github.com/vercel/workflow/commit/f5d2aef58ff6d655989d00e4b9a8712d856bdca0), [`3308701`](https://github.com/vercel/workflow/commit/3308701b341f5b4d7007d5bca97cbbb6e4af222f)]:
  - @workflow/builders@4.0.1-beta.69

## 4.0.0-beta.27

### Patch Changes

- Updated dependencies [[`d1330cf`](https://github.com/vercel/workflow/commit/d1330cfebca1b2f552bd80c06e37bff4fba1b79e), [`443a9e6`](https://github.com/vercel/workflow/commit/443a9e62f938b91cd818106155d384329cf5c82c)]:
  - @workflow/builders@4.0.1-beta.68

## 4.0.0-beta.26

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@4.0.1-beta.67

## 4.0.0-beta.25

### Patch Changes

- Updated dependencies [[`6dc1b78`](https://github.com/vercel/workflow/commit/6dc1b785822af5c1dc3b4a2a9b1dcb7f626cf5ff)]:
  - @workflow/builders@4.0.1-beta.66

## 4.0.0-beta.24

### Patch Changes

- Updated dependencies [[`a3b7c48`](https://github.com/vercel/workflow/commit/a3b7c480e058e9070d2ecb8b84b38bbf2081840a), [`d119c74`](https://github.com/vercel/workflow/commit/d119c740d095ae601598bc2a62e6269e06f70f3e)]:
  - @workflow/builders@4.0.1-beta.65

## 4.0.0-beta.23

### Patch Changes

- Updated dependencies [[`52db376`](https://github.com/vercel/workflow/commit/52db376c39ef322e8e458c0f81ccc67c9ab2b301)]:
  - @workflow/builders@4.0.1-beta.64

## 4.0.0-beta.22

### Patch Changes

- Updated dependencies [[`beccbc4`](https://github.com/vercel/workflow/commit/beccbc4298f434a4ffb9563c4f832f2230016f40), [`5010ebe`](https://github.com/vercel/workflow/commit/5010ebe7c5f8e2f4921e99cc22c7360ae0d49097), [`6cce021`](https://github.com/vercel/workflow/commit/6cce021503b80db49fea1d0085ecb304678cfc8a), [`977b7e9`](https://github.com/vercel/workflow/commit/977b7e97edabd9b4fb800a5f6e1037dc78ca3c61)]:
  - @workflow/builders@4.0.1-beta.63

## 4.0.0-beta.21

### Patch Changes

- Updated dependencies [[`3cc2943`](https://github.com/vercel/workflow/commit/3cc29431b266832dd3d9b735da455d2b11612ea7)]:
  - @workflow/builders@4.0.1-beta.62

## 4.0.0-beta.20

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@4.0.1-beta.61

## 4.0.0-beta.19

### Patch Changes

- Updated dependencies [[`d72c822`](https://github.com/vercel/workflow/commit/d72c82220f0c56bb26edbc918e485b8bd14c959b)]:
  - @workflow/builders@4.0.1-beta.60

## 4.0.0-beta.18

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@4.0.1-beta.59

## 4.0.0-beta.17

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@4.0.1-beta.58

## 4.0.0-beta.16

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@4.0.1-beta.57

## 4.0.0-beta.15

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@4.0.1-beta.56

## 4.0.0-beta.14

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@4.0.1-beta.55

## 4.0.0-beta.13

### Patch Changes

- Updated dependencies [[`809339b`](https://github.com/vercel/workflow/commit/809339ba1c8362529c9fc198f7921f19fe91f233), [`a9fea91`](https://github.com/vercel/workflow/commit/a9fea9132ef3797dbda7683c36cc86ff2bd82f1f)]:
  - @workflow/builders@4.0.1-beta.54

## 4.0.0-beta.12

### Patch Changes

- Updated dependencies [[`e55c636`](https://github.com/vercel/workflow/commit/e55c63678b15b6687cc77efca705ee9fb40fabc3)]:
  - @workflow/builders@4.0.1-beta.53

## 4.0.0-beta.11

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@4.0.1-beta.52

## 4.0.0-beta.10

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@4.0.1-beta.51

## 4.0.0-beta.9

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@4.0.1-beta.50

## 4.0.0-beta.8

### Patch Changes

- Updated dependencies [[`1c11573`](https://github.com/vercel/workflow/commit/1c1157340d88c60c7c80c0789c111050b809ab77), [`29347b7`](https://github.com/vercel/workflow/commit/29347b79eae8181d02ed1e52183983adc56425fd)]:
  - @workflow/builders@4.0.1-beta.49

## 4.0.0-beta.7

### Patch Changes

- Updated dependencies []:
  - @workflow/builders@4.0.1-beta.48

## 4.0.0-beta.6

### Patch Changes

- Updated dependencies [[`94760b4`](https://github.com/vercel/workflow/commit/94760b4640dde4ed84ff0932994ce9a47b1954ad)]:
  - @workflow/builders@4.0.1-beta.47

## 4.0.0-beta.5

### Patch Changes

- Updated dependencies [[`3d770d5`](https://github.com/vercel/workflow/commit/3d770d53855ce7c8522d4f0afbdbc123eae6c1ee), [`a5935ab`](https://github.com/vercel/workflow/commit/a5935abec7c7e57b2a89c629203d567cd7ac76a7), [`1adcc6a`](https://github.com/vercel/workflow/commit/1adcc6a618562e0b31ae53d10f9f6aa797107705)]:
  - @workflow/builders@4.0.1-beta.46

## 4.0.0-beta.4

### Patch Changes

- Updated dependencies [[`2d1d69f`](https://github.com/vercel/workflow/commit/2d1d69f4ca7be9cf6d01aa2dfb9b031d74ba166c)]:
  - @workflow/builders@4.0.1-beta.45

## 4.0.0-beta.3

### Patch Changes

- Updated dependencies [[`35a9f0c`](https://github.com/vercel/workflow/commit/35a9f0cb0360ffc48c8a8e7db3a299924ab48375), [`2453b29`](https://github.com/vercel/workflow/commit/2453b29426d79497076bc910c23cac887beefc0d), [`b5296a7`](https://github.com/vercel/workflow/commit/b5296a7a32b9037aa03c71d87e785fa2d5384a11), [`73bf7be`](https://github.com/vercel/workflow/commit/73bf7be925a8ffc0c6fce0cc75b6092243882088), [`661724c`](https://github.com/vercel/workflow/commit/661724c01e78691abad26fa99bd44f254a70f2dd), [`8114792`](https://github.com/vercel/workflow/commit/8114792600a851fbf14cf41f8340e646aef36368)]:
  - @workflow/builders@4.0.1-beta.44

## 4.0.0-beta.2

### Patch Changes

- [#501](https://github.com/vercel/workflow/pull/501) [`205b395`](https://github.com/vercel/workflow/commit/205b3953f047c665becb5be0ad3b5b92aefd54ce) Thanks [@adriandlam](https://github.com/adriandlam)! - Move Vite HMR to @workflow/vite package
