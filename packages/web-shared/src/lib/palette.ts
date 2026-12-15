export const SPAN_COLORS = {
  run: {
    icon: 'text-blue-900',
    bar: 'border-blue-500 bg-blue-200',
    line: '--ds-blue-400',
  },
  step: {
    icon: 'text-green-900',
    bar: 'border-green-500 bg-green-200',
    line: '--ds-green-400',
  },
  hook: {
    icon: 'text-gray-900',
    bar: 'border-gray-500 bg-gray-200',
    line: '--ds-gray-400',
  },
  sleep: {
    icon: 'text-gray-900',
    bar: 'border-gray-500 bg-gray-400',
    line: '--ds-gray-400',
  },
  rate: {
    icon: 'text-gray-900',
    bar: 'border-gray-500 bg-gray-400',
    line: '--ds-gray-400',
  },
  lock: {
    icon: 'text-purple-900',
    bar: 'border-purple-500 bg-purple-200',
    line: '--ds-purple-400',
  },
  failed: {
    icon: 'text-red-800',
    bar: 'border-red-500 bg-red-200',
    line: '--ds-red-400',
  },
  cancelled: {
    icon: 'text-gray-700',
    bar: 'border-gray-700 bg-gray-500',
    line: '--ds-gray-600',
  },
  retrying: {
    icon: 'text-amber-800',
    bar: 'border-amber-500 bg-amber-200',
    line: '--ds-amber-400',
  },
};

type Tone = keyof typeof SPAN_COLORS;

const RESOURCE_TONE: Record<string, Tone> = {
  run: 'run',
  step: 'step',
  sleep: 'sleep',
  rate: 'rate',
  lock: 'lock',
};

const STATE_TONE: Record<string, Tone> = {
  failed: 'failed',
  cancelled: 'cancelled',
  retrying: 'retrying',
  // A lock hold past its lease reads as a warning, like a retry.
  expired: 'retrying',
  pending: 'hook',
};

export function getSpanColors(resource: string, state = '') {
  return SPAN_COLORS[STATE_TONE[state] ?? RESOURCE_TONE[resource] ?? 'hook'];
}

export const STATUS_DOT = {
  queued: 'bg-gray-500',
  pending: 'bg-gray-500',
  cancelled: 'bg-gray-500',
  running: 'bg-geist-warning',
  retrying: 'bg-geist-warning',
  succeeded: 'bg-geist-cyan',
  completed: 'bg-geist-cyan',
  failed: 'bg-geist-error',
};
