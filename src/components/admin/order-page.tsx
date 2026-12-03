import React, { useCallback, useEffect, useState } from 'react';
import {
  Alert, Box, Button, Chip, Link, Paper, Skeleton, Table, TableBody, TableCell, TableHead, TableRow, Typography,
} from '@mui/material';
import { Link as RouterLink, useParams } from 'react-router-dom';
import { adminApi, AdminApiError } from './admin-api';
import { useAdminAuth } from './admin-auth';
import type { OrderDetailResponse } from './api-types';
import { formatCents, formatWhen } from './format';
import { StatusLabel } from './status-label';

const COPY_FAILED = 'Copy failed. Select the text and copy it.';

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <Paper variant="outlined" sx={{ p: 2 }}>
      <Typography variant="h6" component="h2" sx={{ mb: 1 }}>{title}</Typography>
      {children}
    </Paper>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', sm: '180px 1fr' }, gap: { xs: 0, sm: 2 }, py: 0.5 }}>
      <Typography variant="body2" color="text.secondary">{label}</Typography>
      <Typography component="div" variant="body2">{children}</Typography>
    </Box>
  );
}

function CopyCommand({ command }: { command: string }) {
  const [state, setState] = useState<'idle' | 'ok' | 'failed'>('idle');
  const copy = async () => {
    try {
      if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') throw new Error('unavailable');
      await navigator.clipboard.writeText(command);
      setState('ok');
    } catch {
      setState('failed');
    }
  };
  return (
    <Box sx={{ display: 'grid', gap: 1 }}>
      <Typography variant="body2" color="text.secondary">
        To issue a correction code for this order, run this on the server, in the server folder.
      </Typography>
      <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }}>
        <Box component="code" sx={{ fontFamily: 'monospace', bgcolor: 'action.hover', px: 1, py: 0.5, borderRadius: 1, userSelect: 'all' }}>
          {command}
        </Box>
        <Button size="small" variant="outlined" onClick={copy}>Copy</Button>
        {state === 'ok' && <Typography variant="body2" role="status">Copied</Typography>}
        {state === 'failed' && <Typography variant="body2" color="error" role="status">{COPY_FAILED}</Typography>}
      </Box>
    </Box>
  );
}

function OrderLink({ id }: { id: string }) {
  return <Link component={RouterLink} to={`/admin/orders/${encodeURIComponent(id)}`}>{id}</Link>;
}

export default function OrderPage() {
  const { id = '' } = useParams();
  const { tz } = useAdminAuth();
  const [order, setOrder] = useState<OrderDetailResponse | null>(null);
  const [error, setError] = useState('');
  const [notFound, setNotFound] = useState(false);
  const [attempt, setAttempt] = useState(0);

  const retry = useCallback(() => setAttempt(a => a + 1), []);
  useEffect(() => {
    let alive = true;
    setError('');
    setNotFound(false);
    setOrder(null);
    adminApi.order(id).then(
      o => { if (alive) setOrder(o); },
      e => {
        if (!alive) return;
        if (e instanceof AdminApiError && e.status === 404) setNotFound(true);
        else setError(e instanceof AdminApiError ? e.message : 'Could not load the order.');
      },
    );
    return () => { alive = false; };
  }, [id, attempt]);

  return (
    <Box sx={{ display: 'grid', gap: 2 }}>
      <Link component={RouterLink} to="/admin/orders" sx={{ justifySelf: 'start' }}>← Back to orders</Link>
      {notFound && (
        <Box>
          <Typography variant="h5" component="h1">Order not found</Typography>
        </Box>
      )}
      {error && (
        <Alert severity="error" action={<Button color="inherit" size="small" onClick={retry}>Try again</Button>}>
          {error}
        </Alert>
      )}
      {!order && !error && !notFound && <Skeleton variant="rounded" height={240} aria-label="Loading" />}
      {order && <OrderBody order={order} tz={tz || 'America/Los_Angeles'} />}
    </Box>
  );
}

