import React from 'react';
import { Box, Table, TableBody, TableCell, TableRow, Typography } from '@mui/material';

export interface BarRow { name: string; count: number; secondary?: string }

/** A plain table with a bar per row, scaled to the largest count. */
export function BarTable({ rows, emptyText }: { rows: BarRow[]; emptyText: string }) {
  if (rows.length === 0) return <Typography color="text.secondary">{emptyText}</Typography>;
  const max = Math.max(...rows.map(r => r.count), 1);
  return (
    <Table size="small">
      <TableBody>
        {rows.map(r => (
          <TableRow key={r.name}>
            <TableCell>{r.name}</TableCell>
            <TableCell align="right">{r.count}</TableCell>
            <TableCell sx={{ width: '40%' }}>
              <Box
                data-testid="bar"
                data-percent={Math.round((r.count / max) * 100)}
                sx={{ height: 8, borderRadius: 1, bgcolor: 'primary.main', width: `${(r.count / max) * 100}%` }}
              />
            </TableCell>
            {r.secondary !== undefined && <TableCell align="right">{r.secondary}</TableCell>}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}
