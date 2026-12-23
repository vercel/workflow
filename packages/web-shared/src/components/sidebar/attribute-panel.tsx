'use client';

import { parseStepName, parseWorkflowName } from '@workflow/utils/parse-name';
import type { Event, Hook, Step, WorkflowRun } from '@workflow/world';
import type { ModelMessage } from 'ai';
import { format } from 'date-fns';
import type { KeyboardEvent, ReactNode } from 'react';
import { useCallback, useContext, useMemo, useRef, useState } from 'react';
import { cn } from '../../lib/cn';
import { isEncryptedMarker, isExpiredMarker } from '../../lib/hydration';
import {
  extractConversation,
  formatDurationPrecise,
  isDoStreamStep,
} from '../../lib/utils';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleRoot,
  CollapsibleTrigger,
} from '../ui/collapsible';
import { ContextCardProvider } from '../ui/context-card';
import {
  DecryptClickContext,
  RunClickContext,
  StreamClickContext,
} from '../ui/data-inspector';
import { ErrorCard } from '../ui/error-card';
import { ErrorStackBlock, isStructuredError } from '../ui/error-stack-block';
import { Skeleton } from '../ui/skeleton';
import { Spinner } from '../ui/spinner';
import { TimestampTooltip } from '../ui/timestamp-tooltip';
import {
  DetailMonoKeyValueRow,
  RunAttributesCard,
  RunMetadataCard,
} from './attributes-block';
import { ConversationView } from './conversation-view';
import { CopyableDataBlock, EncryptedDataBlock } from './copyable-data-block';

/**
 * Tab button for conversation/JSON toggle
 */
function TabButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      tabIndex={active ? 0 : -1}
      onClick={onClick}
      className={cn(
        'px-3 py-1.5 text-[11px] font-medium transition-colors -mb-px cursor-pointer rounded-none border-0 border-b-2 bg-transparent shadow-none outline-none',
        active
          ? 'border-blue-600 text-gray-1000'
          : 'border-transparent text-gray-600'
      )}
    >
      {children}
    </button>
  );
}

/**
 * Shared tabbed container with accessible ARIA roles and keyboard navigation.
 * Used by ConversationWithTabs for the conversation/JSON toggle.
 */
function TabbedContainer<T extends string>({
  tabs,
  activeTab,
  onTabChange,
  ariaLabel,
  children,
}: {
  tabs: { id: T; label: string }[];
  activeTab: T;
  onTabChange: (tab: T) => void;
  ariaLabel: string;
  children: ReactNode;
}) {
  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
      event.preventDefault();
      const currentIndex = tabs.findIndex((t) => t.id === activeTab);
      const nextIndex =
        event.key === 'ArrowRight'
          ? (currentIndex + 1) % tabs.length
          : (currentIndex - 1 + tabs.length) % tabs.length;
      onTabChange(tabs[nextIndex].id);
    },
    [tabs, activeTab, onTabChange]
  );

  return (
    <div className="rounded-md border border-gray-300">
      <div
        className="flex gap-1 border-b border-gray-300"
        role="tablist"
        aria-label={ariaLabel}
        onKeyDown={handleKeyDown}
      >
        {tabs.map((tab) => (
          <TabButton
            key={tab.id}
            active={activeTab === tab.id}
            onClick={() => onTabChange(tab.id)}
          >
            {tab.label}
          </TabButton>
        ))}
      </div>

      <div role="tabpanel">{children}</div>
    </div>
  );
}

const conversationTabs = [
  { id: 'conversation' as const, label: 'Conversation' },
  { id: 'json' as const, label: 'Raw JSON' },
];

/**
 * Tabbed view for conversation and raw JSON
 */
