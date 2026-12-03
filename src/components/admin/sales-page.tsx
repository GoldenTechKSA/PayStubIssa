import React, { useCallback, useEffect, useState } from 'react';
import { Alert, Box, Button, Link, Paper, Skeleton, Table, TableBody, TableCell, TableHead, TableRow, Typography } from '@mui/material';
import { adminApi, AdminApiError } from './admin-api';
import type { RangeKey, SalesResponse } from './api-types';
import { BarTable } from './bar-table';
import { formatCents, formatRate } from './format';
import { RangePicker, useRange } from './range-picker';
import { StatTile } from './stat-tile';
import { TrendChart, TrendSeries } from './trend-chart';
import { templateKeyOf } from '../../utils/template-key';

const RANGES: RangeKey[] = ['7d', '30d', '90d', '12m', 'all'];
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const DASH = '—';

/** A rate the server worked out, shown as a percent through the shared formatter; null stays a dash. */
// The 10000 denominator is far above formatRate's minimum sample, so it never answers with a dash by itself.
function percent(rate: number | null): string {
  return rate === null ? DASH : formatRate(Math.round(rate * 10000), 10000, 1);
}

/** template key → gallery title; null when the gallery list could not be read. */
function useTemplateTitles(): Record<string, string> | null {
  const [titles, setTitles] = useState<Record<string, string> | null>(null);
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const res = await fetch('/configs/template-configs.json');
        if (!res.ok) return;
        const list = (await res.json()) as Array<{ configFile?: string; title?: string }>;
        const map: Record<string, string> = {};
        for (const t of list) {
          const key = templateKeyOf(t.configFile);
          if (key) map[key] = t.title || key;
        }
        if (alive) setTitles(map);
      } catch {
        // The page still works with the raw keys.
      }
    })();
    return () => { alive = false; };
  }, []);
  return titles;
}

export default function SalesPage() {
  const [range, setRange] = useRange('30d');
  const [data, setData] = useState<SalesResponse | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const titles = useTemplateTitles();

  const load = useCallback(() => setAttempt(a => a + 1), []);
  useEffect(() => {
    let alive = true;
    setError('');
    setData(null);
    adminApi.sales(range).then(
      d => { if (alive) setData(d); },
      e => { if (alive) setError(e instanceof AdminApiError ? e.message : 'Could not load sales.'); },
    );
    return () => { alive = false; };
  }, [range, attempt]);

  return (
    <Box sx={{ display: 'grid', gap: 2 }}>
      <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 1 }}>
        <Typography variant="h4" component="h1">Sales</Typography>
        <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }}>
          <Link href={adminApi.ordersCsvUrl(range)} download>Export CSV</Link>
          <RangePicker options={RANGES} value={range} onChange={setRange} />
        </Box>
      </Box>
      {error && (
        <Alert severity="error" action={<Button color="inherit" size="small" onClick={load}>Try again</Button>}>
          {error}
        </Alert>
      )}
      {!data && !error && <Skeleton variant="rounded" height={240} aria-label="Loading" />}
      {data && <SalesBody data={data} titles={titles} />}
    </Box>
  );
}

