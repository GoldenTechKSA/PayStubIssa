import React from 'react';
import { FormControl, InputLabel, MenuItem, Select } from '@mui/material';

export interface FilterOption { value: string; label: string }

/**
 * A small "All" / one-value dropdown. `value` '' means no filter. Reusable by any admin page that
 * filters by a fixed list (devices) or by a list the server sent (sources).
 */
export function FilterSelect({ label, value, options, onChange, disabled = false }: {
  label: string;
  value: string;
  options: FilterOption[];
  onChange(value: string): void;
  disabled?: boolean;
}) {
  const id = `filter-${label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
  return (
    <FormControl size="small" sx={{ minWidth: 160 }} disabled={disabled}>
      <InputLabel id={`${id}-label`}>{label}</InputLabel>
      <Select
        labelId={`${id}-label`}
        id={id}
        label={label}
        value={value}
        onChange={e => onChange(String(e.target.value))}
      >
        <MenuItem value="">All</MenuItem>
        {options.map(o => <MenuItem key={o.value} value={o.value}>{o.label}</MenuItem>)}
      </Select>
    </FormControl>
  );
}
