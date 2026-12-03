import React, { useEffect, useRef, useState } from 'react';
import { Alert, Box, Button, Paper, TextField, Typography } from '@mui/material';
import { AdminApiError } from './admin-api';
import { useAdminAuth } from './admin-auth';

function messageFor(e: unknown): string {
  if (e instanceof AdminApiError) {
    if (e.status === 401) return 'Sign-in failed. Check your password and code.';
    if (e.status === 429) {
      return e.code === 'ADMIN_LOCKED' ? 'Too many attempts. Try again in 15 minutes.' : 'Too many attempts. Wait a minute and try again.';
    }
    return e.message;
  }
  return 'Sign-in failed. Try again.';
}

export function SignInForm() {
  const { login } = useAdminAuth();
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  const submit = async (ev: React.FormEvent) => {
    ev.preventDefault();
    setBusy(true);
    setError('');
    try {
      await login(password, code);
    } catch (e) {
      setError(messageFor(e));
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  return (
    <Box sx={{ minHeight: '100vh', display: 'grid', placeItems: 'center', bgcolor: 'background.default', p: 2 }}>
      <Paper component="form" onSubmit={submit} variant="outlined" sx={{ p: 4, width: '100%', maxWidth: 380, display: 'grid', gap: 2 }}>
        <Typography variant="h5" component="h1">Admin sign-in</Typography>
        {error && <Alert severity="error">{error}</Alert>}
        <TextField
          label="Password" type="password" value={password} required
          onChange={e => setPassword(e.target.value)}
          autoComplete="current-password"
        />
        <TextField
          label="6-digit code" value={code} required
          onChange={e => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
          slotProps={{ htmlInput: { inputMode: 'numeric', autoComplete: 'one-time-code', pattern: '\\d{6}', maxLength: 6 } }}
        />
        <Button type="submit" variant="contained" disabled={busy || !password || code.length !== 6}>Sign in</Button>
      </Paper>
    </Box>
  );
}
