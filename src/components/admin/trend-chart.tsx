import React from 'react';
import { Box, Typography, useTheme } from '@mui/material';
import { LineChart } from '@mui/x-charts/LineChart';

/** `value: null` means "no figure that day": the line breaks there. */
export interface TrendPoint { day: string; value: number | null }
export interface TrendSeries {
  label: string;
  points: TrendPoint[];
  /** A comparison series: drawn grey, thinner and dashed. */
  muted?: boolean;
}

const MAX_TABLE_ROWS = 92;

function dayLabel(day: string, withYear = false): string {
  const d = new Date(`${day}T12:00:00Z`);
  if (Number.isNaN(d.getTime())) return day;
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC', month: 'short', day: 'numeric', ...(withYear ? { year: 'numeric' } : {}),
  }).format(d);
}

/** A round step (1, 2, 5 times a power of ten, never below 1) giving about four intervals. */
export function niceStep(max: number): number {
  const raw = Math.max(max / 4, 1);
  const pow = 10 ** Math.floor(Math.log10(raw));
  const f = raw / pow;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * pow;
}

/** Whole-unit ticks from 0 up to the first step at or over the largest value. */
export function axisTicks(max: number, emptyMax: number): number[] {
  const top = max > 0 ? max : emptyMax;
  const step = niceStep(top);
  const ticks: number[] = [];
  for (let v = 0; v < top + step; v += step) ticks.push(v);
  return ticks;
}

/**
 * Line chart on @mui/x-charts: one y-axis, crosshair tooltip, and a legend only when two series
 * are drawn. The comparison line differs by weight and dashes, not colour alone. A visually
 * hidden table gives screen readers every point (weekly sums are not made: long ranges list the
 * most recent 92 days).
 */
export function TrendChart({ series, format, height = 220, width, emptyMax = 10000, labelOf, unit = 'day' }: {
  series: TrendSeries[];
  format(v: number): string;
  height?: number;
  /** Fixed width in px; leave out to fill the container (a fixed width is for tests, where nothing is measured). */
  width?: number;
  /** Top of the axis while every value is zero. */
  emptyMax?: number;
  /** Text for a point's key on the axis and in the table; leave out for 'YYYY-MM-DD' days (an hourly chart passes its own). */
  labelOf?(key: string): string;
  /** What one point is, for the screen-reader table. */
  unit?: 'day' | 'hour';
}) {
  const theme = useTheme();
  const main = series[0];
  const n = main?.points.length ?? 0;
  if (!main || n === 0) return <Typography color="text.secondary">No data for this range.</Typography>;

  const finite = series.flatMap(s => s.points.map(p => p.value).filter((v): v is number => v !== null && Number.isFinite(v)));
  const ticks = axisTicks(finite.length ? Math.max(...finite) : 0, emptyMax);
  // The year is named only when the days span more than one, so a label is never ambiguous.
  const withYear = new Set(main.points.map(p => p.day.slice(0, 4))).size > 1;
  const label = (day: string) => (labelOf ? labelOf(day) : dayLabel(day, withYear));
  const tickEvery = Math.max(1, Math.ceil(n / 6));
  const total = main.points.reduce((a, p) => a + (p.value ?? 0), 0);
  const summary = `${main.label}, ${label(main.points[0].day)} to ${label(main.points[n - 1].day)}, total ${format(total)}`;
  const tableRows = main.points.slice(-MAX_TABLE_ROWS);
  const offset = n - tableRows.length;
  const cell = (s: TrendSeries, i: number) => {
    const v = s.points[i + offset]?.value;
    return v === null || v === undefined ? '—' : format(v);
  };

  return (
    <Box>
      <Box role="img" aria-label={summary}>
        <LineChart
          height={height}
          width={width}
          hideLegend={series.length < 2}
          xAxis={[{
            scaleType: 'point',
            // Unique values (the ISO day) so no two days share a position; labels are formatted for display.
            data: main.points.map(p => p.day),
            valueFormatter: (v: string) => label(v),
            tickInterval: (_v: string, i: number) => i % tickEvery === 0,
          }]}
          yAxis={[{ min: 0, max: ticks[ticks.length - 1], tickInterval: ticks, valueFormatter: (v: number | null) => (v === null ? '' : format(v)), width: 72 }]}
          series={series.map(s => ({
            label: s.label,
            data: s.points.map(p => (p.value !== null && Number.isFinite(p.value) ? p.value : null)),
            color: s.muted ? theme.palette.text.secondary : theme.palette.primary.main,
            showMark: true,
            connectNulls: false,
            valueFormatter: (v: number | null) => (v === null ? '—' : format(v)),
          }))}
          sx={series.length > 1 ? {
            '& .MuiLineElement-series-1': { strokeDasharray: '4 3', strokeWidth: 1.5 },
          } : undefined}
        />
      </Box>
      <Box
        component="table"
        aria-label={`${main.label} by ${unit}`}
        sx={{ position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clip: 'rect(0 0 0 0)', whiteSpace: 'nowrap' }}
      >
        <thead>
          <tr><th>{unit === 'hour' ? 'Hour' : 'Day'}</th>{series.map(s => <th key={s.label}>{s.label}</th>)}</tr>
        </thead>
        <tbody>
          {tableRows.map((p, i) => (
            <tr key={p.day}>
              <td>{label(p.day)}</td>
              {series.map(s => <td key={s.label}>{cell(s, i)}</td>)}
            </tr>
          ))}
        </tbody>
      </Box>
    </Box>
  );
}
