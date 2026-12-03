import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Alert, Box, Button, Chip, Link, Skeleton, Table, TableBody, TableCell, TableHead, TableRow, TextField, Typography,
} from '@mui/material';
import { Link as RouterLink, useSearchParams } from 'react-router-dom';
import { adminApi, AdminApiError } from './admin-api';
import { useAdminAuth } from './admin-auth';
import type { OrderListItem } from './api-types';
import { formatCents, formatWhen, shortId } from './format';
import { StatusLabel } from './status-label';

const FILTERS: Array<{ label: string; value: string }> = [
  { label: 'All', value: 'all' },
  { label: 'Paid', value: 'paid' },
  { label: 'Created', value: 'created' },
  { label: 'Failed', value: 'failed' },
  { label: 'Refunded', value: 'refunded' },
  { label: 'Disputed', value: 'disputed' },
  { label: 'Corrections', value: 'corrections' },
  { label: 'Not downloaded', value: 'not_downloaded' },
];

function downloadedText(d: boolean | null): string {
  return d === null ? '—' : d ? 'Yes' : 'No';
}

export default function OrdersPage() {
  const { tz } = useAdminAuth();
  const [params, setParams] = useSearchParams();
  const filter = FILTERS.some(f => f.value === params.get('filter')) ? (params.get('filter') as string) : 'all';
  const addressQ = (params.get('q') || '').trim();

  // An email never goes in the address: that kind of search lives in this state only.
  const [search, setSearch] = useState(addressQ.includes('@') ? '' : addressQ);
  const [text, setText] = useState(search);
  const written = useRef(addressQ.includes('@') ? '' : addressQ);
  const [items, setItems] = useState<OrderListItem[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [more, setMore] = useState(false);
  const [moreFailed, setMoreFailed] = useState(false);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const generation = useRef(0);

  // Take an email out of the address (a link, a pasted URL), and follow Back/Forward to another search.
  useEffect(() => {
    if (addressQ.includes('@')) {
      const p = new URLSearchParams(params);
      p.delete('q');
      setParams(p, { replace: true });
      return;
    }
    if (addressQ === written.current) return;
    written.current = addressQ;
    setSearch(addressQ);
    setText(addressQ);
  }, [addressQ, params, setParams]);

  useEffect(() => {
    let alive = true;
    const mine = ++generation.current;
    setError('');
    setMoreFailed(false);
    setMore(false);
    setLoaded(false);
    setItems([]);
    setCursor(null);
    adminApi.orders({ filter, ...(search ? { q: search } : {}) }).then(
      r => { if (alive) { setItems(r.items); setCursor(r.nextCursor); setLoaded(true); } },
      e => { if (alive && mine === generation.current) setError(e instanceof AdminApiError ? e.message : 'Could not load the orders.'); },
    );
    return () => { alive = false; };
  }, [filter, search, attempt]);

  const retry = useCallback(() => setAttempt(a => a + 1), []);

  const update = (next: { filter?: string; q?: string }) => {
    const f = next.filter ?? filter;
    const s = (next.q ?? search).trim();
    const p = new URLSearchParams();
    p.set('filter', f);
    if (s && !s.includes('@')) p.set('q', s);
    written.current = s.includes('@') ? '' : s;
    setSearch(s);
    setParams(p);
  };

  const loadMore = () => {
    if (!cursor || more) return;
    const mine = generation.current;
    setMore(true);
    setError('');
    setMoreFailed(false);
    adminApi.orders({ filter, ...(search ? { q: search } : {}), cursor }).then(
      r => {
        if (mine !== generation.current) return;
        setItems(prev => {
          const seen = new Set(prev.map(i => i.id));
          return [...prev, ...r.items.filter(i => !seen.has(i.id))];
        });
        setCursor(r.nextCursor);
        setMore(false);
      },
      e => {
        if (mine !== generation.current) return;
        setError(e instanceof AdminApiError ? e.message : 'Could not load more orders.');
        setMoreFailed(true);
        setMore(false);
      },
    );
  };

  const zone = tz || 'America/Los_Angeles';
  return (
    <Box sx={{ display: 'grid', gap: 2 }}>
      <Typography variant="h4" component="h1">Orders</Typography>
      <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1 }}>
        {FILTERS.map(f => (
          <Chip
            key={f.value}
            component="button"
            label={f.label}
            color={filter === f.value ? 'primary' : 'default'}
            variant={filter === f.value ? 'filled' : 'outlined'}
            aria-pressed={filter === f.value}
            onClick={() => update({ filter: f.value })}
          />
        ))}
      </Box>
      <Box
        component="form"
        onSubmit={(e: React.FormEvent) => { e.preventDefault(); update({ q: text }); }}
      >
        <TextField
          size="small"
          label="Search"
          value={text}
          onChange={e => setText(e.target.value)}
          helperText="Exact order id, PayPal capture id or buyer email"
          sx={{ width: { xs: '100%', sm: 420 } }}
        />
      </Box>
      {error && (
        <Alert severity="error" action={<Button color="inherit" size="small" onClick={moreFailed ? loadMore : retry}>Try again</Button>}>
          {error}
        </Alert>
      )}
      {!loaded && !error && <Skeleton variant="rounded" height={240} aria-label="Loading" />}
      {loaded && items.length === 0 && <Typography color="text.secondary">No orders match.</Typography>}
      {loaded && items.length > 0 && (
        <Box sx={{ overflowX: 'auto' }}>
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>When</TableCell>
                <TableCell>Order</TableCell>
                <TableCell align="right">Stubs</TableCell>
                <TableCell align="right">Amount</TableCell>
                <TableCell>Status</TableCell>
                <TableCell>Downloaded</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {items.map(o => (
                <TableRow key={o.id}>
                  <TableCell>{formatWhen(o.at, zone)}</TableCell>
                  <TableCell>
                    <Link component={RouterLink} to={`/admin/orders/${encodeURIComponent(o.id)}`} title={o.id}>{shortId(o.id)}</Link>
                  </TableCell>
                  <TableCell align="right">{o.stubs === null ? '—' : o.stubs}</TableCell>
                  <TableCell align="right">{formatCents(o.cents)}</TableCell>
                  <TableCell><StatusLabel state={o.state} /></TableCell>
                  <TableCell>{downloadedText(o.downloaded)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Box>
      )}
      {loaded && cursor && (
        <Box><Button variant="outlined" onClick={loadMore} disabled={more}>Load more</Button></Box>
      )}
    </Box>
  );
}
