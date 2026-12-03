import React from 'react';
import { Alert, Box } from '@mui/material';
import { Navigate, Route, Routes } from 'react-router-dom';
import { AdminAuthProvider, useAdminAuth } from './admin-auth';
import { AdminShell } from './admin-shell';
import { SignInForm } from './sign-in-form';
import OverviewPage from './overview-page';
import SalesPage from './sales-page';
import VisitorsPage from './visitors-page';
import FunnelPage from './funnel-page';
import OrdersPage from './orders-page';
import OrderPage from './order-page';
import OperationsPage from './operations-page';

function Gate() {
  const { status } = useAdminAuth();
  if (status === 'loading') return null;
  if (status === 'unavailable') {
    return <Box sx={{ p: 4 }}><Alert severity="error">The admin service is unavailable.</Alert></Box>;
  }
  if (status === 'signedOut') return <SignInForm />;
  return (
    <AdminShell>
      <Routes>
        <Route index element={<OverviewPage />} />
        <Route path="sales" element={<SalesPage />} />
        <Route path="visitors" element={<VisitorsPage />} />
        <Route path="funnel" element={<FunnelPage />} />
        <Route path="operations" element={<OperationsPage />} />
        <Route path="orders" element={<OrdersPage />} />
        <Route path="orders/:id" element={<OrderPage />} />
        <Route path="*" element={<Navigate to="/admin" replace />} />
      </Routes>
    </AdminShell>
  );
}

export default function AdminApp() {
  return (
    <AdminAuthProvider>
      <Gate />
    </AdminAuthProvider>
  );
}