function ConversationWithTabs({
  conversation,
  args,
  defaultOpen,
  onOpenChange,
}: {
  conversation: ModelMessage[];
  args: unknown[];
  defaultOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const [activeTab, setActiveTab] = useState<'conversation' | 'json'>(
    'conversation'
  );

  return (
    <Collapsible
      label="Input"
      defaultOpen={defaultOpen}
      onOpenChange={onOpenChange}
    >
      <TabbedContainer
        tabs={conversationTabs}
        activeTab={activeTab}
        onTabChange={setActiveTab}
        ariaLabel="Conversation view"
      >
        {activeTab === 'conversation' ? (
          <ConversationView messages={conversation} />
        ) : (
          <div className="p-3">
            {Array.isArray(args)
              ? args.map((v, i) => (
                  <div className="mt-2 first:mt-0" key={i}>
                    {JsonBlock(v)}
                  </div>
                ))
              : JsonBlock(args)}
          </div>
        )}
      </TabbedContainer>
    </Collapsible>
  );
}

/**
 * Placeholder for a field whose data is still encrypted.
 */
function EncryptedFieldBlock() {
  return <EncryptedDataBlock />;
}

/**
 * Inline display for an expired field: flat label indicating data is no longer available.
 */
function ExpiredFieldBlock() {
  return (
    <div className="flex items-center gap-1.5 rounded-md border border-gray-300 bg-gray-100 px-3 py-2 text-label-12 text-gray-700">
      <span className="font-medium">Data expired</span>
    </div>
  );
}

function JsonBlock(value: unknown) {
  return <CopyableDataBlock data={value} />;
}

const hasDisplayContent = (value: unknown): boolean => {
  if (value == null) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return true;
};

type AttributeKey =
  | keyof Step
  | keyof WorkflowRun
  | keyof Hook
  | keyof Event
  | 'occurredAt'
  | 'moduleSpecifier'
  | 'eventData'
  | 'resumeAt'
  | 'expiredAt'
  | 'workflowCoreVersion'
  | 'workflowVm'
  | 'receivedCount'
  | 'lastReceivedAt'
  | 'disposedAt'
  | 'isSystem'
  | 'errorCode'
  // Rate limit span fields
  | 'rateId'
  | 'key'
  | 'limit'
  | 'periodMs'
  | 'burst'
  | 'acquireAt'
  | 'expiresAt'
  | 'lateWakes'
  | 'reason'
  // Lock span fields (`key` and `reason` are shared with rate limits)
  | 'lockId'
  | 'outcome'
  | 'concurrency'
  | 'leaseTtlMs'
  | 'priority'
  | 'fencingToken'
  | 'maxConcurrency'
  | 'released'
  | 'leaseExpired'
  | 'acquiredAt'
  | 'retryAt'
  | 'leaseExpiresAt'
  | 'releasedAt'
  // Analytics-only provenance (AnalyticsEvent / AnalyticsStep), not on Event.
  | 'computeInstanceId'
  // Analytics-only, and event-grained: only AnalyticsEvent carries it. The key
  // is `vercelId` because that is the name the backend stores the SDK's
  // `requestId` under; AnalyticsEvent's sibling `requestId` column is never
  // written, so reading that one would always be empty.
  | 'vercelId';

const attributeOrder: AttributeKey[] = [
  'workflowName',
  'moduleSpecifier',
  'stepName',
  'status',
  'stepId',
  'hookId',
  'rateId',
  'lockId',
  'key',
  'outcome',
  'limit',
  'periodMs',
  'burst',
  'lateWakes',
  'concurrency',
  'leaseTtlMs',
  'priority',
  'fencingToken',
  'released',
  'leaseExpired',
  'reason',
  'maxConcurrency',
  'eventId',
  'runId',
  'attempt',
  'token',
  'tokenRetentionUntil',
  'startHook',
  'claimedFrom',
  'isWebhook',
  'isSystem',
  'receivedCount',
  'lastReceivedAt',
  'disposedAt',
  'correlationId',
  'eventType',
  'deploymentId',
  'vercelId',
  'computeInstanceId',
  'specVersion',
  'workflowCoreVersion',
  'workflowVm',
  'ownerId',
  'projectId',
  'environment',
  'executionContext',
  'occurredAt',
  'createdAt',
  'startedAt',
  'updatedAt',
  'acquiredAt',
  'leaseExpiresAt',
  'releasedAt',
  'completedAt',
  'expiredAt',
  'retryAfter',
  'retryAt',
  'errorCode',
  'error',
  'metadata',
  'eventData',
  'input',
  'output',
  'dynamicWorkflowCode',
  'attributes',
  'resumeAt',
  'acquireAt',
  'expiresAt',
];

/**
 * Rank of an attribute in {@link attributeOrder}. Keys absent from that list
 * sort after every listed one rather than before them: `indexOf` reports a
 * miss as `-1`, which is truthy, so a `|| 0` fallback never fires.
 */
const attributeOrderIndex = (attribute: string): number => {
  const index = attributeOrder.indexOf(attribute as AttributeKey);
  return index === -1 ? attributeOrder.length : index;
};

const sortByAttributeOrder = (a: string, b: string): number =>
  attributeOrderIndex(a) - attributeOrderIndex(b);

/**
 * Display names for attributes that should render differently from their key.
 */
const attributeDisplayNames: Partial<Record<AttributeKey, string>> = {
  moduleSpecifier: 'Module',
  workflowName: 'Workflow Name',
  stepName: 'Step Name',
  stepId: 'Step ID',
  hookId: 'Hook ID',
  rateId: 'Rate Limit ID',
  key: 'Key',
  limit: 'Limit',
  periodMs: 'Period',
  burst: 'Burst',
  lateWakes: 'Late Wakes',
  reason: 'Failure Reason',
  lockId: 'Lock ID',
  outcome: 'Outcome',
  concurrency: 'Concurrency',
  leaseTtlMs: 'Lease',
  priority: 'Priority',
  fencingToken: 'Fencing Token',
  maxConcurrency: 'Max Concurrency',
  released: 'Held Until Release',
  leaseExpired: 'Lease Expired',
  acquiredAt: 'Acquired',
  retryAt: 'Retry At',
  leaseExpiresAt: 'Lease Expires',
  releasedAt: 'Released',
  attempt: 'Attempts',
  eventId: 'Event ID',
  runId: 'Run ID',
  token: 'Token',
  tokenRetentionUntil: 'Minimum Retention Until',
  startHook: 'Start Hook Token',
  claimedFrom: 'Token Taken From Run',
  eventType: 'Event Type',
  errorCode: 'Error Code',
  correlationId: 'Correlation ID',
  deploymentId: 'Deployment ID',
  vercelId: 'Request ID',
  computeInstanceId: 'Compute Instance ID',
  specVersion: 'Spec Version',
  workflowCoreVersion: '@workflow/core version',
  workflowVm: 'Workflow VM',
  occurredAt: 'Occurred',
  createdAt: 'Created',
  startedAt: 'Started',
  updatedAt: 'Updated',
  completedAt: 'Completed',
  expiredAt: 'Expired',
  retryAfter: 'Retry After',
  resumeAt: 'Resume',
  acquireAt: 'Acquire At',
  expiresAt: 'Expires At',
  lastReceivedAt: 'Last Received',
  disposedAt: 'Disposed',
  receivedCount: 'Times Resolved',
  dynamicWorkflowCode: 'Workflow Code',
};

/**
 * Get the display name for an attribute key.
 */
const getAttributeDisplayName = (attribute: string): string => {
  return attributeDisplayNames[attribute as AttributeKey] ?? attribute;
};

const getModuleSpecifierFromName = (value: unknown): string => {
  const raw = String(value);
  const parsedStep = parseStepName(raw);
  if (parsedStep) {
    return parsedStep.moduleSpecifier;
  }
  const parsedWorkflow = parseWorkflowName(raw);
  if (parsedWorkflow) {
    return parsedWorkflow.moduleSpecifier;
  }
  return raw;
};

const parseDateValue = (value: unknown): Date | null => {
  if (value == null) {
    return null;
  }
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value;
  }
  if (typeof value === 'string' && value.trim().length === 0) {
    return null;
  }

  const date =
    typeof value === 'number' ? new Date(value) : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date;
};

