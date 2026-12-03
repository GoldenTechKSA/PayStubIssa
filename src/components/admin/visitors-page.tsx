import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert, Box, Button, FormControlLabel, Paper, Skeleton, Switch, Table, TableBody, TableCell, TableHead, TableRow, Typography,
} from '@mui/material';
import { useSearchParams } from 'react-router-dom';
import { adminApi, AdminApiError } from './admin-api';
import type { Device, RangeKey, SourceRow, VisitorsResponse } from './api-types';
import { BarTable } from './bar-table';
import { FilterSelect } from './filter-select';
import { formatCents, formatDay, formatDuration, formatRate } from './format';
import { RangePicker, useRange } from './range-picker';
import { StatTile } from './stat-tile';
import { TrendChart, TrendSeries } from './trend-chart';
import { isOptedOut, setOptedOut } from '../../utils/telemetry-optout';

const RANGES: RangeKey[] = ['7d', '30d', '90d', '12m', 'all'];
const DEVICES: Array<{ value: Device; label: string }> = [
  { value: 'phone', label: 'Phone' },
  { value: 'tablet', label: 'Tablet' },
  { value: 'desktop', label: 'Desktop' },
  { value: 'unknown', label: 'Unknown' },
];
// 64 characters, as sources are stored (the server refuses a longer filter).
const SOURCE_RE = /^[a-z0-9:._-]{1,64}$/;
const TOO_LARGE = 'This range holds too many visits to read live. Choose a shorter range, or 12 months, which reads the stored daily totals.';
const isRollup = (r: RangeKey) => r === '12m' || r === 'all';
const count = (n: number) => n.toLocaleString('en-US');

function hourLabel(h: number): string {
  return `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? 'am' : 'pm'}`;
}

export default function VisitorsPage() {
  const [range] = useRange('30d');
  const [params, setParams] = useSearchParams();
  const rollup = isRollup(range);
  const rawDevice = params.get('device') ?? '';
  const rawSource = params.get('source') ?? '';
  // On the long ranges the server has no visit rows to filter, so a stale filter in the address is ignored.
  const device = !rollup && DEVICES.some(d => d.value === rawDevice) ? (rawDevice as Device) : '';
  const source = !rollup && SOURCE_RE.test(rawSource) ? rawSource : '';

  const [data, setData] = useState<VisitorsResponse | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const generation = useRef(0);
  // The sources the filter can pick: remembered from the last unfiltered answer, since a filtered one lists only itself.
  const [sourceOptions, setSourceOptions] = useState<SourceRow[]>([]);

  const load = useCallback(() => setAttempt(a => a + 1), []);
  useEffect(() => {
    const mine = ++generation.current;
    setError('');
    setData(null);
    adminApi.visitors(range, { ...(device ? { device } : {}), ...(source ? { source } : {}) }).then(
      d => {
        if (mine !== generation.current) return;
        setData(d);
        if (!device && !source && !d.fromRollup) setSourceOptions([...d.sources, ...d.campaigns]);
      },
      e => {
        if (mine !== generation.current) return;
        setError(e instanceof AdminApiError ? (e.code === 'RANGE_TOO_LARGE' ? TOO_LARGE : e.message) : 'Could not load the visitors.');
      },
    );
    return () => { generation.current += 1; };
  }, [range, device, source, attempt]);

  const update = (next: { range?: RangeKey; device?: string; source?: string }) => {
    const r = next.range ?? range;
    const p = new URLSearchParams(params);
    p.set('range', r);
    // A filter cannot ride along to the long ranges: clear it here rather than send a request the server refuses.
    const d = isRollup(r) ? '' : next.device ?? device;
    const s = isRollup(r) ? '' : next.source ?? source;
    if (d) p.set('device', d); else p.delete('device');
    if (s) p.set('source', s); else p.delete('source');
    setParams(p, { replace: true });
  };

  const [optedOut, setOptedOutState] = useState(isOptedOut);
  const sourceChoices = sourceOptions.some(o => o.source === source) || !source
    ? sourceOptions
    : [...sourceOptions, { source, label: source } as SourceRow];

  return (
    <Box sx={{ display: 'grid', gap: 2 }}>
      <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 1 }}>
        <Typography variant="h4" component="h1">Visitors</Typography>
        <RangePicker options={RANGES} value={range} onChange={r => update({ range: r })} />
      </Box>
      <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 2 }}>
        <FilterSelect label="Device" value={device} disabled={rollup} options={DEVICES} onChange={v => update({ device: v })} />
        <FilterSelect
          label="Source" value={source} disabled={rollup}
          options={sourceChoices.map(o => ({ value: o.source, label: o.label }))}
          onChange={v => update({ source: v })}
        />
        {rollup && (
          <Typography variant="body2" color="text.secondary">Filters need visit-level data, which is kept for 90 days.</Typography>
        )}
        <FormControlLabel
          sx={{ ml: { sm: 'auto' } }}
          control={<Switch checked={optedOut} onChange={e => { setOptedOut(e.target.checked); setOptedOutState(e.target.checked); }} />}
          label="Don't count this browser"
        />
      </Box>
      {error && (
        <Alert severity="error" action={<Button color="inherit" size="small" onClick={load}>Try again</Button>}>
          {error}
        </Alert>
      )}
      {!data && !error && <Skeleton variant="rounded" height={240} aria-label="Loading" />}
      {data && <VisitorsBody data={data} />}
    </Box>
  );
}

