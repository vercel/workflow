import { AsyncLocalStorage } from 'node:async_hooks';
import type { Span } from '@opentelemetry/api';
import type { HookConflictError } from '@workflow/errors';
import { globalSingleton } from '@workflow/utils';
import type { EventResult } from '@workflow/world';
import { getStepFunction } from '../private.js';

export type InlineStartAdmission = Pick<EventResult, 'run'> | HookConflictError;

/** Per-held-delivery state, shared without loading the delivery implementation. */
interface InlineDeliveryContext {
  startedAt: number;
  span?: Span;
  sendStartedAt?: number;
  firstStepNoted?: boolean;
  /** Sticky across codec/VM error wrapping; never inferred from a guest error. */
  missingStep?: string;
  startAdmission?: {
    runId: string;
    report: (result: InlineStartAdmission) => void;
  };
}

export const inlineDeliveryStorage = globalSingleton(
  '@workflow/core//inlineDeliveryStorage',
  1,
  () => ({ storage: new AsyncLocalStorage<InlineDeliveryContext>() })
).storage;

export function currentInlineDelivery(): InlineDeliveryContext | undefined {
  return inlineDeliveryStorage.getStore();
}

/** Share a definitive admission result with the caller of this held start. */
export function reportInlineStartAdmission(
  runId: string,
  result: InlineStartAdmission
): void {
  const admission = currentInlineDelivery()?.startAdmission;
  if (admission?.runId === runId) admission.report(result);
}

export function needsInlineHandoff(): boolean {
  return currentInlineDelivery()?.missingStep !== undefined;
}

/**
 * Check existing serialization/scheduling boundaries, before claiming a step.
 * A calling route can lack a callback carried in a payload even when it has
 * every statically referenced step. The full flow route decides whether that
 * registration is truly missing. See inline-delivery.md.
 */
export function noteInlineStepReference(stepId: string): void {
  const context = currentInlineDelivery();
  if (context && !getStepFunction(stepId)) context.missingStep ??= stepId;
}

export function requireInlineStep(stepId?: string): void {
  const context = currentInlineDelivery();
  if (!context) return;
  if (stepId !== undefined) noteInlineStepReference(stepId);
  if (context.missingStep !== undefined) {
    throw new Error('Inline delivery requires the full workflow route');
  }
}