function SalesBody({ data, titles }: { data: SalesResponse; titles: Record<string, string> | null }) {
  const days = data.revenueByDay;
  const hasPrevious = days.some(d => d.previous !== null);
  const series: TrendSeries[] = [{ label: 'This period', points: days.map(d => ({ day: d.day, value: d.value })) }];
  if (hasPrevious) {
    series.push({ label: 'Previous period', points: days.map(d => ({ day: d.day, value: d.previous })), muted: true });
  }
  const d = data.dispute;
  return (
    <>
      <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, 1fr)', lg: 'repeat(3, 1fr)' }, gap: 2 }}>
        <StatTile label="Gross sales" value={formatCents(data.grossCents.value)} delta={data.grossCents} />
        <StatTile
          label="Refunded / reversed" value={formatCents(data.refundedCents)}
          hint={`${data.refundedOrders} ${data.refundedOrders === 1 ? 'order' : 'orders'}`}
        />
        <StatTile
          label="Net sales"
          value={formatCents(data.feesCents === null ? data.netCents : data.netCents - data.feesCents)}
          hint={data.feesCents === null ? 'before PayPal fees' : `after PayPal fees of ${formatCents(data.feesCents)}`}
        />
        <StatTile
          label="Paid orders" value={data.paidOrders.value} delta={data.paidOrders}
          hint={data.corrections > 0 ? `+ ${data.corrections} free ${data.corrections === 1 ? 'correction' : 'corrections'}` : undefined}
        />
        <StatTile
          label="Stubs sold" value={data.stubs}
          hint={data.stubsPerOrder === null ? undefined : `${data.stubsPerOrder.toFixed(1)} per order`}
        />
        <StatTile
          label="Coupon discounts" value={formatCents(data.couponDiscountCents)}
          hint={`${data.couponOrders} ${data.couponOrders === 1 ? 'order' : 'orders'}`}
        />
      </Box>
      <Paper variant="outlined" sx={{ p: 2 }}>
        <Typography variant="h6" component="h2" sx={{ mb: 1 }}>Sales by day</Typography>
        <TrendChart series={series} format={formatCents} />
      </Paper>
      <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: '1fr 1fr' }, gap: 2 }}>
        <Paper variant="outlined" sx={{ p: 2 }}>
          <Typography variant="h6" component="h2" sx={{ mb: 1 }}>Order size</Typography>
          <BarTable
            rows={data.tiers.map(t => ({ name: t.label, count: t.orders, secondary: formatCents(t.cents) }))}
            emptyText="No paid orders in this period."
          />
        </Paper>
        <Paper variant="outlined" sx={{ p: 2 }}>
          <Typography variant="h6" component="h2" sx={{ mb: 1 }}>Coupons</Typography>
          <BarTable
            rows={data.coupons.map(c => ({ name: c.label, count: c.orders, secondary: `${formatCents(c.cents)} sold, ${formatCents(c.discountCents)} off` }))}
            emptyText="No coupons used in this period."
          />
        </Paper>
        <Paper variant="outlined" sx={{ p: 2 }}>
          <Typography variant="h6" component="h2" sx={{ mb: 1 }}>Orders by weekday</Typography>
          <BarTable
            rows={[...data.weekdays].sort((a, b) => a.day - b.day).map(w => ({ name: WEEKDAYS[w.day], count: w.orders }))}
            emptyText="No paid orders in this period."
          />
        </Paper>
        <Paper variant="outlined" sx={{ p: 2 }}>
          <Typography variant="h6" component="h2" sx={{ mb: 1 }}>Correction codes</Typography>
          <Box sx={{ display: 'flex', gap: 4 }}>
            {([['Issued', data.correctionCodes.issued], ['Used', data.correctionCodes.used], ['Expired', data.correctionCodes.expired]] as const).map(([label, n]) => (
              <Box key={label}>
                <Typography variant="body2" color="text.secondary">{label}</Typography>
                <Typography variant="h5" component="p">{n}</Typography>
              </Box>
            ))}
          </Box>
        </Paper>
      </Box>
      <TemplatesCard rows={data.templates} titles={titles} />
      <Paper variant="outlined" sx={{ p: 2 }}>
        <Typography variant="h6" component="h2" sx={{ mb: 1 }}>Dispute risk</Typography>
        <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
          <Box>
            <Typography variant="body2" color="text.secondary">Disputed share of sales</Typography>
            <Typography variant="h5" component="p">{percent(d.rate)}</Typography>
            <Typography variant="caption" color="text.secondary">
              Threshold {percent(d.thresholdRate)}; {d.disputes} {d.disputes === 1 ? 'dispute' : 'disputes'}, {d.reversals} {d.reversals === 1 ? 'reversal' : 'reversals'}
            </Typography>
          </Box>
          <Box>
            <Typography variant="body2" color="text.secondary">Refund rate</Typography>
            <Typography variant="h5" component="p">{percent(d.refundRate)}</Typography>
            <Typography variant="caption" color="text.secondary">{d.refunds} {d.refunds === 1 ? 'refund' : 'refunds'}</Typography>
          </Box>
        </Box>
        <Typography variant="body2" color="text.secondary" sx={{ mt: 1 }}>
          Estimate. PayPal&apos;s Resolution Center is the authority.
        </Typography>
      </Paper>
    </>
  );
}

function TemplatesCard({ rows, titles }: { rows: SalesResponse['templates']; titles: Record<string, string> | null }) {
  const named = rows.filter(r => r.templateKey !== null);
  const unnamed = rows.find(r => r.templateKey === null);
  const chosen = new Set(named.map(r => r.templateKey));
  const notChosen = titles ? Object.keys(titles).filter(k => !chosen.has(k)).map(k => titles[k]) : [];
  return (
    <Paper variant="outlined" sx={{ p: 2 }}>
      <Typography variant="h6" component="h2" sx={{ mb: 1 }}>Templates</Typography>
      {named.length === 0 && <Typography color="text.secondary">Template names are recorded from this release on.</Typography>}
      {rows.length > 0 && (
        <Table size="small">
          <TableHead>
            <TableRow>
              <TableCell>Template</TableCell>
              <TableCell align="right">Confirmed</TableCell>
              <TableCell align="right">Paid</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {named.map(r => (
              <TableRow key={r.templateKey}>
                <TableCell>{(titles && titles[r.templateKey as string]) || r.templateKey}</TableCell>
                <TableCell align="right">{r.confirmed === null ? DASH : r.confirmed}</TableCell>
                <TableCell align="right">{r.paid}</TableCell>
              </TableRow>
            ))}
            {unnamed && (
              <TableRow>
                <TableCell>Before tracking by name</TableCell>
                <TableCell align="right">{unnamed.confirmed === null ? DASH : unnamed.confirmed}</TableCell>
                <TableCell align="right">{unnamed.paid}</TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      )}
      {notChosen.length > 0 && (
        <Box sx={{ mt: 2 }}>
          <Typography variant="subtitle2" component="h3">Not chosen in this period</Typography>
          <Typography variant="body2" color="text.secondary">{notChosen.join(', ')}</Typography>
        </Box>
      )}
    </Paper>
  );
}
