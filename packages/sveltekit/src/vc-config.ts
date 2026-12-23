import { WORKFLOW_QUEUE_TRIGGER } from '@workflow/builders';
import fs from 'fs-extra';

const WORKFLOW_QUEUE_TOPICS = new Set([WORKFLOW_QUEUE_TRIGGER.topic]);

function isWorkflowQueueTrigger(trigger: unknown) {
  if (typeof trigger !== 'object' || trigger === null) {
    return false;
  }

  const topic = (trigger as { topic?: unknown }).topic;
  return typeof topic === 'string' && WORKFLOW_QUEUE_TOPICS.has(topic);
}

const TRIGGER_FIELDS = ['triggers', 'experimentalTriggers'] as const;

export function stripWorkflowQueueTriggersFromConfig<
  TConfig extends Record<string, unknown>,
>(existingConfig: TConfig): TConfig {
  let nextConfig: Record<string, unknown> | undefined;

  for (const field of TRIGGER_FIELDS) {
    const triggers = existingConfig[field];
    if (!Array.isArray(triggers)) {
      continue;
    }

    const filteredTriggers = triggers.filter(
      (trigger) => !isWorkflowQueueTrigger(trigger)
    );
    if (filteredTriggers.length === triggers.length) {
      continue;
    }

    nextConfig ??= { ...existingConfig };
    if (filteredTriggers.length > 0) {
      nextConfig[field] = filteredTriggers;
    } else {
      delete nextConfig[field];
    }
  }

  return (nextConfig ?? existingConfig) as TConfig;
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
