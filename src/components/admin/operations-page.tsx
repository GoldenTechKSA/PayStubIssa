import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert, Box, Button, Link, Paper, Skeleton, Table, TableBody, TableCell, TableHead, TableRow, ToggleButton, ToggleButtonGroup, Typography,
} from '@mui/material';
import { Link as RouterLink, useSearchParams } from 'react-router-dom';
import { adminApi, AdminApiError } from './admin-api';
import { useAdminAuth } from './admin-auth';
import type { AuditEvent, AuditRow, OperationsResponse, OpsRange } from './api-types';
import { formatBytes, formatCents, formatDay, formatMs, formatWhen, hourLabels, shortId } from './format';
import { StatTile } from './stat-tile';
import { TrendChart } from './trend-chart';

const RANGES: Array<{ value: OpsRange; label: string }> = [
  { value: '24h', label: '24 hours' },
  { value: '7d', label: '7 days' },
  { value: '30d', label: '30 days' },
];
const DEFAULT_RANGE: OpsRange = '24h';
const EM_DASH = '—';
const count = (n: number) => n.toLocaleString('en-US');

/** Stored text can be long and has no spaces (a route, a user agent): it wraps instead of widening the page. */
const wrapSx = { overflowWrap: 'anywhere', wordBreak: 'break-word' } as const;

const EVENT_WORDS: Record<AuditEvent, string> = {
  login_ok: 'Signed in',
  login_failed: 'Failed sign-in attempt',
  locked_out: 'Locked out after too many failed attempts',
  logout: 'Signed out',
  order_viewed: 'Viewed order',
};

function useOpsRange(): [OpsRange, (r: OpsRange) => void] {
  const [params, setParams] = useSearchParams();
  const raw = params.get('range');
  // Any other value (typed by hand, or carried over from another admin page) is the default, and is never sent.
  const value = RANGES.some(r => r.value === raw) ? (raw as OpsRange) : DEFAULT_RANGE;
  const set = (r: OpsRange) => {
    const next = new URLSearchParams(params);
    next.set('range', r);
    setParams(next, { replace: true });
  };
  return [value, set];
}

export default function OperationsPage() {
  const [range, setRange] = useOpsRange();
  const { tz } = useAdminAuth();
  const [data, setData] = useState<OperationsResponse | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const generation = useRef(0);

  const load = useCallback(() => setAttempt(a => a + 1), []);
  useEffect(() => {
    const mine = ++generation.current;
    setError('');
    setData(null);
    adminApi.operations(range).then(
      d => { if (mine === generation.current) setData(d); },
      e => {
        if (mine !== generation.current) return;
        setError(e instanceof AdminApiError ? e.message : 'Could not load the operations figures.');
      },
    );
    return () => { generation.current += 1; };
  }, [range, attempt]);

  return (
    <Box sx={{ display: 'grid', gap: 2 }}>
      <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 1 }}>
        <Typography variant="h4" component="h1">Operations</Typography>
        <ToggleButtonGroup
          exclusive size="small" value={range} aria-label="Date range"
          onChange={(_, r: OpsRange | null) => { if (r) setRange(r); }}
        >
          {RANGES.map(r => <ToggleButton key={r.value} value={r.value}>{r.label}</ToggleButton>)}
        </ToggleButtonGroup>
      </Box>
      {error && (
        <Alert severity="error" action={<Button color="inherit" size="small" onClick={load}>Try again</Button>}>
          {error}
        </Alert>
      )}
      {!data && !error && <Skeleton variant="rounded" height={240} aria-label="Loading" />}
      {data && <OperationsBody data={data} tz={tz || 'America/Los_Angeles'} />}
    </Box>
  );
}

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Paper variant="outlined" sx={{ p: 2, minWidth: 0 }}>
      <Typography variant="h6" component="h2" sx={{ mb: 1 }}>{title}</Typography>
      {children}
    </Paper>
  );
}

