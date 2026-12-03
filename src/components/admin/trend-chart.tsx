import React, { useState } from 'react';
import { Box, Typography, useTheme } from '@mui/material';
import type { DayPoint } from './api-types';

export interface TrendSeries {
  label: string;
  points: DayPoint[];
  /** A comparison series: drawn grey, thinner and dashed. A NaN value means "no figure that day". */
  muted?: boolean;
}

const W = 720;
const L = 56;
const R = 8;
const T = 8;
const B = 22;

function dayLabel(day: string): string {
  const d = new Date(`${day}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return day;
  return new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' }).format(d);
}

/**
 * A hand-drawn SVG line chart: one y-axis, a crosshair with a tooltip, and a legend only when
 * two series are drawn. The previous-period line differs by weight and dashes, not colour alone.
 * Every point is also in a visually hidden table, for screen readers.
 */
export function TrendChart({ series, format, height = 190 }: {
  series: TrendSeries[];
  format(v: number): string;
  height?: number;
}) {
  const theme = useTheme();
  const [hover, setHover] = useState<number | null>(null);
  const main = series[0];
  const n = main?.points.length ?? 0;
  if (!main || n === 0) return <Typography color="text.secondary">No data for this range.</Typography>;

  // A value that is not a finite number (no earlier figure for that day) is not drawn.
  const valueOf = (s: TrendSeries, i: number): number | null => {
    const v = s.points[i]?.value;
    return typeof v === 'number' && Number.isFinite(v) ? v : null;
  };
  const all = series.flatMap(s => s.points.map((_, i) => valueOf(s, i) ?? 0));
  const max = Math.max(...all) * 1.1 || 1;
  const H = height;
  const x = (i: number) => (n === 1 ? L + (W - L - R) / 2 : L + ((W - L - R) * i) / (n - 1));
  const y = (v: number) => T + (H - T - B) * (1 - v / max);

  const total = main.points.reduce((a, p) => a + (Number.isFinite(p.value) ? p.value : 0), 0);
  const summary = `${main.label}, ${dayLabel(main.points[0].day)} to ${dayLabel(main.points[n - 1].day)}, total ${format(total)}`;

  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    if (!r.width) return;
    const px = ((e.clientX - r.left) / r.width) * W;
    setHover(Math.max(0, Math.min(n - 1, n === 1 ? 0 : Math.round(((px - L) / (W - L - R)) * (n - 1)))));
  };

  const colorOf = (s: TrendSeries) => (s.muted ? theme.palette.text.secondary : theme.palette.primary.main);
  const ticks = [0, 1, 2, 3].map(g => (max * g) / 3);
  const xTicks = Array.from(new Set([0, Math.floor((n - 1) / 2), n - 1]));

  return (
    <Box sx={{ position: 'relative' }}>
      {series.length === 2 && (
        <Box data-testid="chart-legend" sx={{ display: 'flex', gap: 2, mb: 1 }}>
          {series.map(s => (
            <Box key={s.label} sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.75 }}>
              <svg width="24" height="8" aria-hidden>
                <line x1="0" x2="24" y1="4" y2="4" stroke={colorOf(s)} strokeWidth={s.muted ? 1.5 : 2.5} strokeDasharray={s.muted ? '4 3' : undefined} />
              </svg>
              <Typography variant="body2">{s.label}</Typography>
            </Box>
          ))}
        </Box>
      )}
      <svg
        viewBox={`0 0 ${W} ${H}`}
        width="100%"
        role="img"
        aria-label={summary}
        onMouseMove={onMove}
        onMouseLeave={() => setHover(null)}
      >
        {ticks.map((v, g) => (
          <g key={g}>
            <line x1={L} x2={W - R} y1={y(v)} y2={y(v)} stroke={g ? theme.palette.divider : theme.palette.text.disabled} />
            <text x={L - 6} y={y(v) + 4} textAnchor="end" fontSize="11" fill={theme.palette.text.secondary}>{format(v)}</text>
          </g>
        ))}
        {xTicks.map(i => (
          <text key={i} x={x(i)} y={H - 5} fontSize="11" fill={theme.palette.text.secondary}
            textAnchor={i === 0 ? 'start' : i === n - 1 ? 'end' : 'middle'}>{dayLabel(main.points[i].day)}</text>
        ))}
        {series.map(s => {
          const d = s.points
            .map((_, i) => [i, valueOf(s, i)] as const)
            .filter((p): p is readonly [number, number] => p[1] !== null)
            .map(([i, v], k) => `${k ? 'L' : 'M'}${x(i)} ${y(v)}`)
            .join(' ');
          return (
            <path key={s.label} d={d} fill="none" stroke={colorOf(s)} strokeLinejoin="round"
              strokeWidth={s.muted ? 1.5 : 2.5} strokeDasharray={s.muted ? '4 3' : undefined} />
          );
        })}
        {hover !== null && (
          <line x1={x(hover)} x2={x(hover)} y1={T} y2={H - B} stroke={theme.palette.text.secondary} />
        )}
      </svg>
      {hover !== null && (
        <Box
          data-testid="chart-tooltip"
          sx={{
            position: 'absolute', top: 0, left: `${(x(hover) / W) * 100}%`, transform: hover > n / 2 ? 'translateX(-105%)' : 'translateX(5%)',
            bgcolor: 'background.paper', border: 1, borderColor: 'divider', borderRadius: 1, px: 1, py: 0.5,
            pointerEvents: 'none', boxShadow: 1, whiteSpace: 'nowrap',
          }}
        >
          <Typography variant="caption" component="div" sx={{ fontWeight: 600 }}>{dayLabel(main.points[hover].day)}</Typography>
          {series.map(s => {
            const v = valueOf(s, hover);
            return (
              <Typography key={s.label} variant="caption" component="div">
                {s.label}: {v === null ? '—' : format(v)}
              </Typography>
            );
          })}
        </Box>
      )}
      <Box
        component="table"
        aria-label={`${main.label} by day`}
        sx={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clip: 'rect(0 0 0 0)', whiteSpace: 'nowrap' }}
      >
        <thead>
          <tr><th>Day</th>{series.map(s => <th key={s.label}>{s.label}</th>)}</tr>
        </thead>
        <tbody>
          {main.points.map((p, i) => (
            <tr key={p.day}>
              <td>{dayLabel(p.day)}</td>
              {series.map(s => { const v = valueOf(s, i); return <td key={s.label}>{v === null ? '—' : format(v)}</td>; })}
            </tr>
          ))}
        </tbody>
      </Box>
    </Box>
  );
}
