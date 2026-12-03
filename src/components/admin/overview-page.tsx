import React, { useCallback, useEffect, useState } from 'react';
import { Alert, Box, Button, Link, Paper, Skeleton, Table, TableBody, TableCell, TableHead, TableRow, Typography } from '@mui/material';
import { Link as RouterLink } from 'react-router-dom';
import { adminApi, AdminApiError } from './admin-api';
import { useAdminAuth } from './admin-auth';
import type { OverviewResponse, RangeKey } from './api-types';
import { AttentionPanel } from './attention-panel';
import { BarTable } from './bar-table';
import { formatCents, formatRate, formatWhen } from './format';
import { RangePicker, useRange } from './range-picker';
import { StatTile } from './stat-tile';
import { StatusLabel } from './status-label';
import { TrendChart, TrendSeries } from './trend-chart';

const RANGES: RangeKey[] = ['today', '7d', '30d', '90d', '12m', 'all'];
const KEPT = 'Visitor data is kept for 90 days.';
const TOO_MANY = 'Too many visits in this range to count live.';
const STAGES: Record<string, string> = {
  visited: 'Visited', started: 'Started a stub', review: 'Reached review', paypal: 'Opened PayPal', paid: 'Paid',
};

export default function OverviewPage() {
  const [range, setRange] = useRange('30d');
  const { tz } = useAdminAuth();
  const [data, setData] = useState<OverviewResponse | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  const load = useCallback(() => setAttempt(a => a + 1), []);
  useEffect(() => {
    let alive = true;
    setError('');
    setData(null);
    adminApi.overview(range).then(
      d => { if (alive) setData(d); },
      e => { if (alive) setError(e instanceof AdminApiError ? e.message : 'Could not load the overview.'); },
    );
    return () => { alive = false; };
  }, [range, attempt]);

  return (
    <Box sx={{ display: 'grid', gap: 2 }}>
      <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 1 }}>
        <Typography variant="h4" component="h1">Overview</Typography>
        <RangePicker options={RANGES} value={range} onChange={setRange} />
      </Box>
      {error && (
        <Alert severity="error" action={<Button color="inherit" size="small" onClick={load}>Try again</Button>}>
          {error}
        </Alert>
      )}
      {!data && !error && <Skeleton variant="rounded" height={240} aria-label="Loading" />}
      {data && <OverviewBody data={data} tz={tz || 'America/Los_Angeles'} />}
    </Box>
  );
}

function OverviewBody({ data, tz }: { data: OverviewResponse; tz: string }) {
  // Over the raw-event limit the visitor parts come back null: a dash, and one caption saying why.
  const tooMany = data.tooManyVisits === true;
  const days = data.revenueByDay;
  const hasPrevious = days.some(d => d.previous !== null);
  const series: TrendSeries[] = [{ label: 'Revenue', points: days.map(d => ({ day: d.day, value: d.value })) }];
  if (hasPrevious) {
    series.push({ label: 'Previous period', points: days.map(d => ({ day: d.day, value: d.previous })), muted: true });
  }
  return (
    <>
      <AttentionPanel items={data.attention} />
      <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, 1fr)', lg: 'repeat(3, 1fr)' }, gap: 2 }}>
        <StatTile
          label="Revenue" value={formatCents(data.revenueCents.value)} delta={data.revenueCents}
          hint={data.refundedCents > 0 ? `${formatCents(data.refundedCents)} refunded (${data.refundedOrders} ${data.refundedOrders === 1 ? 'order' : 'orders'})` : undefined}
        />
        <StatTile label="Paid orders" value={data.paidOrders.value} delta={data.paidOrders} />
        <StatTile
          label="Visitors" value={data.visitors ? data.visitors.value : '—'}
          delta={data.visitors ?? undefined} hint={data.visitors || tooMany ? undefined : KEPT}
        />
        <StatTile label="Conversion" value={formatRate(data.conversion.buyers, data.conversion.visitors)} />
        <StatTile label="Average order" value={formatCents(data.averageOrderCents)} />
        <StatTile label="Stubs per order" value={data.stubsPerOrder === null ? '—' : data.stubsPerOrder.toFixed(1)} />
      </Box>
      {tooMany && <Typography variant="body2" color="text.secondary">{TOO_MANY}</Typography>}
      <Paper variant="outlined" sx={{ p: 2 }}>
        <Typography variant="h6" component="h2" sx={{ mb: 1 }}>Revenue by day</Typography>
        <TrendChart series={series} format={formatCents} />
      </Paper>
      <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: '1fr 1fr' }, gap: 2 }}>
        <Paper variant="outlined" sx={{ p: 2 }}>
          <Typography variant="h6" component="h2" sx={{ mb: 1 }}>Funnel</Typography>
          {data.funnel
            ? <BarTable rows={data.funnel.map(f => ({ name: STAGES[f.stage] ?? f.stage, count: f.sessions }))} emptyText="No visits yet." />
            : <Typography color="text.secondary">{tooMany ? '—' : KEPT}</Typography>}
        </Paper>
        <Paper variant="outlined" sx={{ p: 2 }}>
          <Typography variant="h6" component="h2" sx={{ mb: 1 }}>Latest orders</Typography>
          {data.latestOrders.length === 0 ? (
            <Typography color="text.secondary">No orders yet.</Typography>
          ) : (
            <Table size="small">
              <TableHead>
                <TableRow><TableCell>Order</TableCell><TableCell>When</TableCell><TableCell align="right">Amount</TableCell><TableCell>Status</TableCell></TableRow>
              </TableHead>
              <TableBody>
                {data.latestOrders.map(o => (
                  <TableRow key={o.id}>
                    <TableCell><Link component={RouterLink} to={`/admin/orders/${encodeURIComponent(o.id)}`}>{o.id}</Link></TableCell>
                    <TableCell>{formatWhen(o.at, tz)}</TableCell>
                    <TableCell align="right">{formatCents(o.cents)}</TableCell>
                    <TableCell><StatusLabel state={o.state} /></TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </Paper>
      </Box>
      {(data.buyersBySource || tooMany) && (
        <Paper variant="outlined" sx={{ p: 2 }}>
          <Typography variant="h6" component="h2" sx={{ mb: 1 }}>Where buyers came from</Typography>
          {data.buyersBySource ? (
            <BarTable
              rows={data.buyersBySource.map(s => ({ name: s.label, count: s.buyers, secondary: formatCents(s.revenueCents) }))}
              emptyText="No paid orders from tracked visits yet."
            />
          ) : (
            <Typography color="text.secondary">—</Typography>
          )}
        </Paper>
      )}
    </>
  );
}