/** A coloured dot and a word: the word carries the meaning. */
function Health({ ok, good, bad }: { ok: boolean; good: string; bad: string }) {
  return (
    <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.75 }}>
      <Box component="span" aria-hidden sx={{ width: 10, height: 10, borderRadius: '50%', bgcolor: ok ? 'success.main' : 'warning.main' }} />
      {ok ? good : bad}
    </Box>
  );
}

function Caption({ children }: { children: React.ReactNode }) {
  return <Typography variant="caption" color="text.secondary" component="p" sx={{ mt: 1 }}>{children}</Typography>;
}

function daysText(days: string[]): string {
  if (days.length === 0) return EM_DASH;
  if (days.length === 1) return formatDay(days[0]);
  if (days.length === 2) return `${formatDay(days[0])} and ${formatDay(days[1])}`;
  return `${formatDay(days[0])} to ${formatDay(days[days.length - 1])}`;
}

function describeEvent(row: AuditRow): string {
  return EVENT_WORDS[row.event] ?? String(row.event);
}

function OperationsBody({ data, tz }: { data: OperationsResponse; tz: string }) {
  const { api, pageLoad, storage, checkout, paypal } = data;
  const hourly = data.range === '24h';
  const restartsText = api.restarts > 0 ? `${count(api.restarts)} ${api.restarts === 1 ? 'restart' : 'restarts'} in this period` : undefined;
  const diskText = storage.diskUsedShare === null ? EM_DASH : `${Math.round(storage.diskUsedShare * 100)}%`;
  const errorRateText = api.errorRate === null ? EM_DASH : `${(api.errorRate * 100).toFixed(1)}%`;
  // Hourly buckets are UTC hours, labelled in the admin time zone: exact for whole-hour zones.
  const hourText = hourly ? new Map(hourLabels(data.errorsOverTime.map(p => p.at), tz).map((l, i) => [data.errorsOverTime[i].at, l])) : null;
  const series = [
    { label: 'In the browser', points: data.errorsOverTime.map(p => ({ day: p.at, value: p.browser })) },
    { label: 'On the server', points: data.errorsOverTime.map(p => ({ day: p.at, value: p.server })), muted: true },
  ];
  const counts: Array<[string, number, string?]> = [
    ['Orders started', checkout.ordersStarted],
    ['Payments captured', checkout.captured],
    ['Captures that failed', checkout.captureFailed],
    ['Orders that could not be created', checkout.createFailed],
    ['PayPal buttons that failed to load', checkout.buttonsFailed],
    ['PDFs made', checkout.pdfGenerated],
    ['PDFs that failed', checkout.pdfFailed, checkout.pdfFailedAboveNormal ? 'above normal' : undefined],
    ['"Not the stub you paid for" shown', checkout.mismatchShown],
  ];
  return (
    <>
      <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: 'repeat(2, 1fr)', lg: 'repeat(3, 1fr)' }, gap: 2 }}>
        <StatTile
          label="API"
          value={`Running since ${api.startedAt ? formatWhen(api.startedAt, tz) : EM_DASH}`}
          hint={restartsText}
        />
        <StatTile
          label="Server errors" value={errorRateText}
          hint={`${count(api.errors5xx)} of ${count(api.requests)} requests`}
        />
        <StatTile
          label="API speed" value={api.p50Ms === null ? EM_DASH : `${formatMs(api.p50Ms)} typical`}
          hint={`Slowest 1 in 20: ${formatMs(api.p95Ms)}`}
        />
        <StatTile
          label="Page load"
          value={pageLoad.tooMany || pageLoad.p50Ms === null ? EM_DASH : `${formatMs(pageLoad.p50Ms)} typical`}
          hint={pageLoad.tooMany ? undefined : `Slowest 1 in 4: ${formatMs(pageLoad.p75Ms)}${pageLoad.samples === null ? '' : ` (${count(pageLoad.samples)} page loads)`}`}
        />
        <StatTile label="Database" value={formatBytes(storage.databaseBytes)} hint={`Server memory in use: ${formatBytes(storage.processRssBytes)}`} />
        <StatTile label="Disk used" value={diskText} />
      </Box>
      {pageLoad.tooMany && <Caption>Too many page loads in this range to measure live.</Caption>}

      <Card title="Errors over time">
        <TrendChart
          series={series} format={v => count(v)} emptyMax={10}
          labelOf={hourText ? (k => hourText.get(k) ?? k) : undefined} unit={hourly ? 'hour' : 'day'}
        />
      </Card>

      <Card title="Checkout health">
        <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 2, mb: 1 }}>
          <Typography component="span">{`PayPal ${paypal.env}`}</Typography>
          <Health ok={paypal.webhookConfigured} good="Webhook set up" bad="Webhook not set up" />
          <Typography component="span" color="text.secondary">
            {`Last webhook event: ${paypal.lastWebhookAt ? formatWhen(paypal.lastWebhookAt, tz) : EM_DASH}`}
          </Typography>
        </Box>
        <Table size="small">
          <TableBody>
            {counts.map(([label, n, note]) => (
              <TableRow key={label}>
                <TableCell>{label}</TableCell>
                <TableCell align="right">{note ? `${count(n)} (${note})` : count(n)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Card>

      <Card title="Top errors">
        {data.topErrorsTooMany ? (
          <Typography color="text.secondary">Too many errors in this range to list live. Choose a shorter range.</Typography>
        ) : data.topErrors.length === 0 ? (
          <Typography color="text.secondary">No errors in this range.</Typography>
        ) : (
          <Box sx={{ overflowX: 'auto' }}>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>Code</TableCell><TableCell>Name</TableCell><TableCell>Message</TableCell>
                  <TableCell align="right">Times</TableCell><TableCell align="right">Visits</TableCell><TableCell>Last seen</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {data.topErrors.map((e, i) => (
                  <TableRow key={`${e.code}:${i}`}>
                    <TableCell>{`[${e.code}]`}</TableCell>
                    <TableCell sx={wrapSx}>{e.name}</TableCell>
                    <TableCell sx={{ ...wrapSx, maxWidth: 360 }}>{e.message}</TableCell>
                    <TableCell align="right">{count(e.count)}</TableCell>
                    <TableCell align="right">{count(e.sessions)}</TableCell>
                    <TableCell>{formatWhen(e.lastAt, tz)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Box>
        )}
      </Card>

      <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: '1fr 1fr' }, gap: 2 }}>
        <Card title="PayPal webhook events">
          {data.webhookEvents.length === 0 ? (
            <Typography color="text.secondary">No webhook events yet.</Typography>
          ) : (
            <Box sx={{ overflowX: 'auto' }}>
              <Table size="small">
                <TableHead>
                  <TableRow>
                    <TableCell>When</TableCell><TableCell>Event</TableCell><TableCell>Outcome</TableCell><TableCell align="right">Amount</TableCell>
                  </TableRow>
                </TableHead>
                <TableBody>
                  {data.webhookEvents.map((w, i) => (
                    <TableRow key={`${w.at}:${i}`}>
                      <TableCell>{formatWhen(w.at, tz)}</TableCell>
                      <TableCell sx={wrapSx}>{w.eventType}</TableCell>
                      <TableCell sx={wrapSx}>{w.outcome}</TableCell>
                      <TableCell align="right">{formatCents(w.cents)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </Box>
          )}
        </Card>

        <Card title="Telemetry intake">
          <Table size="small">
            <TableBody>
              <TableRow><TableCell>Webhook events refused</TableCell><TableCell align="right">{count(data.intake.webhookRejected)}</TableCell></TableRow>
              <TableRow><TableCell>Telemetry batches refused</TableCell><TableCell align="right">{count(data.intake.batchesRejected)}</TableCell></TableRow>
              <TableRow><TableCell>Values removed for privacy</TableCell><TableCell align="right">{count(data.intake.scrubbed)}</TableCell></TableRow>
            </TableBody>
          </Table>
          <Caption>{`Batches refused and values removed are daily counters covering ${daysText(data.intake.days)}; webhook events refused cover the chosen range.`}</Caption>
        </Card>
      </Box>

      <Card title="Slowest routes">
        {data.slowRoutes.length === 0 ? (
          <Typography color="text.secondary">No requests measured in this range.</Typography>
        ) : (
          <Box sx={{ overflowX: 'auto' }}>
            <Table size="small">
              <TableHead>
                <TableRow>
                  <TableCell>Route</TableCell><TableCell align="right">Requests</TableCell>
                  <TableCell align="right">Slowest 1 in 20</TableCell><TableCell align="right">Server errors</TableCell>
                </TableRow>
              </TableHead>
              <TableBody>
                {data.slowRoutes.map(r => (
                  <TableRow key={r.route}>
                    <TableCell sx={wrapSx}>{r.route === 'unmatched' ? 'No matching route' : r.route}</TableCell>
                    <TableCell align="right">{count(r.requests)}</TableCell>
                    <TableCell align="right">{formatMs(r.p95Ms)}</TableCell>
                    <TableCell align="right">{count(r.errors5xx)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Box>
        )}
        {data.slowRoutes.some(r => r.route === 'unmatched') && (
          <Caption>No matching route counts requests that matched no route, and also requests turned away before routing (rate-limited, or with a malformed body).</Caption>
        )}
      </Card>

      <Card title="Admin sign-in log">
        {data.audit.length === 0 ? (
          <Typography color="text.secondary">Nothing recorded yet.</Typography>
        ) : (
          <Box sx={{ overflowX: 'auto' }}>
            <Table size="small">
              <TableHead>
                <TableRow><TableCell>When</TableCell><TableCell>What happened</TableCell><TableCell>IP address</TableCell><TableCell>Browser</TableCell></TableRow>
              </TableHead>
              <TableBody>
                {data.audit.map((a, i) => (
                  <TableRow key={`${a.at}:${i}`}>
                    <TableCell>{formatWhen(a.at, tz)}</TableCell>
                    <TableCell sx={wrapSx}>
                      {describeEvent(a)}
                      {a.event === 'order_viewed' && a.orderId && (
                        <>
                          {' '}
                          <Link component={RouterLink} to={`/admin/orders/${encodeURIComponent(a.orderId)}`} title={a.orderId}>{shortId(a.orderId)}</Link>
                        </>
                      )}
                    </TableCell>
                    <TableCell sx={wrapSx}>{a.ip ?? EM_DASH}</TableCell>
                    <TableCell sx={{ ...wrapSx, maxWidth: 360 }}>{a.userAgent ?? EM_DASH}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Box>
        )}
      </Card>

      <Card title="Data retention">
        <Table size="small">
          <TableBody>
            <TableRow><TableCell>Oldest telemetry</TableCell><TableCell>{data.retention.oldestTelemetryDay ? formatDay(data.retention.oldestTelemetryDay) : EM_DASH}</TableCell></TableRow>
            <TableRow><TableCell>Oldest order</TableCell><TableCell>{data.retention.oldestOrderAt ? formatWhen(data.retention.oldestOrderAt, tz) : EM_DASH}</TableCell></TableRow>
            <TableRow><TableCell>Last clean-up</TableCell><TableCell>{data.retention.lastPrune ? formatWhen(data.retention.lastPrune, tz) : EM_DASH}</TableCell></TableRow>
            <TableRow><TableCell>Last daily roll-up</TableCell><TableCell>{data.retention.lastRollup ? formatWhen(data.retention.lastRollup, tz) : EM_DASH}</TableCell></TableRow>
          </TableBody>
        </Table>
      </Card>
    </>
  );
}
