import React from 'react';
import { ToggleButton, ToggleButtonGroup } from '@mui/material';
import { useSearchParams } from 'react-router-dom';
import type { RangeKey } from './api-types';

const LABELS: Record<RangeKey, string> = {
  today: 'Today', '7d': '7 days', '30d': '30 days', '90d': '90 days', '12m': '12 months', all: 'All time',
};
const KEYS = Object.keys(LABELS) as RangeKey[];

/** The chosen range lives in the address (?range=), so a page can be reloaded or shared as is. */
export function useRange(defaultKey: RangeKey = '30d'): [RangeKey, (k: RangeKey) => void] {
  const [params, setParams] = useSearchParams();
  const raw = params.get('range');
  const value = KEYS.includes(raw as RangeKey) ? (raw as RangeKey) : defaultKey;
  const set = (k: RangeKey) => {
    const next = new URLSearchParams(params);
    next.set('range', k);
    setParams(next, { replace: true });
  };
  return [value, set];
}

export function RangePicker({ options, value, onChange }: { options: RangeKey[]; value: RangeKey; onChange(k: RangeKey): void }) {
  return (
    <ToggleButtonGroup
      exclusive
      size="small"
      value={value}
      aria-label="Date range"
      onChange={(_, k: RangeKey | null) => { if (k) onChange(k); }}
    >
      {options.map(k => <ToggleButton key={k} value={k}>{LABELS[k]}</ToggleButton>)}
    </ToggleButtonGroup>
  );
}