const formatLocalMillisecondTime = (date: Date): string =>
  format(date, 'MMM dd HH:mm:ss.SS OO').toUpperCase();

export const localMillisecondTime = (value: unknown): string => {
  const date = parseDateValue(value);
  if (!date) {
    return '-';
  }

  return formatLocalMillisecondTime(date);
};

const localMillisecondTimeOrNull = (value: unknown): string | null => {
  const date = parseDateValue(value);
  if (!date) {
    return null;
  }
  return formatLocalMillisecondTime(date);
};

const timestampWithTooltipOrNull = (value: unknown): ReactNode | null => {
  const date = parseDateValue(value);
  if (!date) return null;
  return (
    <TimestampTooltip date={date}>
      <span>{formatLocalMillisecondTime(date)}</span>
    </TimestampTooltip>
  );
};

/**
 * Renders an opaque provenance id. The analytics read contract types these as
 * nullable, and only a `null` return is filtered out of the panel, so a bare
 * `String()` would surface the literal text "null" as the value.
 */
const opaqueIdOrNull = (value: unknown): string | null =>
  hasDisplayContent(value) ? String(value) : null;

interface DisplayContext {
  stepName?: string;
  sectionOpen?: boolean;
  onSectionOpenChange?: (open: boolean) => void;
}

const attributeToDisplayFn: Record<
  AttributeKey,
  (value: unknown, context?: DisplayContext) => null | string | ReactNode
