'use client';

import {
  IconPause,
  IconPlayFill,
  IconRefreshCounterClockwise,
} from '@vercel/geistdocs/assets/icons';
import { Button } from '@vercel/geistdocs/components/button';
import { CodeBlock } from '@vercel/geistdocs/components/code-block';
import {
  type CSSProperties,
  Fragment,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from 'react';

/**
 * Interactive explainer for `experimental_lock()` on /docs/foundations/concurrency:
 * pick a scenario or change the options, then play or scrub through runs asking one key
 * for a slot, waiting in its queue, and getting a released slot handed to them. It is a
 * simulation of what the page describes (slots up to `concurrency`, a first-come,
 * first-served queue, handoff on release, a lease that frees a slot that is never
 * released), not a World: run lengths are made up.
 */

// ---------------------------------------------------------------- decision

type Options = {
  concurrency: number;
  /** Run 1 never releases its slot, so the slot frees itself when its lease runs out. */
  stuck: boolean;
};

type Hold = {
  run: number;
  /** When the run calls `experimental_lock()`. */
  askAt: number;
  /** When it acquires a slot. */
  acquireAt: number;
  /** When the slot goes back: released, or freed by its lease running out. */
  endAt: number;
  /** Which of the key's slots it holds, for the slot panel. */
  slot: number;
  /** 1, 2, 3, ...: the order the key handed slots out in. */
  token: number;
  /** The run whose slot was handed to this one, if it waited for it. */
  from: number | undefined;
  /** It never released, and its lease ran out at `endAt`. */
  lost: boolean;
};

/** Seconds; the shortest lease `experimental_lock()` accepts. */
const LEASE_S = 60;

/** The holder whose slot goes back first. */
const soonest = (holding: number[], holds: Hold[]) =>
  holding.reduce<number | undefined>(
    (first, run) =>
      first === undefined || holds[run].endAt < holds[first].endAt
        ? run
        : first,
    undefined
  );

/**
 * Every call on one key, in time order: a call with a free slot (and nobody queued
 * ahead of it) acquires it at once; any other call joins the queue, and a slot that
 * goes back is handed at once to the call at the head of the queue.
 */
function simulate(options: Options, asks: number[], work: number[]): Hold[] {
  const holds: Hold[] = asks.map((askAt, run) => ({
    run,
    askAt,
    acquireAt: Number.NaN,
    endAt: Number.NaN,
    slot: -1,
    token: 0,
    from: undefined,
    lost: options.stuck && run === 0,
  }));
  const free = Array.from({ length: options.concurrency }, (_, i) => i);
  const holding: number[] = [];
  const queue: number[] = [];
  let token = 0;
  let next = 0;
  const acquire = (run: number, at: number, slot: number, from?: number) => {
    const hold = holds[run];
    hold.acquireAt = at;
    hold.slot = slot;
    hold.token = ++token;
    hold.from = from;
    hold.endAt = at + (hold.lost ? LEASE_S : work[run]);
    holding.push(run);
  };
  // A slot goes back: hand it to the head of the queue, or free it.
  const release = (run: number) => {
    holding.splice(holding.indexOf(run), 1);
    const head = queue.shift();
    if (head !== undefined) {
      acquire(head, holds[run].endAt, holds[run].slot, run);
      return;
    }
    free.push(holds[run].slot);
    free.sort((a, b) => a - b);
  };
  // A call arrives: take a free slot if nobody is queued, or join the queue.
  const ask = (run: number) => {
    const slot = queue.length === 0 ? free.shift() : undefined;
    if (slot === undefined) queue.push(run);
    else acquire(run, asks[run], slot);
  };
  while (next < asks.length || holding.length > 0) {
    const releasing = soonest(holding, holds);
    const releaseAt =
      releasing === undefined
        ? Number.POSITIVE_INFINITY
        : holds[releasing].endAt;
    const askAt = next < asks.length ? asks[next] : Number.POSITIVE_INFINITY;
    if (releasing !== undefined && releaseAt <= askAt) release(releasing);
    else ask(next++);
  }
  return holds;
}

// ---------------------------------------------------------------- scenarios

type Arrivals = 'together' | 'spread';

type Scenario = {
  id: string;
  name: string;
  title: string;
  definition: string;
  options: Options;
  runs: number;
  arrivals: Arrivals;
};

/** How long each run works under its slot, in seconds. */
const WORK = [24, 15, 30, 18, 21, 12, 27, 16, 22, 19];
const TOGETHER_GAP = 1.5;
const SPREAD = [0, 4, 9, 40, 44, 48, 90, 93, 96, 140];

const scenarios: Scenario[] = [
  {
    id: 'mutex',
    name: 'One at a time',
    title: 'Without options, one call holds the key',
    definition:
      'Four runs ask for the same key one after another. The first acquires it at once; the others wait in the order they asked, and each release hands the slot straight to the next.',
    options: { concurrency: 1, stuck: false },
    runs: 4,
    arrivals: 'together',
  },
  {
    id: 'concurrency',
    name: 'concurrency',
    title: 'Up to `concurrency` calls hold the key at once',
    definition:
      'With `concurrency: 3`, the first three runs acquire a slot at once. The rest queue, and each slot that is released is handed to the call at the head of the queue.',
    options: { concurrency: 3, stuck: false },
    runs: 8,
    arrivals: 'together',
  },
  {
    id: 'over-time',
    name: 'Over time',
    title: 'A free slot is taken at once',
    definition:
      'Runs ask at different times. A run that finds a free slot goes ahead at once; only runs that ask while every slot is held wait.',
    options: { concurrency: 2, stuck: false },
    runs: 8,
    arrivals: 'spread',
  },
  {
    id: 'lease',
    name: 'Lease runs out',
    title: 'A slot that is never released frees itself',
    definition:
      'Run 1 never releases its slot. When its `lease` runs out, the slot goes to the next waiting call, and Run 1 has lost the lock: its next step throws `LockLostError`.',
    options: { concurrency: 2, stuck: true },
    runs: 5,
    arrivals: 'together',
  },
];

export type LockExplainerScenario =
  | 'mutex'
  | 'concurrency'
  | 'over-time'
  | 'lease';

const asksFor = (runs: number, arrivals: Arrivals) =>
  arrivals === 'together'
    ? Array.from({ length: runs }, (_, i) => i * TOGETHER_GAP)
    : SPREAD.slice(0, runs);

const sLabel = (s: number) => {
  const whole = Math.round(s);
  if (whole < 60) return `${whole}s`;
  const rest = whole % 60;
  return rest ? `${Math.floor(whole / 60)}m ${rest}s` : `${whole / 60}m`;
};

/**
 * The call the options make, as highlighted tokens: one line, so it is
 * tokenized here rather than by Shiki, in the same token colors as the docs'
 * code blocks.
 */
const callTokens = (o: Options): { text: string; color?: string }[] => {
  const keyword = 'var(--shiki-token-keyword)';
  const fn = 'var(--shiki-token-function)';
  const string = 'var(--shiki-token-string)';
  const number = 'var(--shiki-token-constant)';
  const punct = 'var(--shiki-token-punctuation)';
  const fields: [string, string | number][] = [
    ...(o.concurrency > 1
      ? [['concurrency', o.concurrency] as [string, number]]
      : []),
    ...(o.stuck ? [['lease', '1m'] as [string, string]] : []),
  ];
  const tokens: { text: string; color?: string }[] = [
    { text: 'await', color: keyword },
    { text: ' ' },
    { text: 'experimental_lock', color: fn },
    { text: '(', color: punct },
    { text: '"warehouse"', color: string },
  ];
  if (fields.length) {
    tokens.push({ text: ', { ', color: punct });
    fields.forEach(([name, value], i) => {
      if (i > 0) tokens.push({ text: ', ', color: punct });
      tokens.push({ text: name }, { text: ': ', color: punct });
      tokens.push(
        typeof value === 'number'
          ? { text: String(value), color: number }
          : { text: `"${value}"`, color: string }
      );
    });
    tokens.push({ text: ' }', color: punct });
  }
  tokens.push({ text: ');', color: punct });
  return tokens;
};

// ---------------------------------------------------------------- drawing

// Geist steps for each mark, as inline styles so they follow the light and dark themes.
// The same palette as the rate limit explainer, so the two read as a set.
const colors = {
  primary: 'var(--ds-gray-1000)',
  secondary: 'var(--ds-gray-900)',
  // The accent: a call holding a slot.
  accent: 'var(--ds-blue-800)',
  accentStrong: 'var(--ds-blue-900)',
  band: 'var(--ds-blue-200)',
  gridline: 'var(--ds-gray-alpha-300)',
  guide: 'var(--ds-gray-alpha-700)',
  playhead: 'var(--ds-blue-700)',
  halo: 'var(--ds-background-100)',
};
const strokeBase: CSSProperties = {
  fill: 'none',
  strokeWidth: 1,
  vectorEffect: 'non-scaling-stroke',
};
const gridline: CSSProperties = { ...strokeBase, stroke: colors.gridline };
const guide: CSSProperties = {
  ...strokeBase,
  stroke: colors.guide,
  strokeDasharray: '3 3',
};
const wait: CSSProperties = {
  ...strokeBase,
  stroke: colors.secondary,
  strokeWidth: 2,
  strokeLinecap: 'round',
  strokeDasharray: '8 4',
};
const halo: CSSProperties = {
  paintOrder: 'stroke',
  stroke: colors.halo,
  strokeWidth: 5,
  strokeLinejoin: 'round',
};
const textStyles = {
  plain: { ...halo, fill: colors.secondary, fontSize: 12 },
  lane: { ...halo, fill: colors.primary, fontSize: 12 },
  strong: { ...halo, fill: colors.primary, fontSize: 12, fontWeight: 500 },
} satisfies Record<string, CSSProperties>;

const Label = ({
  x,
  y,
  children,
  kind = 'plain',
  anchor = 'start',
}: {
  x: number;
  y: number;
  children: ReactNode;
  kind?: keyof typeof textStyles;
  anchor?: 'start' | 'middle' | 'end';
}) => (
  <text style={textStyles[kind]} textAnchor={anchor} x={x} y={y}>
    {children}
  </text>
);

/** A rough width for a 12px label, to keep it inside the plot. */
const textWidth = (text: string) => text.length * 6.4;

type Scale = (s: number) => number;

/** The slot goes from the releasing run straight to the run at the head of the queue. */
const Handoff = ({
  x,
  fromY,
  toY,
}: {
  x: number;
  fromY: number;
  toY: number;
}) => {
  const down = toY > fromY;
  const y1 = fromY + (down ? 7 : -7);
  const y2 = toY + (down ? -9 : 9);
  const head = down ? -5 : 5;
  return (
    <g>
      <line
        style={{ ...strokeBase, stroke: colors.accentStrong, strokeWidth: 1.5 }}
        x1={x}
        x2={x}
        y1={y1}
        y2={y2}
      />
      <path
        d={`M ${x - 4} ${y2 + head} L ${x} ${y2} L ${x + 4} ${y2 + head} z`}
        style={{ fill: colors.accentStrong }}
      />
    </g>
  );
};

/** A run whose lease ran out: still working, but no longer holding the slot. */
const LostMarks = ({
  hold,
  now,
  x,
  y,
  plotEnd,
}: {
  hold: Hold;
  now: number;
  x: Scale;
  y: number;
  plotEnd: number;
}) => {
  if (now < hold.endAt) return null;
  const cx = x(hold.endAt);
  const text = `token ${hold.token}: lease ran out, lost the lock`;
  const left = cx + 12 + textWidth(text) > plotEnd;
  return (
    <>
      <rect
        height={13}
        rx={2}
        style={{ ...guide, stroke: colors.secondary }}
        width={Math.max(0, x(now) - cx)}
        x={cx}
        y={y - 6.5}
      />
      <path
        d={`M ${cx - 5} ${y - 5} L ${cx + 5} ${y + 5} M ${cx + 5} ${y - 5} L ${cx - 5} ${y + 5}`}
        style={{
          ...strokeBase,
          stroke: colors.primary,
          strokeWidth: 2,
          strokeLinecap: 'round',
        }}
      />
      <Label
        anchor={left ? 'end' : 'start'}
        kind="strong"
        x={left ? cx - 12 : cx + 12}
        y={y - 12}
      >
        {text}
      </Label>
    </>
  );
};

/** The token and the wait, right of the slot, or left of the run when it doesn't fit. */
const HoldLabel = ({
  hold,
  x,
  y,
  plotStart,
  plotEnd,
}: {
  hold: Hold;
  x: Scale;
  y: number;
  plotStart: number;
  plotEnd: number;
}) => {
  const waited = hold.acquireAt - hold.askAt;
  const text = `token ${hold.token}, ${
    waited > 0 ? `waited ${sLabel(waited)}` : 'went ahead at once'
  }`;
  const right = x(hold.endAt) + 8;
  const left = x(hold.askAt) - 10;
  const useLeft =
    right + textWidth(text) > plotEnd && left - textWidth(text) >= plotStart;
  return (
    <Label
      anchor={useLeft ? 'end' : 'start'}
      x={useLeft ? left : right}
      y={y + 4}
    >
      {text}
    </Label>
  );
};

/** One run's lane: when it asks, how long it waits, and the slot it holds. */
const Lane = ({
  hold,
  now,
  x,
  y,
  laneH,
  plotStart,
  plotEnd,
  layer,
}: {
  hold: Hold;
  now: number;
  x: Scale;
  y: number;
  laneH: number;
  plotStart: number;
  plotEnd: number;
  /** Labels go on top of the handoff arrows, so an arrow never crosses one. */
  layer: 'marks' | 'labels';
}) => {
  const asked = now >= hold.askAt;
  const acquired = now >= hold.acquireAt;
  if (layer === 'labels') {
    if (!acquired) return null;
    return hold.lost ? (
      <LostMarks hold={hold} now={now} plotEnd={plotEnd} x={x} y={y} />
    ) : (
      <HoldLabel
        hold={hold}
        plotEnd={plotEnd}
        plotStart={plotStart}
        x={x}
        y={y}
      />
    );
  }
  return (
    <g>
      <Label kind="lane" x={0} y={y + 4}>
        Run {hold.run + 1}
      </Label>
      <line
        style={gridline}
        x1={plotStart}
        x2={plotEnd}
        y1={y + laneH / 2}
        y2={y + laneH / 2}
      />
      {asked && hold.acquireAt > hold.askAt ? (
        <line
          style={wait}
          x1={x(hold.askAt) + 6}
          x2={Math.max(x(hold.askAt) + 6, x(Math.min(hold.acquireAt, now)))}
          y1={y}
          y2={y}
        />
      ) : null}
      {asked ? (
        <circle
          cx={x(hold.askAt)}
          cy={y}
          r={4}
          style={{
            fill: colors.halo,
            stroke: colors.primary,
            strokeWidth: 1.5,
          }}
        />
      ) : null}
      {acquired ? (
        <rect
          height={14}
          rx={2}
          style={{ fill: colors.accent }}
          width={Math.max(
            1.5,
            x(Math.min(hold.endAt, now)) - x(hold.acquireAt)
          )}
          x={x(hold.acquireAt)}
          y={y - 7}
        />
      ) : null}
    </g>
  );
};

function Timeline({
  holds,
  horizon,
  now,
  width,
}: {
  holds: Hold[];
  horizon: number;
  now: number;
  width: number;
}) {
  const labelLane = 56;
  const plotStart = labelLane + 16;
  const plotEnd = width - 16;
  const laneH = 34;
  const lanesTop = 8;
  const axisY = lanesTop + holds.length * laneH + 14;
  const height = axisY + 22;
  const x = (s: number) =>
    plotStart + (Math.min(s, horizon) / horizon) * (plotEnd - plotStart);
  const laneY = (lane: number) => lanesTop + lane * laneH + laneH / 2;
  const lanes = (layer: 'marks' | 'labels') =>
    holds.map((hold) => (
      <Lane
        hold={hold}
        key={`${layer}-${hold.run}`}
        layer={layer}
        laneH={laneH}
        now={now}
        plotEnd={plotEnd}
        plotStart={plotStart}
        x={x}
        y={laneY(hold.run)}
      />
    ));
  // Drawn over every lane, so an arrow crossing a lane stays visible.
  const handoffs = holds.map((hold) =>
    hold.from === undefined || now < hold.acquireAt ? null : (
      <Handoff
        fromY={laneY(hold.from)}
        key={`handoff-${hold.run}`}
        toY={laneY(hold.run)}
        x={x(hold.acquireAt)}
      />
    )
  );

  // Axis: a tick every 10 or 30 seconds, labelled every 30 or 60.
  const step = horizon > 200 ? 30 : 10;
  const every = horizon > 200 ? 60 : 30;
  const ticks: ReactNode[] = [];
  for (let s = 0; s <= horizon + 0.01; s += step) {
    const labelled = s % every === 0;
    ticks.push(
      <line
        key={`tick-${s}`}
        style={labelled ? guide : gridline}
        x1={x(s)}
        x2={x(s)}
        y1={axisY - 6}
        y2={axisY}
      />
    );
    if (labelled) {
      ticks.push(
        <Label anchor="middle" key={`tick-label-${s}`} x={x(s)} y={axisY + 14}>
          {sLabel(s)}
        </Label>
      );
    }
  }

  return (
    <svg
      aria-hidden="true"
      className="block h-auto max-w-none font-sans"
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      width={width}
    >
      <line
        style={gridline}
        x1={plotStart}
        x2={plotEnd}
        y1={axisY - 6}
        y2={axisY - 6}
      />
      {ticks}
      {lanes('marks')}
      {handoffs}
      {lanes('labels')}
      {now < horizon ? (
        <line
          style={{ ...strokeBase, stroke: colors.playhead }}
          x1={x(now)}
          x2={x(now)}
          y1={lanesTop}
          y2={axisY - 6}
        />
      ) : null}
    </svg>
  );
}

/** The key at the playhead: who holds each slot, and who waits in the queue. */
function KeyState({
  holds,
  concurrency,
  now,
}: {
  holds: Hold[];
  concurrency: number;
  now: number;
}) {
  const holders = new Map(
    holds
      .filter((h) => h.acquireAt <= now && now < h.endAt)
      .map((h) => [h.slot, h])
  );
  const queue = holds
    .filter((h) => h.askAt <= now && now < h.acquireAt)
    .sort((a, b) => a.askAt - b.askAt || a.run - b.run);
  return (
    <div aria-hidden="true" className="flex flex-col gap-3">
      <div className="flex flex-col gap-1.5">
        <span className="text-gray-900 text-label-13">
          Key "warehouse": {concurrency} {concurrency === 1 ? 'slot' : 'slots'}
        </span>
        <div className="flex flex-wrap gap-2">
          {Array.from({ length: concurrency }, (_, slot) => {
            const holder = holders.get(slot);
            return (
              <div
                className="flex min-h-14 min-w-[104px] flex-col justify-center gap-0.5 rounded-md border px-3 py-2"
                // biome-ignore lint/suspicious/noArrayIndexKey: slots are positional
                key={slot}
                style={
                  holder
                    ? { background: colors.band, borderColor: colors.accent }
                    : {
                        borderColor: 'var(--ds-gray-alpha-400)',
                        borderStyle: 'dashed',
                      }
                }
              >
                {holder ? (
                  <>
                    <span className="font-medium text-copy-13 leading-5 text-gray-1000">
                      Run {holder.run + 1}
                    </span>
                    <span className="font-mono text-[12px] leading-4 text-gray-900">
                      token {holder.token}
                    </span>
                  </>
                ) : (
                  <span className="text-copy-13 text-gray-900">free</span>
                )}
              </div>
            );
          })}
        </div>
      </div>
      <div className="flex flex-col gap-1.5">
        <span className="text-gray-900 text-label-13">
          Queue, first come first served
        </span>
        <div className="flex min-h-8 flex-wrap items-center gap-2">
          {queue.length ? (
            queue.map((h, i) => (
              <span
                className="flex h-8 items-center rounded-md border border-gray-alpha-400 px-3 text-copy-13 text-gray-1000"
                key={h.run}
              >
                {i === 0 ? `Run ${h.run + 1} (next)` : `Run ${h.run + 1}`}
              </span>
            ))
          ) : (
            <span className="text-copy-13 text-gray-900">empty</span>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- controls

/** How long one play-through takes. */
const PLAY_MS = 8000;
const MIN_TIMELINE_WIDTH = 520;

const Inline = ({ text }: { text: string }) => (
  <>
    {text.split('`').map((part, i) =>
      i % 2 ? (
        // biome-ignore lint/suspicious/noArrayIndexKey: static text segments
        <code key={i}>{part}</code>
      ) : (
        // biome-ignore lint/suspicious/noArrayIndexKey: static text segments
        <span key={i}>{part}</span>
      )
    )}
  </>
);

const usePrefersReducedMotion = () => {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    const query = window.matchMedia('(prefers-reduced-motion: reduce)');
    setReduced(query.matches);
    const onChange = () => setReduced(query.matches);
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);
  return reduced;
};

const useWidth = <T extends HTMLElement>(fallback: number) => {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const observer = new ResizeObserver(([entry]) => {
      setWidth(Math.round(entry.contentRect.width));
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return [ref, width] as const;
};

const Select = ({
  id,
  label,
  value,
  options,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  options: { value: string; label: string }[];
  onChange: (value: string) => void;
}) => (
  <div className="flex flex-col gap-1">
    <label className="text-gray-900 text-label-13" htmlFor={id}>
      {label}
    </label>
    <div className="relative inline-flex self-start">
      <select
        className="h-8 appearance-none rounded-md border border-gray-alpha-400 bg-background-100 pr-8 pl-3 font-mono text-[13px] text-gray-1000"
        id={id}
        onChange={(event) => onChange(event.target.value)}
        value={value}
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      <svg
        aria-hidden="true"
        className="-translate-y-1/2 pointer-events-none absolute top-1/2 right-2.5 size-3.5 text-gray-900"
        fill="none"
        viewBox="0 0 16 16"
      >
        <path
          d="M4 6l4 4 4-4"
          stroke="currentColor"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="1.5"
        />
      </svg>
    </div>
  </div>
);

const runList = (runs: Hold[]) => {
  const names = runs.map((h) => String(h.run + 1));
  const joined =
    names.length > 1
      ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
      : names[0];
  return `${names.length > 1 ? 'Runs' : 'Run'} ${joined}`;
};

/** What the key looks like at `now`, for screen readers and the status line. */
const describe = (holds: Hold[], concurrency: number, now: number) => {
  const held = holds
    .filter((h) => h.acquireAt <= now && now < h.endAt)
    .sort((a, b) => a.token - b.token);
  const waiting = holds
    .filter((h) => h.askAt <= now && now < h.acquireAt)
    .sort((a, b) => a.askAt - b.askAt || a.run - b.run);
  const released = holds.filter((h) => !h.lost && h.endAt <= now).length;
  const lost = holds.find((h) => h.lost && h.endAt <= now);
  const parts = [
    held.length
      ? `${held.length} of ${concurrency} ${concurrency === 1 ? 'slot' : 'slots'} held (${runList(held)})`
      : `${concurrency === 1 ? 'the slot is' : `all ${concurrency} slots are`} free`,
    waiting.length
      ? `${runList(waiting)} waiting, in that order`
      : 'none waiting',
    `${released} released`,
  ];
  const sentence = `${parts.join(', ')}.`;
  return lost
    ? `${sentence} Run ${lost.run + 1} lost the lock when its lease ran out.`
    : sentence;
};

export const LockExplainer = ({
  scenario: initial = 'concurrency',
}: {
  /** The scenario the explainer opens on. */
  scenario?: LockExplainerScenario;
}) => {
  const id = useId();
  const initialIndex = Math.max(
    0,
    scenarios.findIndex((s) => s.id === initial)
  );
  const [index, setIndex] = useState(initialIndex);
  const [options, setOptions] = useState<Options>(
    scenarios[initialIndex].options
  );
  const [runs, setRuns] = useState(scenarios[initialIndex].runs);
  const [arrivals, setArrivals] = useState<Arrivals>(
    scenarios[initialIndex].arrivals
  );
  const [t, setT] = useState(100);
  const [playing, setPlaying] = useState(false);
  const [played, setPlayed] = useState(false);
  const reducedMotion = usePrefersReducedMotion();
  const [timelineRef, timelineWidth] = useWidth<HTMLDivElement>(640);
  const frame = useRef(0);
  const scenario = scenarios[index];

  const holds = useMemo(
    () => simulate(options, asksFor(runs, arrivals), WORK),
    [options, runs, arrivals]
  );
  const horizon = useMemo(() => {
    const last = Math.max(
      ...holds.map((h) => (h.lost ? h.endAt + 40 : h.endAt))
    );
    return Math.ceil((last * 1.15 + 10) / 10) * 10;
  }, [holds]);
  const now = (t / 100) * horizon;

  const stop = useCallback(() => {
    cancelAnimationFrame(frame.current);
    frame.current = 0;
    setPlaying(false);
  }, []);
  useEffect(() => stop, [stop]);

  const play = () => {
    if (playing) {
      stop();
      return;
    }
    // With reduced motion, jump to the end instead of animating it.
    if (reducedMotion) {
      setT(100);
      setPlayed(true);
      return;
    }
    let from = t >= 100 ? 0 : t;
    let prev = performance.now();
    setT(from);
    setPlaying(true);
    const tick = (time: number) => {
      from = Math.min(100, from + ((time - prev) / PLAY_MS) * 100);
      prev = time;
      setT(from);
      if (from < 100) {
        frame.current = requestAnimationFrame(tick);
      } else {
        frame.current = 0;
        setPlaying(false);
        setPlayed(true);
      }
    };
    frame.current = requestAnimationFrame(tick);
  };

  const select = (next: number) => {
    stop();
    setIndex(next);
    setOptions(scenarios[next].options);
    setRuns(scenarios[next].runs);
    setArrivals(scenarios[next].arrivals);
    setT(100);
    setPlayed(false);
  };
  // Back to the scenario's own options, rewound to the start.
  const reset = () => {
    select(index);
    setT(0);
  };
  const change = (apply: () => void) => {
    stop();
    apply();
    setT(100);
  };

  const status = describe(holds, options.concurrency, now);
  const playLabel = playing ? 'Pause' : t >= 100 && played ? 'Replay' : 'Play';
  const PlayIcon = playing
    ? IconPause
    : t >= 100 && played
      ? IconRefreshCounterClockwise
      : IconPlayFill;
  const range = (from: number, to: number) =>
    Array.from({ length: to - from + 1 }, (_, i) => String(from + i)).map(
      (v) => ({ value: v, label: v })
    );

  return (
    <figure
      aria-labelledby={`${id}-title`}
      className="not-prose my-8 flex flex-col gap-6 rounded-lg border border-gray-400 bg-background-100 p-4 sm:p-6"
    >
      <fieldset className="m-0 flex flex-wrap gap-2 border-0 p-0">
        <legend className="sr-only">Scenario</legend>
        {scenarios.map((s, i) => (
          <Button
            aria-pressed={i === index}
            key={s.id}
            onClick={() => select(i)}
            size="small"
            variant={i === index ? 'default' : 'secondary'}
          >
            {s.name}
          </Button>
        ))}
      </fieldset>

      <div className="flex flex-col gap-2">
        <p
          className="m-0 font-semibold text-gray-1000 text-heading-20 [&_code]:font-mono"
          id={`${id}-title`}
        >
          <Inline text={scenario.title} />
        </p>
        <p className="m-0 text-copy-14 text-gray-900 [&_code]:font-mono [&_code]:text-[13px] [&_code]:text-gray-1000">
          <Inline text={scenario.definition} />
        </p>
      </div>

      <div className="flex flex-wrap gap-4">
        <Select
          id={`${id}-concurrency`}
          label="concurrency"
          onChange={(v) =>
            change(() => setOptions((o) => ({ ...o, concurrency: Number(v) })))
          }
          options={range(1, 8)}
          value={String(options.concurrency)}
        />
        <Select
          id={`${id}-runs`}
          label="runs"
          onChange={(v) => change(() => setRuns(Number(v)))}
          options={range(2, 10)}
          value={String(runs)}
        />
        <Select
          id={`${id}-arrivals`}
          label="runs ask"
          onChange={(v) => change(() => setArrivals(v as Arrivals))}
          options={[
            { value: 'together', label: 'together' },
            { value: 'spread', label: 'over time' },
          ]}
          value={arrivals}
        />
        <Select
          id={`${id}-stuck`}
          label="Run 1 releases"
          onChange={(v) =>
            change(() => setOptions((o) => ({ ...o, stuck: v === 'never' })))
          }
          options={[
            { value: 'done', label: 'when done' },
            { value: 'never', label: 'never' },
          ]}
          value={options.stuck ? 'never' : 'done'}
        />
      </div>

      <CodeBlock className="my-0! min-w-0">
        {[
          <Fragment key="call">
            <span className="line">
              {callTokens(options).map((token, i) => (
                <span
                  // biome-ignore lint/suspicious/noArrayIndexKey: tokens never reorder
                  key={i}
                  style={token.color ? { color: token.color } : undefined}
                >
                  {token.text}
                </span>
              ))}
            </span>
          </Fragment>,
        ]}
      </CodeBlock>

      <KeyState concurrency={options.concurrency} holds={holds} now={now} />

      <div className="min-w-0 overflow-x-auto" ref={timelineRef}>
        <Timeline
          holds={holds}
          horizon={horizon}
          now={now}
          width={Math.max(MIN_TIMELINE_WIDTH, timelineWidth)}
        />
      </div>

      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:gap-4">
        <div className="flex gap-2 self-start">
          <Button
            onClick={play}
            prefix={<PlayIcon size={16} />}
            size="small"
            variant="secondary"
          >
            {playLabel}
          </Button>
          <Button onClick={reset} size="small" variant="secondary">
            Reset
          </Button>
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <label
            className="text-gray-900 text-label-13"
            htmlFor={`${id}-scrub`}
          >
            Timeline
          </label>
          <input
            aria-valuetext={`At ${sLabel(now)}: ${status}`}
            className="w-full accent-[var(--ds-blue-800)]"
            id={`${id}-scrub`}
            max={100}
            min={0}
            onChange={(event) => {
              stop();
              setT(Number(event.target.value));
            }}
            step={0.5}
            type="range"
            value={t}
          />
        </div>
      </div>

      <p aria-hidden="true" className="-mt-3 m-0 text-copy-13 text-gray-900">
        {`At ${sLabel(now)}: ${status}`}
      </p>
      {/* Announced only when what the key holds changes, not on every frame. */}
      <p aria-live="polite" className="sr-only">
        {status}
      </p>

      <figcaption className="flex flex-col gap-1 text-copy-13 text-gray-900">
        <span>
          A simulation of one key: how long each run works is made up. Arrows
          show a released slot handed to the next waiting call. Fencing tokens
          are drawn as 1, 2, 3; real ones are large numbers that increase with
          each slot the key hands out.
        </span>
      </figcaption>
    </figure>
  );
};
