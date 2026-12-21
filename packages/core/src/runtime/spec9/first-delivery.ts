// Reference implementation for the TypeScript engine. The Rust host binds
// these two pure planning calls to Core, before any guest VM is selected.
import { TURBO_FIRST_DELIVERY_MAX_AGE_MS } from '../constants.js';

export interface DeliveryFacts {
  turbo?: boolean;
  canProject: boolean;
  hasInput: boolean;
  startHook: boolean;
  prefetched: boolean;
  attempt: number;
  deliveryCount?: number;
  ageMs?: number;
  recovering: boolean;
  step: boolean;
  hook: boolean;
  timer: boolean;
  optimisticDisabled: boolean;
}

export function planStart(facts: DeliveryFacts) {
  const ageAdmitted =
    facts.ageMs === undefined || facts.ageMs <= TURBO_FIRST_DELIVERY_MAX_AGE_MS;
  const first =
    facts.hasInput &&
    facts.attempt === 1 &&
    (facts.deliveryCount ?? 1) === 1 &&
    !facts.recovering &&
    ageAdmitted &&
    !facts.step &&
    !facts.hook &&
    !facts.timer;
  const eligible = first && facts.canProject && facts.turbo !== false;
  const start =
    eligible && !facts.startHook
      ? 'overlap'
      : eligible && facts.startHook && !facts.prefetched
        ? 'admitHook'
        : 'load';
  return {
    start,
    projectedStartSlot: start === 'overlap' ? 2 : null,
    ageAdmitted,
    optimistic: start === 'overlap' && !facts.optimisticDisabled,
    firstPrefix: first && !facts.startHook,
  };
}

export interface BoundaryFacts {
  optimistic: boolean;
  optimisticDisabled: boolean;
  exposed: boolean;
  mayInline: boolean;
  steps: number;
  inline: number;
  inlineReplaySafe: boolean;
  failures: number;
  waits: number;
  batchAvailable: boolean;
}

export function planInline(facts: BoundaryFacts) {
  const optimistic =
    facts.optimistic && !facts.optimisticDisabled && !facts.exposed;
  const eligible =
    !facts.optimisticDisabled &&
    facts.mayInline &&
    facts.inline > 0 &&
    facts.inline <= facts.steps &&
    facts.inlineReplaySafe &&
    facts.failures === 0 &&
    facts.waits === 0;
  const allInline = facts.inline === facts.steps;
  const creation =
    eligible && allInline && facts.batchAvailable
      ? 'batch'
      : !eligible || !optimistic
        ? 'await'
        : allInline
          ? 'optimistic'
          : 'fanOut';
  return { optimistic, creation };
}