> = {
  // Names that need pretty-printing
  workflowName: (_value: unknown) => null,
  moduleSpecifier: (value: unknown) => getModuleSpecifierFromName(value),
  stepName: (_value: unknown) => null,
  // IDs
  runId: (_value: unknown) => null,
  stepId: (value: unknown) => String(value),
  hookId: (value: unknown) => String(value),
  rateId: (value: unknown) => String(value),
  eventId: (value: unknown) => String(value),
  // Rate limit details
  key: (value: unknown) => (hasDisplayContent(value) ? String(value) : null),
  limit: (value: unknown) => (typeof value === 'number' ? String(value) : null),
  periodMs: (value: unknown) =>
    typeof value === 'number' ? formatDurationPrecise(value) : null,
  burst: (value: unknown) => (typeof value === 'number' ? String(value) : null),
  lateWakes: (value: unknown) =>
    typeof value === 'number' && value > 0 ? String(value) : null,
  reason: (value: unknown) => (hasDisplayContent(value) ? String(value) : null),
  // Lock details
  lockId: (value: unknown) => String(value),
  outcome: (value: unknown) =>
    hasDisplayContent(value) ? String(value) : null,
  concurrency: (value: unknown) =>
    typeof value === 'number' ? String(value) : null,
  leaseTtlMs: (value: unknown) =>
    typeof value === 'number' ? formatDurationPrecise(value) : null,
  // A head start in the key's queue, in seconds; 0 (the default) is not shown.
  priority: (value: unknown) =>
    typeof value === 'number' && value !== 0 ? `${value} s` : null,
  fencingToken: (value: unknown) =>
    typeof value === 'number' ? String(value) : null,
  maxConcurrency: (value: unknown) =>
    typeof value === 'number' ? String(value) : null,
  released: (value: unknown) =>
    typeof value === 'boolean' ? (value ? 'Yes' : 'No') : null,
  leaseExpired: (value: unknown) =>
    typeof value === 'boolean' ? (value ? 'Yes' : 'No') : null,
  acquiredAt: timestampWithTooltipOrNull,
  retryAt: timestampWithTooltipOrNull,
  leaseExpiresAt: timestampWithTooltipOrNull,
  releasedAt: timestampWithTooltipOrNull,
  // Run/step details
  status: (_value: unknown) => null,
  attempt: (value: unknown) => String(value),
  // Hook details
  token: (value: unknown) => String(value),
  tokenRetentionUntil: timestampWithTooltipOrNull,
  // A force-claimed hook (`experimental_force`): the run whose token it took.
  claimedFrom: (value: unknown) => {
    const from = value as { runId?: unknown } | undefined;
    return typeof from?.runId === 'string' ? from.runId : null;
  },
  isWebhook: (value: unknown) => String(value),
  isSystem: (value: unknown) => String(value),
  receivedCount: (value: unknown) => String(value),
  lastReceivedAt: localMillisecondTimeOrNull,
  disposedAt: localMillisecondTimeOrNull,
  // Internal resume plumbing, not surfaced in the UI
  resumeContext: (_value: unknown) => null,
  resumeId: (_value: unknown) => null,
  resumeCapabilities: (_value: unknown) => null,
  // Replay ordering of a run-ahead write, not surfaced in the UI
  consumedThrough: (_value: unknown) => null,
  // Event details
  eventType: (value: unknown) => String(value),
  correlationId: (value: unknown) => String(value),
  // Project details
  deploymentId: (value: unknown) => String(value),
  vercelId: opaqueIdOrNull,
  computeInstanceId: opaqueIdOrNull,
  specVersion: (value: unknown) => String(value),
  workflowCoreVersion: (value: unknown) => String(value),
  // Only present when the run's executionContext recorded an engine.
  workflowVm: (value: unknown) =>
    typeof value === 'string' && value.length > 0 ? value : null,
  // Tenancy (we don't show these)
  ownerId: (_value: unknown) => null,
  projectId: (_value: unknown) => null,
  environment: (_value: unknown) => null,
  executionContext: (_value: unknown) => null,
  // Attributes: string-string metadata attached to the run.
  // Rendered as key-value rows in its own collapsible section;
  // if empty/missing, hidden by the hasDisplayContent gate.
  attributes: (value: unknown) => {
    if (!hasDisplayContent(value)) return null;
    return <RunAttributesCard attributes={value as Record<string, string>} />;
  },
  // Dates: wrapped with TimestampTooltip showing UTC/local + relative time
  occurredAt: timestampWithTooltipOrNull,
  createdAt: timestampWithTooltipOrNull,
  startedAt: timestampWithTooltipOrNull,
  updatedAt: (_value: unknown) => null,
  completedAt: timestampWithTooltipOrNull,
  expiredAt: (_value: unknown) => null,
  retryAfter: timestampWithTooltipOrNull,
  resumeAt: timestampWithTooltipOrNull,
  acquireAt: timestampWithTooltipOrNull,
  expiresAt: timestampWithTooltipOrNull,
  // Resolved attributes, won't actually use this function
  metadata: (value: unknown) => {
    if (!hasDisplayContent(value)) return null;
    if (isEncryptedMarker(value)) {
      return (
        <Collapsible label="Metadata">
          <EncryptedDataBlock />
        </Collapsible>
      );
    }
    if (isExpiredMarker(value)) {
      return (
        <Collapsible label="Metadata">
          <ExpiredFieldBlock />
        </Collapsible>
      );
    }
    return <RunMetadataCard metadata={value} />;
  },
  input: (value: unknown, context?: DisplayContext) => {
    if (isEncryptedMarker(value)) {
      return (
        <Collapsible
          label="Input"
          defaultOpen={context?.sectionOpen}
          onOpenChange={context?.onSectionOpenChange}
        >
          <EncryptedFieldBlock />
        </Collapsible>
      );
    }
    if (isExpiredMarker(value)) return <ExpiredFieldBlock />;
    // Check if input has args + closure vars structure
    if (value && typeof value === 'object' && 'args' in value) {
      const { args, closureVars, thisVal } = value as {
        args: unknown[];
        closureVars?: Record<string, unknown>;
        thisVal?: unknown;
      };
      const hasClosureVars = hasDisplayContent(closureVars);
      const hasThisVal = hasDisplayContent(thisVal);
      const hasArgs = hasDisplayContent(args);

      // Check if this is a doStreamStep - show conversation view with tabs
      if (context?.stepName && isDoStreamStep(context.stepName)) {
        const conversation = extractConversation(args);
        if (conversation && conversation.length > 0) {
          return (
            <>
              <ConversationWithTabs
                conversation={conversation}
                args={args}
                defaultOpen={context?.sectionOpen}
                onOpenChange={context?.onSectionOpenChange}
              />
              {hasClosureVars && (
                <Collapsible label="Closure Variables">
                  {JsonBlock(closureVars)}
                </Collapsible>
              )}
              {hasThisVal && (
                <Collapsible label="This Value">
                  {JsonBlock(thisVal)}
                </Collapsible>
              )}
            </>
          );
        }
      }

      // Don't render an empty "Input (0 arguments)" card when no input exists.
      if (!hasArgs && !hasClosureVars && !hasThisVal) {
        return <Collapsible label="Input (no data)" disabled />;
      }

      return (
        <>
          <Collapsible
            label="Input"
            defaultOpen={context?.sectionOpen}
            onOpenChange={context?.onSectionOpenChange}
          >
            {Array.isArray(args)
              ? args.map((v, i) => (
                  <div className="mt-2 first:mt-0" key={i}>
                    {JsonBlock(v)}
                  </div>
                ))
              : JsonBlock(args)}
          </Collapsible>
          {hasClosureVars && (
            <Collapsible label="Closure Variables">
              {JsonBlock(closureVars)}
            </Collapsible>
          )}
          {hasThisVal && (
            <Collapsible label="Context">{JsonBlock(thisVal)}</Collapsible>
          )}
        </>
      );
    }

    // Fallback: treat as plain array or object
    if (!hasDisplayContent(value)) {
      return <Collapsible label="Input (no data)" disabled />;
    }
    return (
      <Collapsible
        label="Input"
        defaultOpen={context?.sectionOpen}
        onOpenChange={context?.onSectionOpenChange}
      >
        {Array.isArray(value)
          ? value.map((v, i) => (
              <div className="mt-2 first:mt-0" key={i}>
                {JsonBlock(v)}
              </div>
            ))
          : JsonBlock(value)}
      </Collapsible>
    );
  },
  output: (value: unknown, context?: DisplayContext) => {
    if (isEncryptedMarker(value)) {
      return (
        <Collapsible
          label="Output"
          defaultOpen={context?.sectionOpen}
          onOpenChange={context?.onSectionOpenChange}
        >
          <EncryptedFieldBlock />
        </Collapsible>
      );
    }
    if (!hasDisplayContent(value)) return null;
    if (isExpiredMarker(value)) return <ExpiredFieldBlock />;
    return (
      <Collapsible
        label="Output"
        defaultOpen={context?.sectionOpen}
        onOpenChange={context?.onSectionOpenChange}
      >
        {JsonBlock(value)}
      </Collapsible>
    );
  },
  error: (value: unknown) => {
    if (isEncryptedMarker(value)) {
      return (
        <Collapsible label="Error" defaultOpen>
          <EncryptedFieldBlock />
        </Collapsible>
      );
    }
    if (isExpiredMarker(value)) return <ExpiredFieldBlock />;
    if (!hasDisplayContent(value)) return null;

    // Structured workflow errors may be persisted as either `{ message }` or
    // `{ message, stack }`. Render both with the dedicated error block.
    if (isStructuredError(value)) {
      return (
        <Collapsible label="Error" defaultOpen>
          <ErrorStackBlock value={value} />
        </Collapsible>
      );
    }

    return (
      <Collapsible label="Error" defaultOpen>
        {JsonBlock(value)}
      </Collapsible>
    );
  },
  eventData: (value: unknown) => {
    if (isEncryptedMarker(value)) {
      return (
        <Collapsible label="Event Data" defaultOpen>
          <EncryptedFieldBlock />
        </Collapsible>
      );
    }
    if (isExpiredMarker(value)) return <ExpiredFieldBlock />;
    if (!hasDisplayContent(value)) return null;
    return (
      <Collapsible label="Event Data" defaultOpen>
        {JsonBlock(value)}
      </Collapsible>
    );
  },
  errorCode: (value: unknown) => {
    if (typeof value !== 'string' || value.length === 0) return null;
    return String(value);
  },
  // Internal encryption plumbing: the run's X25519 public key, used by
  // cross-run writers to seal payloads to this run. Not actionable for users
  // and not secret, so hidden rather than rendered as 44 opaque base64 chars.
  encryptionPublicKey: (_value: unknown) => null,
  // The token of the Hook `start({ hook })` created: the run's idempotency key.
  startHook: (value: unknown) => {
    const token = (value as { token?: unknown } | undefined)?.token;
    return typeof token === 'string' && token.length > 0 ? token : null;
  },
  // A dynamic run's own workflow code — the code the run actually executed,
  // which for these runs exists nowhere in the deployment's source. Shown as
  // its own collapsed section: it is the most useful thing on a dynamic run's
  // detail view, and irrelevant (absent) on every other run.
  //
  // Follows the same locked-by-default treatment as input/output: generated
  // orchestration names internal step ids, prompts and business rules, so the
  // decrypt flow is the gate on reading it.
  dynamicWorkflowCode: (value: unknown, context?: DisplayContext) => {
    if (isEncryptedMarker(value)) {
      return (
        <Collapsible
          label="Workflow Code"
          defaultOpen={context?.sectionOpen}
          onOpenChange={context?.onSectionOpenChange}
        >
          <EncryptedFieldBlock />
        </Collapsible>
      );
    }
    if (isExpiredMarker(value)) return <ExpiredFieldBlock />;
    if (typeof value !== 'string' || value.trim().length === 0) return null;
    return (
      <Collapsible
        label="Workflow Code"
        defaultOpen={context?.sectionOpen}
        onOpenChange={context?.onSectionOpenChange}
      >
        <CopyableDataBlock data={value} />
      </Collapsible>
    );
  },
};

