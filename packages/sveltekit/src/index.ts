import path from 'node:path';
import { getWorkflowQueueTrigger } from '@workflow/builders';
import fs from 'fs-extra';

import { stripWorkflowQueueTriggers } from './vc-config.js';

process.on('beforeExit', () => {
  // Don't patch functions output if not in Vercel adapter
  if (!process.env.VERCEL_DEPLOYMENT_ID) {
    return;
  }
  // V2: Only the combined flow handler needs queue triggers.
  // The separate step route was removed.
  for (const { file, config } of [
    {
      file: '.vercel/output/functions/.well-known/workflow/v1/flow.func/.vc-config.json',
      config: {
        maxDuration: 'max',
        triggers: [getWorkflowQueueTrigger()],
      },
    },
  ]) {
    const funcDir = path.dirname(file);
    if (!fs.existsSync(funcDir)) {
      continue;
    }
    // Un-symlink these as they can't be shared due to different
    // triggers config
    const sourceFuncDir = path.join(
      funcDir.replace(/\.func$/, ''),
      '__data.json.func'
    );
    const toCopy = fs.readdirSync(funcDir);
    fs.removeSync(funcDir);
    fs.mkdirSync(funcDir, { recursive: true });

    for (const item of toCopy) {
      fs.copySync(path.join(sourceFuncDir, item), path.join(funcDir, item));
    }

    // Update .vc-config.json with the triggers config. The deprecated
    // `experimentalTriggers` is dropped, since Vercel rejects a function
    // that sets both.
    const { experimentalTriggers: _, ...existingConfig } = JSON.parse(
      fs.readFileSync(file, 'utf8')
    );
    fs.writeFileSync(
      file,
      JSON.stringify({
        ...existingConfig,
        ...config,
      })
    );

    // The source function may be a shared catchall. It must not keep stale
    // workflow queue triggers after the dedicated function is copied out.
    stripWorkflowQueueTriggers(path.join(sourceFuncDir, '.vc-config.json'));
  }
});

export { workflowPlugin } from './plugin.js';
