import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert, Box, Button, FormControlLabel, Paper, Skeleton, Switch, Table, TableBody, TableCell, TableHead, TableRow, Typography,
} from '@mui/material';
import { useSearchParams } from 'react-router-dom';
import { adminApi, AdminApiError } from './admin-api';
import type { FunnelResponse, RangeKey } from './api-types';
import { FunnelBars, STAGE_LABELS } from './funnel-bars';
import { formatCents, formatDuration, formatRate } from './format';
import { RangePicker, useRange } from './range-picker';

// Visit-level data is needed for the funnel, so the long ranges are not offered.
const RANGES: RangeKey[] = ['7d', '30d', '90d'];
const DEFAULT_RANGE: RangeKey = '30d';
const STEP_NAMES = ['Company', 'Employee', 'Pay period', 'Earnings', 'Template', 'Review'];
const count = (n: number) => n.toLocaleString('en-US');
const TOO_LARGE = 'This range holds too many visits to read live. Choose a shorter range.';
const stepName = (step: number) => STEP_NAMES[step] ?? `Step ${step + 1}`;

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Paper variant="outlined" sx={{ p: 2 }}>
      <Typography variant="h6" component="h2" sx={{ mb: 1 }}>{title}</Typography>
      {children}
    </Paper>
  );
}

function Fact({ label, value, hint }: { label: string; value: React.ReactNode; hint?: string }) {
  return (
    <Box sx={{ display: 'flex', justifyContent: 'space-between', gap: 2, py: 0.5 }}>
      <Typography component="span" color="text.secondary">{label}</Typography>
      <Box sx={{ textAlign: 'right' }}>
        <Typography component="span" sx={{ fontWeight: 600 }}>{value}</Typography>
        {hint && <Typography variant="caption" color="text.secondary" component="span" sx={{ display: 'block' }}>{hint}</Typography>}
      </Box>
    </Box>
  );
}

export default function FunnelPage() {
  const [asked] = useRange(DEFAULT_RANGE);
  // A range the server refuses (typed by hand, or carried over from another page) falls back to the default.
  const range = RANGES.includes(asked) ? asked : DEFAULT_RANGE;
  const [params, setParams] = useSearchParams();
  const compare = params.get('compare') === '1';

  const [data, setData] = useState<FunnelResponse | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const generation = useRef(0);

  const load = useCallback(() => setAttempt(a => a + 1), []);
  useEffect(() => {
    const mine = ++generation.current;
    setError('');
    setData(null);
    adminApi.funnel(range, { compare }).then(
      d => { if (mine === generation.current) setData(d); },
      e => {
        if (mine !== generation.current) return;
        setError(e instanceof AdminApiError ? (e.code === 'RANGE_TOO_LARGE' ? TOO_LARGE : e.message) : 'Could not load the funnel.');
      },
    );
    return () => { generation.current += 1; };
  }, [range, compare, attempt]);

  const update = (next: { range?: RangeKey; compare?: boolean }) => {
    const p = new URLSearchParams(params);
    p.set('range', next.range ?? range);
    if (next.compare ?? compare) p.set('compare', '1'); else p.delete('compare');
    setParams(p, { replace: true });
  };

  return (
    <Box sx={{ display: 'grid', gap: 2 }}>
      <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 1 }}>
        <Typography variant="h4" component="h1">Funnel</Typography>
        <RangePicker options={RANGES} value={range} onChange={r => update({ range: r })} />
      </Box>
      <FormControlLabel
        control={<Switch checked={compare} onChange={e => update({ compare: e.target.checked })} />}
        label="Compare to previous period"
      />
      {error && (
        <Alert severity="error" action={<Button color="inherit" size="small" onClick={load}>Try again</Button>}>
          {error}
        </Alert>
      )}
      {!data && !error && <Skeleton variant="rounded" height={240} aria-label="Loading" />}
      {data && <FunnelBody data={data} compare={compare} />}
    </Box>
  );
}

function FunnelBody({ data, compare }: { data: FunnelResponse; compare: boolean }) {
  const leak = data.biggestLoss;
  const { checkout, draftResumedBuyers: draft } = data;
  return (
    <>
      <Card title="Stages">
        <FunnelBars stages={data.stages} biggestLoss={leak} compare={compare} />
      </Card>
      {leak && (
        <Card title="Biggest leak">
          <Typography>
            {`Between "${STAGE_LABELS[leak.from]}" and "${STAGE_LABELS[leak.to]}": ${formatRate(leak.lost, leak.of)} lost (${count(leak.lost)} of ${count(leak.of)} visits).`}
          </Typography>
        </Card>
      )}
      <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: '1fr 1fr' }, gap: 2 }}>
        <Card title="Speed">
          <Fact label="Median time to pay" value={formatDuration(data.medianSecondsToPay)} hint="From opening the wizard to paying" />
          <Fact
            label="Slowest step"
            value={data.slowestStep ? stepName(data.slowestStep.step) : '—'}
            hint={data.slowestStep ? `${formatDuration(data.slowestStep.medianSeconds)} median to complete` : undefined}
          />
          <Fact
            label="Buyers who resumed a draft" value={formatRate(draft.count, draft.of)}
            hint={`${count(draft.count)} of ${count(draft.of)} buyers`}
          />
        </Card>
        <Card title="Checkout">
          <Fact label="Opened PayPal" value={count(checkout.opened)} />
          <Fact label="PayPal cancelled" value={count(checkout.cancelled)} />
          <Fact label="PayPal failed" value={count(checkout.failed)} />
          <Fact label="Coupons applied" value={count(checkout.couponApplied)} />
          <Fact label="Coupons rejected" value={count(checkout.couponRejected)} />
          <Fact label="Paid but not downloaded" value={count(checkout.paidNotDownloaded)} />
        </Card>
      </Box>
      <Card title="Where people leave the wizard">
        <Box sx={{ overflowX: 'auto' }}>
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>Step</TableCell><TableCell align="right">Left here</TableCell><TableCell align="right">Went back</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {data.exits.map(x => (
                <TableRow key={x.step}>
                  <TableCell>{stepName(x.step)}</TableCell>
                  <TableCell align="right">{count(x.left)}</TableCell>
                  <TableCell align="right">{count(x.wentBack)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Box>
      </Card>
      <Card title="Offers">
        {data.offers.length === 0 ? (
          <Typography color="text.secondary">No offer clicks in this period.</Typography>
        ) : (
          <Box sx={{ overflowX: 'auto' }}>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>Offer</TableCell><TableCell align="right">Clicks</TableCell>
                  <TableCell align="right">Then bought</TableCell><TableCell align="right">Average order</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {data.offers.map(o => (
                  <TableRow key={o.key}>
                    <TableCell>{o.label}</TableCell>
                    <TableCell align="right">{count(o.clicks)}</TableCell>
                    <TableCell align="right" title={`${o.buyers} of ${o.clicks}`}>{formatRate(o.buyers, o.clicks)}</TableCell>
                    <TableCell align="right">{formatCents(o.averageOrderCents)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Box>
        )}
      </Card>
      <Typography variant="body2" color="text.secondary">
        Counts are visits, not people. Bots and opted-out browsers are left out. A stage can be larger than the one before it when visitors resume a saved draft.
      </Typography>
    </>
  );
}