function OrderBody({ order: o, tz }: { order: OrderDetailResponse; tz: string }) {
  const when = (iso: string) => formatWhen(iso, tz);
  const amount = o.stubs !== null && o.unitCents !== null
    ? `${o.stubs} ${o.stubs === 1 ? 'stub' : 'stubs'} × ${formatCents(o.unitCents)} = ${formatCents(o.cents)}`
    : formatCents(o.cents);
  return (
    <>
      <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1.5 }}>
        <Typography variant="h4" component="h1" sx={{ wordBreak: 'break-all' }}>{o.id}</Typography>
        <StatusLabel state={o.state} />
        <Chip size="small" variant="outlined" label={o.env} />
      </Box>
      {o.disputedAt && (
        <Alert severity="error">{`Dispute opened on ${when(o.disputedAt)}, check PayPal's Resolution Center`}</Alert>
      )}
      <Section title="Order">
        <Fact label="Amount">{amount}</Fact>
        {o.couponCode && <Fact label="Coupon"><span>{o.couponCode}</span>{o.discountCents > 0 ? ` (${formatCents(o.discountCents)} off)` : ''}</Fact>}
        <Fact label="Created">{when(o.createdAt)}</Fact>
        {o.capturedAt && <Fact label="Captured">{when(o.capturedAt)}</Fact>}
        {o.cameFrom && <Fact label="Came from">{`${o.cameFrom.sourceLabel}, ${o.cameFrom.device === 'unknown' ? 'unknown device' : o.cameFrom.device}`}</Fact>}
        <Fact label="Template">{o.templateKey ?? 'Before tracking by name'}</Fact>
        {o.termsVersion && <Fact label="Terms version">{o.termsVersion}</Fact>}
        {o.attestedAt && <Fact label="Attested">{when(o.attestedAt)}</Fact>}
        {o.correctsOrderId && <Fact label="Corrects order"><OrderLink id={o.correctsOrderId} /></Fact>}
        {o.correctedByOrderIds.length > 0 && (
          <Fact label="Corrected by">
            {o.correctedByOrderIds.map((c, i) => <React.Fragment key={c}>{i > 0 && ', '}<OrderLink id={c} /></React.Fragment>)}
          </Fact>
        )}
      </Section>
      <Section title="Buyer">
        {o.buyer ? (
          <>
            <Fact label="Name">{o.buyer.name ?? '—'}</Fact>
            <Fact label="Email">{o.buyer.email ?? '—'}</Fact>
          </>
        ) : (
          <Typography variant="body2">Buyer not recorded; see PayPal{o.captureId ? ` (capture ${o.captureId})` : ''}.</Typography>
        )}
        {o.captureId && <Fact label="PayPal capture id">{o.captureId}</Fact>}
      </Section>
      {(o.refundedCents !== null || o.refundedAt || o.reversedAt || o.disputedAt) && (
        <Section title="Refunds and disputes">
          {o.refundedCents !== null && <Fact label="Refunded amount">{formatCents(o.refundedCents)}</Fact>}
          {o.refundedAt && <Fact label="Refunded on">{when(o.refundedAt)}</Fact>}
          {o.reversedAt && <Fact label="Reversed on">{when(o.reversedAt)}</Fact>}
          {o.disputedAt && <Fact label="Dispute opened">{when(o.disputedAt)}</Fact>}
        </Section>
      )}
      <Section title="Activity">
        {o.timeline === null ? (
          <Typography color="text.secondary">Activity details are kept for 90 days.</Typography>
        ) : o.timeline.length === 0 ? (
          <Typography color="text.secondary">No activity recorded.</Typography>
        ) : (
          <Box component="ol" sx={{ m: 0, pl: 3 }}>
            {o.timeline.map((t, i) => (
              <li key={`${t.at}-${t.code}-${i}`}>
                <Typography variant="body2" component="span">{when(t.at)}: {t.text}</Typography>
              </li>
            ))}
          </Box>
        )}
      </Section>
      {o.webhookEvents.length > 0 && (
        <Section title="PayPal events">
          <Box sx={{ overflowX: 'auto' }}>
            <Table size="small">
              <TableHead>
                <TableRow><TableCell>When</TableCell><TableCell>Type</TableCell><TableCell>Outcome</TableCell><TableCell align="right">Amount</TableCell></TableRow>
              </TableHead>
              <TableBody>
                {o.webhookEvents.map((w, i) => (
                  <TableRow key={`${w.at}-${i}`}>
                    <TableCell>{when(w.at)}</TableCell>
                    <TableCell>{w.eventType}</TableCell>
                    <TableCell>{w.outcome}</TableCell>
                    <TableCell align="right">{formatCents(w.cents)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Box>
        </Section>
      )}
      {o.correctionCodes.length > 0 && (
        <Section title="Correction codes">
          <Box sx={{ overflowX: 'auto' }}>
            <Table size="small">
              <TableHead>
                <TableRow><TableCell>Code</TableCell><TableCell>Created</TableCell><TableCell>Expires</TableCell><TableCell>Used</TableCell></TableRow>
              </TableHead>
              <TableBody>
                {o.correctionCodes.map(c => (
                  <TableRow key={c.code}>
                    <TableCell sx={{ fontFamily: 'monospace' }}>{c.code}</TableCell>
                    <TableCell>{when(c.createdAt)}</TableCell>
                    <TableCell>{when(c.expiresAt)}</TableCell>
                    <TableCell>{c.usedAt ? when(c.usedAt) : 'Unused'}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Box>
        </Section>
      )}
      <Section title="Correction">
        <CopyCommand command={o.correctionCommand} />
      </Section>
    </>
  );
}