const resolvableAttributes = [
  'input',
  'output',
  'error',
  'metadata',
  'attributes',
  'eventData',
  'dynamicWorkflowCode',
];

// Attributes whose displayFn renders its own section header via Collapsible,
// so the outer AttributeBlock should not duplicate the label.
const selfHeaderedAttributes = new Set([
  'input',
  'output',
  'error',
  'metadata',
  'attributes',
  'eventData',
  'dynamicWorkflowCode',
]);

const ExpiredDataMessage = () => (
  <div className="text-label-12 rounded-md border border-gray-300 bg-gray-100 p-4 my-2 text-gray-700">
    <span>The data for this run has expired and is no longer available.</span>
  </div>
);

const copyableBasicAttributes = new Set<AttributeKey>([
  'stepId',
  'hookId',
  'rateId',
  'lockId',
  'key',
  'eventId',
  'deploymentId',
  'vercelId',
  'computeInstanceId',
  'moduleSpecifier',
  'token',
]);

const loadingSectionLabels: Partial<Record<AttributeKey, string>> = {
  input: 'Input',
  output: 'Output',
  eventData: 'Event Data',
  dynamicWorkflowCode: 'Workflow Code',
};

const AttributeBlock = ({
  attribute,
  value,
  isLoading,
  inline = false,
  context,
}: {
  attribute: string;
  value: unknown;
  isLoading?: boolean;
  inline?: boolean;
  context?: DisplayContext;
}) => {
  const decryptCtx = useContext(DecryptClickContext);
  const sectionOpenRef = useRef(false);
  const handleSectionOpenChange = useCallback((open: boolean) => {
    sectionOpenRef.current = open;
  }, []);
  const label = loadingSectionLabels[attribute as AttributeKey];
  if (isLoading && label && !hasDisplayContent(value)) {
    if (decryptCtx?.hasEncryptedData) {
      return (
        <Collapsible
          label={label}
          defaultOpen={attribute === 'eventData' || sectionOpenRef.current}
          onOpenChange={handleSectionOpenChange}
        >
          <EncryptedFieldBlock />
        </Collapsible>
      );
    }
    return <Collapsible label={label} />;
  }

  const displayFn =
    attributeToDisplayFn[attribute as keyof typeof attributeToDisplayFn];
  if (!displayFn) {
    return null;
  }
  const displayValue = displayFn(value, {
    ...context,
    sectionOpen: sectionOpenRef.current,
    onSectionOpenChange: handleSectionOpenChange,
  });
  if (!displayValue) {
    return null;
  }

  if (inline) {
    return (
      <div className="flex items-center gap-1.5">
        <span className="text-[11px] font-medium text-gray-700">
          {attribute}
        </span>
        <span className="text-[11px] text-gray-1000">{displayValue}</span>
      </div>
    );
  }

  if (selfHeaderedAttributes.has(attribute)) {
    return <>{displayValue}</>;
  }

  return (
    <div className="relative">
      {typeof isLoading === 'boolean' && isLoading && (
        <div className="absolute top-9 right-4">
          <Spinner size="md" />
        </div>
      )}
      <div key={attribute} className="my-2 flex flex-col gap-0">
        <span className="text-label-14 text-gray-1000 font-medium first-letter:uppercase">
          {attribute}
        </span>
        <span className="text-label-12 text-gray-1000">{displayValue}</span>
      </div>
    </div>
  );
};

