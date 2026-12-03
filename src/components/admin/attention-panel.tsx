import React from 'react';
import { Box, Link, Paper, Typography } from '@mui/material';
import { Link as RouterLink } from 'react-router-dom';
import type { AttentionItem, AttentionLevel } from './api-types';

const LEVELS: Record<AttentionLevel, { word: string; color: string }> = {
  critical: { word: 'Critical', color: 'error.main' },
  serious: { word: 'Serious', color: 'warning.dark' },
  warning: { word: 'Warning', color: 'warning.main' },
};

function targetOf(item: AttentionItem): string | null {
  if (!item.link) return null;
  if (item.link.orderId) return `/admin/orders/${encodeURIComponent(item.link.orderId)}`;
  // Only these sections have a page in this stage; others (operations) stay plain text.
  return item.link.section === 'orders' || item.link.section === 'sales' ? `/admin/${item.link.section}` : null;
}

/** What needs the operator's eye, worst first. The level is always a word beside its dot. */
export function AttentionPanel({ items }: { items: AttentionItem[] }) {
  return (
    <Paper variant="outlined" sx={{ p: 2 }}>
      <Typography variant="h6" component="h2" sx={{ mb: 1 }}>Needs attention</Typography>
      {items.length === 0 ? (
        <Typography color="text.secondary">Nothing needs attention.</Typography>
      ) : (
        <Box component="ul" sx={{ listStyle: 'none', m: 0, p: 0, display: 'grid', gap: 1 }}>
          {items.map(item => {
            const { word, color } = LEVELS[item.level];
            const to = targetOf(item);
            return (
              <Box component="li" key={item.key} sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                <Box component="span" aria-hidden sx={{ width: 10, height: 10, borderRadius: '50%', bgcolor: color, flexShrink: 0 }} />
                <Typography component="span" sx={{ fontWeight: 600 }}>{word}</Typography>
                {to
                  ? <Link component={RouterLink} to={to}>{item.text}</Link>
                  : <Typography component="span">{item.text}</Typography>}
              </Box>
            );
          })}
        </Box>
      )}
    </Paper>
  );
}
