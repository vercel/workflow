import { WORKFLOW_QUEUE_TRIGGER } from '@workflow/builders';
import { describe, expect, it } from 'vitest';

import { stripWorkflowQueueTriggersFromConfig } from './vc-config.js';

const unrelatedTrigger = {
  type: 'queue/v2beta',
  topic: 'user-topic',
  consumer: 'default',
};

describe.each([
  'triggers',
  'experimentalTriggers',
])('stripWorkflowQueueTriggersFromConfig with %s', (field) => {
  it('removes workflow queue triggers while preserving unrelated triggers', () => {
    expect(
      stripWorkflowQueueTriggersFromConfig({
        runtime: 'nodejs',
        [field]: [WORKFLOW_QUEUE_TRIGGER, unrelatedTrigger],
      })
    ).toEqual({
      runtime: 'nodejs',
      [field]: [unrelatedTrigger],
    });
  });

  it('deletes the field when only workflow triggers remain', () => {
    expect(
      stripWorkflowQueueTriggersFromConfig({
        runtime: 'nodejs',
        [field]: [WORKFLOW_QUEUE_TRIGGER],
      })
    ).toEqual({
      runtime: 'nodejs',
    });
  });

  it('leaves configs without workflow triggers unchanged', () => {
    const config = { runtime: 'nodejs', [field]: [unrelatedTrigger] };

    expect(stripWorkflowQueueTriggersFromConfig(config)).toBe(config);
  });
});