export const AttributePanel = ({
  data,
  moduleSpecifier,
  moduleSourceUrl,
  isLoading,
  error,
  expiredAt,
  onStreamClick,
  onRunClick,
  onDecrypt,
  isDecrypting = false,
  isDecryptDisabled = false,
  decryptDisabledReason,
  resource,
}: {
  data: Record<string, unknown>;
  moduleSpecifier?: string;
  moduleSourceUrl?: string;
  isLoading?: boolean;
  error?: Error;
  expiredAt?: string | Date;
  /** Callback when a stream reference is clicked */
  onStreamClick?: (streamId: string) => void;
  /** Callback when a run reference is clicked */
  onRunClick?: (runId: string) => void;
  /** Callback when an encrypted marker is clicked (triggers decryption) */
  onDecrypt?: () => void;
  /** Whether decryption is currently in progress */
  isDecrypting?: boolean;
  /** Whether decryption is unavailable */
  isDecryptDisabled?: boolean;
  /** Explains why decryption is unavailable */
  decryptDisabledReason?: string;
  /** Resource type of the selected span, used to show targeted loading skeletons. */
  resource?: string;
}) => {
  // Extract workflowCoreVersion / workflowVm from executionContext for display
  const displayData = useMemo(() => {
    const result = { ...data };
    const execCtx = data.executionContext as
      | Record<string, unknown>
      | undefined;
    if (execCtx?.workflowCoreVersion) {
      result.workflowCoreVersion = execCtx.workflowCoreVersion;
    }
    if (typeof execCtx?.workflowVm === 'string') {
      result.workflowVm = execCtx.workflowVm;
    }
    if (moduleSpecifier) {
      result.moduleSpecifier = moduleSpecifier;
    } else if (typeof data.stepName === 'string') {
      result.moduleSpecifier = data.stepName;
    } else if (typeof data.workflowName === 'string') {
      result.moduleSpecifier = data.workflowName;
    }
    return result;
  }, [data, moduleSpecifier]);
  const hasExpired = expiredAt != null && new Date(expiredAt) < new Date();
  const basicAttributes = Object.keys(displayData)
    .filter((key) => !resolvableAttributes.includes(key))
    .sort(sortByAttributeOrder);
  const resolvedAttributes = useMemo(() => {
    const present = Object.keys(displayData)
      .filter((key) => resolvableAttributes.includes(key))
      .sort(sortByAttributeOrder);

    if (!isLoading) return present;

    if (resource === 'sleep') return present;

    const loadingPlaceholders = ['input', 'output'];
    for (const key of loadingPlaceholders) {
      if (!present.includes(key)) {
        present.push(key);
      }
    }
    return present.sort(sortByAttributeOrder);
  }, [displayData, isLoading, resource]);

  // Filter out attributes that return null
  const visibleBasicAttributes = basicAttributes.filter((attribute) => {
    const displayFn =
      attributeToDisplayFn[attribute as keyof typeof attributeToDisplayFn];
    if (!displayFn) return false;
    const displayValue = displayFn(
      displayData[attribute as keyof typeof displayData]
    );
    return displayValue !== null;
  });

  // Keep `moduleSpecifier` immediately after `workflowName` or `stepName`.
  const orderedBasicAttributes = useMemo(() => {
    const attributes = [...visibleBasicAttributes];
    const moduleSpecifierIndex = attributes.indexOf('moduleSpecifier');
    if (moduleSpecifierIndex === -1) {
      return attributes;
    }

    attributes.splice(moduleSpecifierIndex, 1);
    const workflowNameIndex = attributes.indexOf('workflowName');
    if (workflowNameIndex !== -1) {
      attributes.splice(workflowNameIndex + 1, 0, 'moduleSpecifier');
      return attributes;
    }

    const stepNameIndex = attributes.indexOf('stepName');
    if (stepNameIndex !== -1) {
      attributes.splice(stepNameIndex + 1, 0, 'moduleSpecifier');
      return attributes;
    }

    attributes.unshift('moduleSpecifier');
    return attributes;
  }, [visibleBasicAttributes]);

  const basicAttributeRows = orderedBasicAttributes.map((attribute) => {
    const displayValue = attributeToDisplayFn[
      attribute as keyof typeof attributeToDisplayFn
    ]?.(displayData[attribute as keyof typeof displayData]);
    const copyText =
      copyableBasicAttributes.has(attribute as AttributeKey) &&
      typeof displayValue === 'string'
        ? displayValue
        : undefined;
    return { attribute, displayValue, copyText };
  });
  // When any row has a copy button, the others keep its space so every value
  // ends at the same right edge.
  const hasCopyableBasicAttribute = basicAttributeRows.some(
    (row) => row.copyText !== undefined
  );

  // Memoize context object to avoid object reconstruction on render
  const displayContext = useMemo(
    () => ({
      stepName: displayData.stepName as string | undefined,
    }),
    [displayData.stepName]
  );
  const outerDecryptCtx = useContext(DecryptClickContext);
  const decryptValue = onDecrypt
    ? {
        onDecrypt,
        isDecrypting,
        isDecryptDisabled,
        decryptDisabledReason,
        hasEncryptedData: outerDecryptCtx?.hasEncryptedData,
      }
    : outerDecryptCtx;

  return (
    <ContextCardProvider>
      <RunClickContext.Provider value={onRunClick}>
        <StreamClickContext.Provider value={onStreamClick}>
          <DecryptClickContext.Provider value={decryptValue}>
            {visibleBasicAttributes.length > 0 && (
              <CollapsibleRoot defaultOpen>
                <CollapsibleTrigger>Metadata</CollapsibleTrigger>
                <CollapsibleContent className="mt-0 mb-2">
                  <div className="flex flex-col">
                    {basicAttributeRows.map(
                      ({ attribute, displayValue, copyText }) => (
                        <DetailMonoKeyValueRow
                          key={attribute}
                          label={getAttributeDisplayName(attribute)}
                          value={displayValue}
                          copyText={copyText}
                          reserveCopySpace={hasCopyableBasicAttribute}
                          href={
                            attribute === 'moduleSpecifier'
                              ? moduleSourceUrl
                              : undefined
                          }
                        />
                      )
                    )}
                    {isLoading &&
                      resource === 'sleep' &&
                      !displayData.resumeAt && (
                        <div className="flex items-center justify-between gap-3 py-0.5">
                          <span className="text-label-13 text-gray-900">
                            Resume
                          </span>
                          <Skeleton
                            className={cn(
                              'h-4 w-[55%]',
                              hasCopyableBasicAttribute && 'mr-6'
                            )}
                          />
                        </div>
                      )}
                  </div>
                </CollapsibleContent>
              </CollapsibleRoot>
            )}
            {error ? (
              <ErrorCard
                title="Failed to load resource details"
                details={error.message}
                className="my-4"
              />
            ) : hasExpired ? (
              <ExpiredDataMessage />
            ) : resolvedAttributes.length > 0 ? (
              resolvedAttributes.map((attribute) => (
                <AttributeBlock
                  isLoading={isLoading}
                  key={attribute}
                  attribute={attribute}
                  value={displayData[attribute as keyof typeof displayData]}
                  context={displayContext}
                />
              ))
            ) : null}
          </DecryptClickContext.Provider>
        </StreamClickContext.Provider>
      </RunClickContext.Provider>
    </ContextCardProvider>
  );
};
