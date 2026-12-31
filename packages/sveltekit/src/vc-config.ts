import { basename, dirname, join } from 'node:path';
import {
  getWorkflowQueueTrigger,
  WORKFLOW_QUEUE_TRIGGER,
} from '@workflow/builders';
import fs from 'fs-extra';
import type { Plugin } from 'vite';

const WORKFLOW_QUEUE_TOPICS = new Set([WORKFLOW_QUEUE_TRIGGER.topic]);

function isWorkflowQueueTrigger(trigger: unknown) {
  if (typeof trigger !== 'object' || trigger === null) {
    return false;
  }

  const topic = (trigger as { topic?: unknown }).topic;
  return typeof topic === 'string' && WORKFLOW_QUEUE_TOPICS.has(topic);
}

export function stripWorkflowQueueTriggersFromConfig<
  TConfig extends Record<string, unknown>,
>(existingConfig: TConfig): TConfig {
  const experimentalTriggers = existingConfig.experimentalTriggers;
  if (!Array.isArray(experimentalTriggers)) {
    return existingConfig;
  }

  const filteredTriggers = experimentalTriggers.filter(
    (trigger) => !isWorkflowQueueTrigger(trigger)
  );
  if (filteredTriggers.length === experimentalTriggers.length) {
    return existingConfig;
  }

  const nextConfig: Record<string, unknown> = { ...existingConfig };
  if (filteredTriggers.length > 0) {
    nextConfig.experimentalTriggers = filteredTriggers;
  } else {
    delete nextConfig.experimentalTriggers;
  }

  return nextConfig as TConfig;
}

export function stripWorkflowQueueTriggers(file: string) {
  if (!fs.existsSync(file)) {
    return;
  }

  const existingConfig = JSON.parse(fs.readFileSync(file, 'utf8'));
  const nextConfig = stripWorkflowQueueTriggersFromConfig(existingConfig);
  if (nextConfig === existingConfig) {
    return;
  }

  fs.writeFileSync(file, JSON.stringify(nextConfig));
}

export function vercelOutputPlugin(workingDir: string) {
  const functions = join(workingDir, '.vercel/output/functions');
  const flow = join(functions, '.well-known/workflow/v1/flow');
  const dir = `${flow}.func`;
  const file = join(dir, '.vc-config.json');
  // other adapters can leave stale vercel output in place
  let previous = fs.statSync(file, { throwIfNoEntry: false });

  async function configureWorkflowFunction() {
    const current = fs.statSync(file, { throwIfNoEntry: false });
    if (
      !current ||
      (current.ino === previous?.ino && current.ctimeMs === previous.ctimeMs)
    ) {
      return;
    }

    const config = fs.readJsonSync(file);
    if (fs.lstatSync(dir).isSymbolicLink()) {
      const source = fs.realpathSync(dir);
      fs.unlinkSync(dir);
      // split gives this route exclusive use of the numbered bundle
      if (
        dirname(source) === join(fs.realpathSync(functions), '![-]') &&
        /^\d+\.func$/.test(basename(source))
      ) {
        await fs.rename(source, dir);
      } else {
        // other routes may still use the catchall
        await fs.copy(source, dir);
        stripWorkflowQueueTriggers(join(source, '.vc-config.json'));
      }
    }
    const data = join(flow, '__data.json.func');
    if (fs.lstatSync(data, { throwIfNoEntry: false })?.isSymbolicLink()) {
      fs.unlinkSync(data);
    }
    fs.writeJsonSync(file, {
      ...config,
      maxDuration: 'max',
      experimentalTriggers: [getWorkflowQueueTrigger()],
    });
    previous = fs.statSync(file);
  }

  return {
    name: 'workflow:sveltekit-vercel',
    apply: 'build',
    enforce: 'post',
    // kit 2 runs the adapter in closeBundle for the server build
    closeBundle: {
      order: 'post',
      sequential: true,
      handler: configureWorkflowFunction,
    },
    // kit 3 runs the adapter in buildApp after bundles close
    buildApp: {
      order: 'post',
      handler: configureWorkflowFunction,
    },
  } satisfies Plugin;
}