function SourceTable({ rows, emptyText }: { rows: SourceRow[]; emptyText: string }) {
  if (rows.length === 0) return <Typography color="text.secondary">{emptyText}</Typography>;
  return (
    <Box sx={{ overflowX: 'auto' }}>
      <Table size="small">
        <TableHead>
          <TableRow>
            <TableCell>Source</TableCell>
            <TableCell align="right">Visits</TableCell>
            <TableCell align="right">Started</TableCell>
            <TableCell align="right">Bought</TableCell>
            <TableCell align="right">Revenue</TableCell>
          </TableRow>
        </TableHead>
        <TableBody>
          {rows.map(r => (
            <TableRow key={r.source}>
              <TableCell>{r.label}</TableCell>
              <TableCell align="right">{count(r.sessions)}</TableCell>
              <TableCell align="right" title={`${r.started} of ${r.sessions}`}>{formatRate(r.started, r.sessions)}</TableCell>
              <TableCell align="right" title={`${r.buyers} of ${r.sessions}`}>{formatRate(r.buyers, r.sessions)}</TableCell>
              <TableCell align="right">{formatCents(r.revenueCents)}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Box>
  );
}

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Paper variant="outlined" sx={{ p: 2 }}>
      <Typography variant="h6" component="h2" sx={{ mb: 1 }}>{title}</Typography>
      {children}
    </Paper>
  );
}

function VisitorsBody({ data }: { data: VisitorsResponse }) {
  const series: TrendSeries[] = [
    { label: 'Visitors', points: data.byDay.map(d => ({ day: d.day, value: d.visitors })) },
    { label: 'Started a stub', points: data.byDay.map(d => ({ day: d.day, value: d.started })), muted: true },
  ];
  const share = data.onePageShare;
  const buyers = data.returningBuyers;
  const deviceName = (d: Device) => DEVICES.find(x => x.value === d)?.label ?? d;
  return (
    <>
      {data.partial && (
        <Alert severity="info">Some days in this range have no stored figures, so the totals may be low.</Alert>
      )}
      {data.untrackedBefore && (
        <Alert severity="info">{`Traffic source and device are recorded from ${formatDay(data.untrackedBefore)}; earlier visits show as Unknown.`}</Alert>
      )}
      <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, 1fr)', lg: 'repeat(3, 1fr)' }, gap: 2 }}>
        <StatTile
          label="Visitors" value={count(data.visitors.value)} delta={data.visitors}
          hint={data.visitorsPartial ? 'Some months have no stored monthly figure and are not counted.' : undefined}
        />
        <StatTile label="Visits" value={count(data.sessions)} />
        <StatTile label="New visitors" value={count(data.newVisitors)} hint={`${count(data.returningVisitors)} returning`} />
        <StatTile label="Pages per visit" value={data.pagesPerSession === null ? '—' : data.pagesPerSession.toFixed(1)} />
        <StatTile label="Median visit length" value={formatDuration(data.medianSessionSeconds)} />
        <StatTile
          label="Left after one page" value={formatRate(share.count, share.of)}
          hint={`${count(share.count)} of ${count(share.of)} visits`}
        />
        <StatTile
          label="Returning buyers" value={buyers ? formatRate(buyers.count, buyers.of) : '—'}
          hint={buyers ? `${count(buyers.count)} of ${count(buyers.of)} buyers` : undefined}
        />
      </Box>
      <Card title={data.fromRollup ? 'Visitors by month' : 'Visitors by day'}>
        <TrendChart series={series} format={v => count(v)} emptyMax={10} />
      </Card>
      <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: '1fr 1fr' }, gap: 2 }}>
        <Card title="Devices">
          {data.devices.length === 0 ? (
            <Typography color="text.secondary">No visits in this period.</Typography>
          ) : (
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>Device</TableCell><TableCell align="right">Visits</TableCell>
                  <TableCell align="right">Buyers</TableCell><TableCell align="right">Bought</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {data.devices.map(d => (
                  <TableRow key={d.device}>
                    <TableCell>{deviceName(d.device)}</TableCell>
                    <TableCell align="right">{count(d.sessions)}</TableCell>
                    <TableCell align="right">{count(d.buyers)}</TableCell>
                    <TableCell align="right" title={`${d.buyers} of ${d.sessions}`}>{formatRate(d.buyers, d.sessions)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </Card>
        {data.hours && (
          <Card title="Visits by hour">
            <BarTable rows={data.hours.map((n, h) => ({ name: hourLabel(h), count: n }))} emptyText="No visits in this period." />
          </Card>
        )}
      </Box>
      <Card title="Sources">
        <SourceTable rows={data.sources} emptyText="No visits in this period." />
        {data.fromRollup && (
          <Typography variant="caption" color="text.secondary" component="p" sx={{ mt: 1 }}>
            In long ranges, sources that fewer than 3 visitors came from on a day are grouped under Other.
          </Typography>
        )}
      </Card>
      <Card title="Campaigns">
        <SourceTable rows={data.campaigns} emptyText="No campaign visits in this period." />
      </Card>
      <Card title="Pages">
        {data.pages.length === 0 ? (
          <Typography color="text.secondary">No page views in this period.</Typography>
        ) : (
          <Box sx={{ overflowX: 'auto' }}>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>Page</TableCell><TableCell align="right">Views</TableCell>
                  <TableCell align="right">Landings</TableCell><TableCell align="right">Exits</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {data.pages.map(p => (
                  <TableRow key={p.path}>
                    <TableCell>{p.path}</TableCell>
                    <TableCell align="right">{count(p.views)}</TableCell>
                    <TableCell align="right">{count(p.landings)}</TableCell>
                    <TableCell align="right">{p.exits === null ? '—' : count(p.exits)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Box>
        )}
      </Card>
      <Typography variant="body2" color="text.secondary">
        Bots and opted-out browsers are left out. Returning buyers are counted per browser.
      </Typography>
    </>
  );
}
