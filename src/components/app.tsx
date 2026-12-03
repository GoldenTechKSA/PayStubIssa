import React, { Suspense } from "react";
import { Route, Routes, Link as RouterLink, useLocation } from "react-router-dom";
import { Container, Typography, Button } from "@mui/material";
import AppHeader from "./common/app-header";
import AppFooter from "./common/app-footer";
import AboutUsPage from "./common/about-us-page";
import FAQPage from "./common/faq-page";
import ContactUsPage from "./common/contact-us-page";
import HeroPage from "./common/hero-page";
import PrivacyPolicy from "./common/privacy-policy";
import AccessibilityPolicy from "./common/accessibility-policy";
import TermsOfUser from "./common/terms-of-use";
import type { TelemetryConfig } from "../types/telemetry";
import { TelemetryProvider } from "../contexts/telemetry-context";
import OffersPage from "./common/offers-page";
import { PriceProvider } from "../contexts/price-context";
import TelemetryErrorBoundary from "./common/telemetry-error-boundary";
import { RouteTelemetry } from "./common/route-telemetry";
import { RouteMeta } from "./common/route-meta";
import { isAdminPath } from "../constants/page-meta";
import PaystubWizard from "./wizard/PaystubWizard";

// The admin dashboard is its own bundle: visitors to the public site never download it.
const AdminApp = React.lazy(() => import("./admin/admin-app"));

const NotFound: React.FC = () => (
  <Container maxWidth="sm" sx={{ py: 10, textAlign: "center" }}>
    <Typography variant="h3" component="h1" gutterBottom>Page not found</Typography>
    <Typography variant="body1" color="text.secondary" sx={{ mb: 3 }}>
      The page you’re looking for doesn’t exist or has moved.
    </Typography>
    <Button component={RouterLink} to="/" variant="contained">Go home</Button>
  </Container>
);

// Module-level so the provider sees one stable object (a per-render literal used to
// re-run its effect on every App render).
const TELEMETRY_CONFIG: Partial<TelemetryConfig> = {
  endpoint: "/api/telemetry",
  batchSize: 10,
  flushIntervalMs: 10_000,
  consoleEcho: process.env.NODE_ENV === "development",
};

const App: React.FC = () => {
  const isAdmin = isAdminPath(useLocation().pathname);
  return (
    <TelemetryProvider config={TELEMETRY_CONFIG}>
      <RouteTelemetry />
      <RouteMeta />
      <PriceProvider>
      <TelemetryErrorBoundary componentName="App">
        <div className="app-root">
          {!isAdmin && <AppHeader />}
          <main className="app-main">
            <Routes>
              <Route path="/" element={<HeroPage />} />
              <Route path="/create" element={<PaystubWizard />} />
              <Route path="/offers" element={<OffersPage />} />
              <Route path="/aboutUsPage" element={<AboutUsPage />} />
              <Route path="/FAQPage" element={<FAQPage />} />
              <Route path="/contactUsPage" element={<ContactUsPage />} />
              <Route path="/privacy" element={<PrivacyPolicy />} />
              <Route path="/accessibility" element={<AccessibilityPolicy />} />
              <Route path="/terms" element={<TermsOfUser />} />
              <Route path="/admin/*" element={<Suspense fallback={null}><AdminApp /></Suspense>} />
              <Route path="*" element={<NotFound />} />
            </Routes>
          </main>
          {!isAdmin && <AppFooter />}
        </div>
      </TelemetryErrorBoundary>
      </PriceProvider>
    </TelemetryProvider>
  );
};

export default App;
