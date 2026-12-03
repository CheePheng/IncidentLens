import { useEffect, useMemo, useRef, useState } from "react";
import { duration, tick, timeUtc } from "../lib/format.js";
import { Button, cx, StatusIcon } from "./ui.js";

/** Categorical slots, fixed order (validated on the dark surface). */
export const SERIES_COLORS = [
  "#338ced",
  "#e76624",
  "#00a888",
  "#d28e05",
  "#e24d8b",
  "#0aac23",
  "#9887ef",
  "#eb6263",
];
const SURFACE = "#191919";
const GRID = "#303030";
const AXIS = "#474747";
const INK_2 = "#a6a6a6";
const INK_3 = "#7c7c7c";

function useWidth<T extends HTMLElement>(): [React.RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([entry]) => setWidth(Math.floor(entry!.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

function niceMax(max: number): { max: number; step: number } {
  if (max <= 0) return { max: 1, step: 0.25 };
  const raw = max / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? 10 * mag;
  return { max: Math.ceil(max / step) * step, step };
}

export interface LineSeries {
  name: string;
  points: { t: number; v: number }[];
}

export interface TimeMarker {
  t: number;
  label: string;
}

/**
 * Time-series line chart: 2px lines, one y-axis from zero, legend for two or
 * more series, end labels when four or fewer and they do not collide,
 * crosshair tooltip on hover, and a table view.
 */
export function LineChart({
  series,
  unit,
  markers = [],
  height = 220,
  title,
}: {
  series: LineSeries[];
  unit: string;
  markers?: TimeMarker[];
  height?: number;
  title: string;
}) {
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const [table, setTable] = useState(false);
  const shown = series.slice(0, SERIES_COLORS.length);
  const times = useMemo(
    () => [...new Set(shown.flatMap((s) => s.points.map((p) => p.t)))].sort((a, b) => a - b),
    [shown],
  );
  const maxV = Math.max(0, ...shown.flatMap((s) => s.points.map((p) => p.v)));
  const { max, step } = niceMax(maxV);
  const labelCols = shown.length >= 2 && shown.length <= 4 ? 86 : 12;
  const m = { top: 12, right: labelCols, bottom: 24, left: 44 };
  const w = Math.max(0, width - m.left - m.right);
  const h = height - m.top - m.bottom;
  const t0 = times[0] ?? 0;
  const t1 = times.at(-1) ?? 1;
  const x = (t: number) => m.left + (t1 === t0 ? 0 : ((t - t0) / (t1 - t0)) * w);
  const y = (v: number) => m.top + h - (v / max) * h;
  const yTicks = Array.from({ length: Math.round(max / step) + 1 }, (_, i) => i * step);
  const xTickCount = Math.max(2, Math.min(6, Math.floor(w / 90)));
  const xTicks = Array.from(
    { length: xTickCount },
    (_, i) => t0 + ((t1 - t0) * i) / (xTickCount - 1),
  );

  // End labels only if they would not collide (else the legend and tooltip carry identity).
  const ends = shown
    .map((s, i) => ({ i, name: s.name, y: y(s.points.at(-1)?.v ?? 0) }))
    .sort((a, b) => a.y - b.y);
  const labelsFit = labelCols > 12 && ends.every((e, k) => k === 0 || e.y - ends[k - 1]!.y >= 13);

  const onMove = (e: React.PointerEvent<SVGRectElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const t = t0 + (px / Math.max(1, w)) * (t1 - t0);
    let best = 0;
    for (let i = 1; i < times.length; i++)
      if (Math.abs(times[i]! - t) < Math.abs(times[best]! - t)) best = i;
    setHover(best);
  };
  const hoverT = hover !== null ? times[hover] : undefined;

  return (
    <figure className="m-0">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <figcaption className="text-sm font-medium">
          {title} <span className="font-normal text-ink-3">({unit})</span>
        </figcaption>
        <Button variant="ghost" className="px-2 py-0.5 text-xs" onClick={() => setTable((v) => !v)}>
          {table ? "Show chart" : "Show table"}
        </Button>
      </div>
      {shown.length >= 2 && (
        <ul className="mb-2 flex flex-wrap gap-x-3 gap-y-1 text-xs text-ink-2" aria-label="Legend">
          {shown.map((s, i) => (
            <li key={s.name} className="flex items-center gap-1.5">
              <span className="h-0.5 w-3 rounded" style={{ background: SERIES_COLORS[i] }} />
              {s.name}
            </li>
          ))}
          {series.length > shown.length && (
            <li className="text-ink-3">+{series.length - shown.length} more (see table)</li>
          )}
        </ul>
      )}
      {table ? (
        <SeriesTable series={series} times={times} />
      ) : (
        <div ref={ref} className="relative w-full" style={{ height }}>
          {width > 0 && (
            <svg width={width} height={height} role="img" aria-label={`${title} over time`}>
              {yTicks.map((v) => (
                <g key={v}>
                  <line
                    x1={m.left}
                    x2={m.left + w}
                    y1={y(v)}
                    y2={y(v)}
                    stroke={v === 0 ? AXIS : GRID}
                    strokeWidth={1}
                  />
                  <text
                    x={m.left - 6}
                    y={y(v)}
                    dy="0.32em"
                    textAnchor="end"
                    fontSize={11}
                    fill={INK_3}
                    className="tabular"
                  >
                    {tick(v)}
                  </text>
                </g>
              ))}
              {xTicks.map((t, i) => (
                <text
                  key={t}
                  x={x(t)}
                  y={height - 6}
                  textAnchor={i === 0 ? "start" : i === xTicks.length - 1 ? "end" : "middle"}
                  fontSize={11}
                  fill={INK_3}
                  className="tabular"
                >
                  {timeUtc(t, false).replace(" UTC", "")}
                </text>
              ))}
              {markers
                .filter((mk) => mk.t >= t0 && mk.t <= t1)
                .map((mk) => (
                  <g key={`${mk.label}${mk.t}`}>
                    <line
                      x1={x(mk.t)}
                      x2={x(mk.t)}
                      y1={m.top}
                      y2={m.top + h}
                      stroke={INK_3}
                      strokeWidth={1}
                    />
                    <text x={x(mk.t) + 3} y={m.top + 9} fontSize={10} fill={INK_2}>
                      {mk.label}
                    </text>
                  </g>
                ))}
              {shown.map((s, i) => (
                <path
                  key={s.name}
                  d={s.points
                    .map((p, k) => `${k ? "L" : "M"}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`)
                    .join("")}
                  fill="none"
                  stroke={SERIES_COLORS[i]}
                  strokeWidth={2}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />
              ))}
              {shown.map((s, i) => {
                const last = s.points.at(-1);
                if (!last) return null;
                return (
                  <circle
                    key={s.name}
                    cx={x(last.t)}
                    cy={y(last.v)}
                    r={4}
                    fill={SERIES_COLORS[i]}
                    stroke={SURFACE}
                    strokeWidth={2}
                  />
                );
              })}
              {labelsFit &&
                ends.map((e) => (
                  <text
                    key={e.name}
                    x={m.left + w + 8}
                    y={e.y}
                    dy="0.32em"
                    fontSize={11}
                    fill={INK_2}
                  >
                    {e.name.length > 12 ? `${e.name.slice(0, 11)}…` : e.name}
                  </text>
                ))}
              {hoverT !== undefined && (
                <g pointerEvents="none">
                  <line
                    x1={x(hoverT)}
                    x2={x(hoverT)}
                    y1={m.top}
                    y2={m.top + h}
                    stroke={INK_2}
                    strokeWidth={1}
                  />
                  {shown.map((s, i) => {
                    const p = s.points.find((q) => q.t === hoverT);
                    return p ? (
                      <circle
                        key={s.name}
                        cx={x(p.t)}
                        cy={y(p.v)}
                        r={4}
                        fill={SERIES_COLORS[i]}
                        stroke={SURFACE}
                        strokeWidth={2}
                      />
                    ) : null;
                  })}
                </g>
              )}
              <rect
                x={m.left}
                y={m.top}
                width={w}
                height={h}
                fill="transparent"
                onPointerMove={onMove}
                onPointerLeave={() => setHover(null)}
              />
            </svg>
          )}
          {hoverT !== undefined && (
            <div
              className="pointer-events-none absolute top-2 z-10 rounded-md border hairline bg-raised px-2 py-1.5 text-xs shadow-lg"
              style={
                x(hoverT) > width / 2 ? { right: width - x(hoverT) + 10 } : { left: x(hoverT) + 10 }
              }
            >
              <div className="mb-1 text-ink-3 tabular">{timeUtc(hoverT)}</div>
              {shown.map((s, i) => {
                const p = s.points.find((q) => q.t === hoverT);
                return (
                  <div key={s.name} className="flex items-center gap-1.5 whitespace-nowrap">
                    <span
                      className="h-2 w-2 rounded-full"
                      style={{ background: SERIES_COLORS[i] }}
                    />
                    <span className="text-ink-2">{s.name}</span>
                    <span className="ml-auto pl-3 font-medium text-ink tabular">
                      {p ? tick(p.v) : "–"}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </figure>
  );
}

function SeriesTable({ series, times }: { series: LineSeries[]; times: number[] }) {
  return (
    <div className="max-h-72 overflow-auto rounded-md border hairline">
      <table className="w-full text-left text-xs tabular">
        <thead className="sticky top-0 bg-raised text-ink-2">
          <tr>
            <th className="px-2 py-1 font-medium">Time (UTC)</th>
            {series.map((s) => (
              <th key={s.name} className="px-2 py-1 font-medium">
                {s.name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {times.map((t) => (
            <tr key={t} className="border-t hairline">
              <td className="px-2 py-0.5 text-ink-3">{timeUtc(t, false).replace(" UTC", "")}</td>
              {series.map((s) => (
                <td key={s.name} className="px-2 py-0.5">
                  {tick(s.points.find((p) => p.t === t)?.v ?? Number.NaN)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/**
 * How large a share of something a bar stands for: one hue, brighter for more (the dark
 * surface turns the sequential ramp around). Steps 250, 400 and 600 of the validated blue
 * ramp: monotone lightness, and the dimmest still clears 2.5:1 on the surface.
 */
export const SHARE_COLORS = {
  "share-high": "#84b9f3",
  "share-mid": "#338ced",
  "share-low": "#1757ac",
} as const;
export type ShareTone = keyof typeof SHARE_COLORS;

export interface WaterfallRow {
  key: string;
  depth: number;
  label: string;
  sublabel?: string;
  offset: number;
  duration: number;
  status: "ok" | "error";
  /** Index into SERIES_COLORS, a share of the whole (`SHARE_COLORS`), or "muted". */
  tone: number | ShareTone | "muted";
  repeat?: number;
  /** More about the row, shown when it is hovered. */
  detail?: string;
}

/** Gantt-style rows: bars positioned by start offset and duration within the total. */
export function Waterfall({
  rows,
  total,
  legend,
  legendTitle,
}: {
  rows: WaterfallRow[];
  total: number;
  legend?: { label: string; tone: WaterfallRow["tone"] }[];
  /** What the legend's colors measure, before its items. */
  legendTitle?: string;
}) {
  const color = (tone: WaterfallRow["tone"]) =>
    typeof tone === "number" ? SERIES_COLORS[tone] : tone === "muted" ? AXIS : SHARE_COLORS[tone];
  return (
    <div>
      {legend && (
        <ul className="mb-2 flex flex-wrap gap-x-3 gap-y-1 text-xs text-ink-2">
          {legendTitle && <li className="w-full sm:w-auto">{legendTitle}</li>}
          {legend.map((l) => (
            <li key={l.label} className="flex items-center gap-1.5">
              <span className="h-2 w-3 rounded-sm" style={{ background: color(l.tone) }} />
              {l.label}
            </li>
          ))}
          <li className="flex items-center gap-1.5">
            <StatusIcon status="error" /> error
          </li>
        </ul>
      )}
      <ul className="space-y-px text-xs">
        {rows.map((r) => (
          <li
            key={r.key}
            title={r.detail}
            className="grid grid-cols-[minmax(0,42%)_1fr_auto] items-center gap-2 rounded px-1 py-0.5 hover:bg-raised/60 sm:grid-cols-[minmax(0,34%)_1fr_auto]"
          >
            <span
              className="flex min-w-0 items-center gap-1"
              style={{ paddingLeft: Math.min(r.depth, 8) * 8 }}
            >
              {r.status === "error" && <StatusIcon status="error" />}
              <span
                className="truncate"
                title={`${r.label}${r.sublabel ? ` · ${r.sublabel}` : ""}${r.detail ? `\n${r.detail}` : ""}`}
              >
                {r.label}
                {r.sublabel && <span className="text-ink-3"> · {r.sublabel}</span>}
                {r.repeat && r.repeat > 1 && <span className="text-warning"> ×{r.repeat}</span>}
              </span>
            </span>
            <span className="relative h-3.5">
              <span
                className={cx("absolute top-0.5 h-2.5 rounded-sm")}
                style={{
                  left: `${total ? (r.offset / total) * 100 : 0}%`,
                  width: `max(2px, ${total ? (r.duration / total) * 100 : 0}%)`,
                  background: r.status === "error" ? "#dc3c3d" : color(r.tone),
                }}
              />
            </span>
            <span className="w-20 text-right text-ink-2 tabular">
              {r.repeat && r.repeat > 1 ? `${duration(r.duration)} each` : duration(r.duration)}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
