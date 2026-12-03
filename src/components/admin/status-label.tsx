import React from 'react';
import { Box } from '@mui/material';
import type { OrderState } from './api-types';

const STATES: Record<OrderState, { word: string; color: string }> = {
  paid: { word: 'Paid', color: 'success.main' },
  created: { word: 'Created', color: 'text.secondary' },
  failed: { word: 'Failed', color: 'error.main' },
  refunded: { word: 'Refunded', color: 'warning.main' },
  reversed: { word: 'Reversed', color: 'error.main' },
  disputed: { word: 'Disputed', color: 'error.main' },
  correction: { word: 'Correction', color: 'primary.main' },
};

/** A coloured dot and a word: the word carries the meaning, never the colour alone. */
export function StatusLabel({ state }: { state: OrderState }) {
  const { word, color } = STATES[state];
  return (
    <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.75 }}>
      <Box component="span" aria-hidden sx={{ width: 10, height: 10, borderRadius: '50%', bgcolor: color }} />
      {word}
    </Box>
  );
}
