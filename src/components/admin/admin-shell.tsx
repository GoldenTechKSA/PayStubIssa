import React from 'react';
import { Box, Button, Chip, Typography } from '@mui/material';
import { NavLink } from 'react-router-dom';
import { useAdminAuth } from './admin-auth';

const LINKS = [
  { to: '/admin', label: 'Overview', end: true },
  { to: '/admin/sales', label: 'Sales', end: false },
  { to: '/admin/visitors', label: 'Visitors', end: false },
  { to: '/admin/funnel', label: 'Funnel', end: false },
  { to: '/admin/orders', label: 'Orders', end: false },
];
const SOON = [
  { label: 'Operations', note: 'Coming in stage 3' },
];

const itemSx = { px: 1.5, py: 1, borderRadius: 1, whiteSpace: 'nowrap', textDecoration: 'none' } as const;

/** Left navigation on wide screens; the same nav becomes a scrolling top bar under `md`. */
export function AdminShell({ children }: { children: React.ReactNode }) {
  const { env, logout, logoutError } = useAdminAuth();
  return (
    <Box sx={{ minHeight: '100vh', display: 'flex', flexDirection: { xs: 'column', md: 'row' }, bgcolor: 'background.default' }}>
      <Box
        component="nav"
        aria-label="Admin"
        sx={{
          width: { md: 232 }, flexShrink: 0, p: 2, bgcolor: 'background.paper',
          borderRight: { md: 1 }, borderBottom: { xs: 1, md: 0 }, borderColor: 'divider',
          display: 'flex', flexDirection: { xs: 'row', md: 'column' }, alignItems: { xs: 'center', md: 'stretch' },
          gap: 0.5, overflowX: 'auto',
        }}
      >
        <Typography variant="h6" component="p" sx={{ mr: { xs: 2, md: 0 }, mb: { md: 2 } }}>Admin</Typography>
        {LINKS.map(l => (
          <Box
            key={l.to} component={NavLink} to={l.to} end={l.end}
            sx={{ ...itemSx, color: 'text.primary', '&.active': { bgcolor: 'action.selected', fontWeight: 600 } }}
          >
            {l.label}
          </Box>
        ))}
        {SOON.map(s => (
          <Box key={s.label} aria-disabled="true" sx={{ ...itemSx, color: 'text.disabled' }}>
            {s.label}
            <Typography variant="caption" component="span" sx={{ display: { xs: 'inline', md: 'block' }, ml: { xs: 0.5, md: 0 } }}>
              {s.note}
            </Typography>
          </Box>
        ))}
        <Box sx={{ flexGrow: 1 }} />
        {env && <Chip size="small" label={env === 'live' ? 'Live' : 'Sandbox'} color={env === 'live' ? 'success' : 'warning'} />}
        {logoutError && <Typography variant="caption" role="alert" color="error">{logoutError}</Typography>}
        <Button size="small" onClick={() => { void logout(); }}>Sign out</Button>
      </Box>
      <Box component="main" sx={{ flexGrow: 1, p: { xs: 2, md: 4 }, minWidth: 0 }}>{children}</Box>
    </Box>
  );
}
