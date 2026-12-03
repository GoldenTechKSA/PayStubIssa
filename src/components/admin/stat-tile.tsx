import React from 'react';
import { Paper, Typography } from '@mui/material';
import { formatDelta } from './format';

export interface StatTileProps {
  label: string;
  value: React.ReactNode;
  delta?: { value: number; previous: number | null };
  hint?: string;
}

export function StatTile({ label, value, delta, hint }: StatTileProps) {
  const d = delta ? formatDelta(delta) : null;
  // Direction is spelled in words as well as colour.
  const word = d ? (d.direction === 'up' ? 'up' : d.direction === 'down' ? 'down' : 'unchanged') : '';
  return (
    <Paper variant="outlined" sx={{ p: 2 }}>
      <Typography variant="body2" color="text.secondary">{label}</Typography>
      <Typography variant="h5" component="p" sx={{ my: 0.5 }}>{value}</Typography>
      {d && (
        <Typography
          variant="body2"
          sx={{ color: d.direction === 'up' ? 'success.dark' : d.direction === 'down' ? 'error.main' : 'text.secondary' }}
        >
          {d.text === 'New' ? 'New' : `${d.text} ${word} vs previous period`}
        </Typography>
      )}
      {hint && <Typography variant="caption" color="text.secondary">{hint}</Typography>}
    </Paper>
  );
}
