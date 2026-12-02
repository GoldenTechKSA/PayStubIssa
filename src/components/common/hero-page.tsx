import React from "react";
import { useNavigate } from "react-router-dom";
import { Box, Container, Grid, Typography, Button, Stack, Card, CardContent, Divider, Link, Paper } from "@mui/material";
import { alpha } from "@mui/material/styles";
import CalculateIcon from "@mui/icons-material/Calculate";
import LockIcon from "@mui/icons-material/Lock";
import BoltIcon from "@mui/icons-material/Bolt";
import ArrowForwardIcon from "@mui/icons-material/ArrowForward";
import CheckIcon from "@mui/icons-material/Check";
import HeroImage from "../../assets/images/heroimage.png";
import { MIN_STUBS, MAX_STUBS } from "constants/pricing";
import { usePrice } from "contexts/price-context";
import { BundleButton } from "./price-copy";
import { CORE_DISCLAIMER, TEMPLATE_COUNT } from "constants/business-info";

// Every claim here has to be one the product can actually back. "Private by design" is the
// literal truth (the server handles payment and anonymous analytics; pay stub data never leaves
// the browser) and is a stronger promise than the encryption boast it replaced; "Real tax math"
// is what the tax engine actually does. Template counts come from TEMPLATE_COUNT, which a test
// pins to template-configs.json, so the number on this page cannot drift from the gallery.
const TRUST = [
  { Icon: LockIcon, title: "Private by design", detail: "Your pay stub data never leaves your browser" },
  { Icon: CalculateIcon, title: "Real tax math", detail: "Federal, state & FICA, calculated for you" },
  { Icon: BoltIcon, title: "Instant PDF & print", detail: "A print-ready US Letter PDF, one page per stub" },
];

const STEPS = [
  {
    title: "1. Enter your details",
    details: "Add your company, employee, pay period, and salary or hourly details. Our guided form checks that each field is complete and correctly formatted.",
  },
  {
    title: "2. Pick a template & preview",
    details: `Choose from ${TEMPLATE_COUNT} layouts, from a standard employee pay stub to an independent contractor statement, and see your pay stub populated live with your real data before you pay.`,
  },
  {
    title: "3. Download & print",
    details: "Pay securely, then download a print-ready PDF or print instantly — no software, no waiting.",
  },
];

const INCLUDED = [
  "Federal, state, Social Security and Medicare calculated for you",
  `${TEMPLATE_COUNT} templates — standard employee pay stubs, classic earnings statements, a payroll register, modern layouts with or without your logo, independent contractor and temporary assignment`,
  "Your company logo on the stub",
  "Live preview before you pay",
  "Print-ready US Letter PDF, one page per stub",
];

// The offer, in view before any scrolling: the price of one stub and the two ways to start, in
// one card, so the price and the action read as a single unit. Every number is the server's
// (contexts/price-context.tsx); when it is not known the card says how the pricing works and
// names no amount — never a guessed number.
const OfferCard: React.FC = () => {
  const navigate = useNavigate();
  const { label: price, fromLabel } = usePrice();

  return (
    <Paper
      variant="outlined"
      sx={{
        p: { xs: 2.5, sm: 3 },
        borderRadius: 2,
        borderColor: "divider",
        boxShadow: t => `0 8px 24px ${alpha(t.palette.primary.main, 0.1)}`,
      }}
    >
      <Grid container spacing={3} alignItems="center">
        <Grid size={{ xs: 12, sm: 6 }}>
          <Stack spacing={1} alignItems="flex-start">
            <Typography variant="overline" color="text.secondary" sx={{ fontWeight: 600, lineHeight: 1.4, letterSpacing: "0.08em" }}>
              One pay stub
            </Typography>
            {price ? (
              <>
                <Box role="group" aria-label={`${price} per pay stub, no subscription`}>
                  <Typography
                    component="span"
                    sx={{ display: "block", fontFamily: "'IBM Plex Mono', monospace", fontWeight: 700, fontSize: { xs: "2.5rem", sm: "2.875rem" }, lineHeight: 1 }}
                  >
                    {price}
                  </Typography>
                </Box>
                <Typography variant="body2" color="text.secondary">Pay once. No subscription.</Typography>
              </>
            ) : (
              <Typography variant="h6" component="p">Pay per stub, no subscription</Typography>
            )}
            {fromLabel && (
              <Typography
                component="span"
                variant="body2"
                sx={{
                  px: 1.25,
                  py: 0.5,
                  borderRadius: 99,
                  fontWeight: 600,
                  color: "success.dark",
                  bgcolor: t => alpha(t.palette.success.main, 0.12),
                }}
              >
                Bundles from {fromLabel} each
              </Typography>
            )}
          </Stack>
        </Grid>
        <Grid size={{ xs: 12, sm: 6 }}>
          <Stack spacing={1.25}>
            <Button fullWidth size="large" variant="contained" endIcon={<ArrowForwardIcon />} onClick={() => navigate("/create")}>
              Get started today
            </Button>
            <BundleButton placement="hero" fullWidth />
            <Link href="#how-it-works" underline="hover" variant="body2" sx={{ fontWeight: 600, textAlign: "center", py: 0.75 }}>
              See how it works
            </Link>
          </Stack>
        </Grid>
      </Grid>
    </Paper>
  );
};

// The three promises as one band across the hero: three across on a desktop, stacked on a phone,
// each with its icon, a short title and one line of detail.
const TrustBand: React.FC = () => (
  <Paper variant="outlined" sx={{ borderRadius: 2, borderColor: "divider" }}>
    <Grid container>
      {TRUST.map(({ Icon, title, detail }, i) => (
        <Grid
          key={title}
          size={{ xs: 12, md: 4 }}
          // The colour is written into each border: a separate borderColor is reset by the
          // border shorthands inside the breakpoint rules, which left the dividers black.
          sx={i === 0 ? undefined : t => ({
            borderTop: { xs: `1px solid ${t.palette.divider}`, md: "none" },
            borderLeft: { xs: "none", md: `1px solid ${t.palette.divider}` },
          })}
        >
          <Stack direction="row" spacing={1.5} alignItems="center" sx={{ px: 3, py: 2 }}>
            <Icon color="primary" sx={{ fontSize: 26 }} />
            <Box>
              <Typography variant="body2" sx={{ fontWeight: 600, lineHeight: 1.3 }}>{title}</Typography>
              <Typography variant="body2" color="text.secondary" sx={{ fontSize: "0.8125rem", lineHeight: 1.4 }}>{detail}</Typography>
            </Box>
          </Stack>
        </Grid>
      ))}
    </Grid>
  </Paper>
);

const HeroPage: React.FC = () => {
  const navigate = useNavigate();
  const { label: price, fromLabel } = usePrice();

  return (
    <Box>
      {/* Hero */}
      <Box sx={{ background: "linear-gradient(135deg, #F8FAFC 0%, #EAF1FE 100%)", py: { xs: 6, md: 10 } }}>
        <Container maxWidth="lg">
          <Stack spacing={{ xs: 4, md: 5 }}>
            <Grid container spacing={6} alignItems="center">
              <Grid size={{ xs: 12, md: 6 }}>
                <Typography variant="h2" component="h1" sx={{ fontWeight: 700, fontSize: { xs: "2rem", md: "3rem" }, mb: 2 }}>
                  Effortlessly generate accurate pay stubs
                </Typography>
                <Typography variant="h6" component="p" sx={{ color: "text.secondary", fontWeight: 400, mb: 3 }}>
                  Create a professional pay stub in minutes, with federal, state and FICA taxes calculated
                  for you, and download a print-ready PDF.
                </Typography>
                <OfferCard />
              </Grid>
              <Grid size={{ xs: 12, md: 6 }}>
                <Box
                  component="img"
                  src={HeroImage}
                  alt="Sample professional pay stub generated with PayStubIssa"
                  sx={{ width: "100%", height: "auto", borderRadius: 3, boxShadow: 3 }}
                />
              </Grid>
            </Grid>
            <TrustBand />
          </Stack>
        </Container>
      </Box>

      {/* How it works */}
      <Container maxWidth="lg" id="how-it-works" sx={{ py: { xs: 6, md: 8 }, scrollMarginTop: 80 }}>
        <Typography variant="h4" component="h2" align="center" sx={{ mb: 1 }}>
          How does our pay stub generator work?
        </Typography>
        <Typography variant="body1" align="center" color="text.secondary" sx={{ mb: 5, maxWidth: 680, mx: "auto" }}>
          Three simple steps from your details to a finished, professional pay stub.
        </Typography>
        <Grid container spacing={3}>
          {STEPS.map(step => (
            <Grid key={step.title} size={{ xs: 12, md: 4 }}>
              <Card variant="outlined" sx={{ height: "100%", borderColor: "divider" }}>
                <CardContent>
                  <Typography variant="h6" component="h3" gutterBottom>{step.title}</Typography>
                  <Typography variant="body2" color="text.secondary" sx={{ lineHeight: 1.7 }}>{step.details}</Typography>
                </CardContent>
              </Card>
            </Grid>
          ))}
        </Grid>
      </Container>

      {/* Pricing — stated up front. The price used to appear for the first time at checkout,
          after the customer had already done all the work. */}
      <Box sx={{ bgcolor: "background.paper", borderTop: 1, borderBottom: 1, borderColor: "divider", py: { xs: 6, md: 8 } }}>
        <Container maxWidth="sm">
          <Typography variant="h4" component="h2" align="center" sx={{ mb: 1 }}>
            Simple, honest pricing
          </Typography>
          <Typography variant="body1" align="center" color="text.secondary" sx={{ mb: 4 }}>
            Pay per stub. No subscription, no account, no recurring charge.
          </Typography>

          <Card variant="outlined" sx={{ borderColor: "primary.main", borderWidth: 2 }}>
            <CardContent sx={{ p: { xs: 3, md: 4 } }}>
              <Stack direction="row" alignItems="baseline" justifyContent="center" spacing={1}>
                {price && <Typography variant="h3" component="p" sx={{ fontWeight: 700 }}>{price}</Typography>}
                <Typography variant="h6" component="p" color="text.secondary">{price ? "per pay stub" : "Priced per pay stub"}</Typography>
              </Stack>
              <Typography variant="body2" align="center" color="text.secondary" sx={{ mt: 1 }}>
                Need several? Generate {MIN_STUBS}–{MAX_STUBS} stubs for consecutive pay periods in one
                order{fromLabel ? ` — bundles from ${fromLabel} each` : ""}.
              </Typography>

              <Divider sx={{ my: 3 }} />

              <Stack spacing={1.5}>
                {INCLUDED.map(item => (
                  <Stack key={item} direction="row" spacing={1.5} alignItems="flex-start">
                    <CheckIcon color="success" fontSize="small" sx={{ mt: 0.25 }} />
                    <Typography variant="body2">{item}</Typography>
                  </Stack>
                ))}
              </Stack>

              {/* One stub, or a bundle at a lower price each: side by side, stacked on a phone. */}
              <Stack direction={{ xs: "column", sm: "row" }} spacing={2} sx={{ mt: 4 }}>
                <Button
                  fullWidth size="large" variant="contained" endIcon={<ArrowForwardIcon />}
                  onClick={() => navigate("/create")}
                >
                  Create your pay stub
                </Button>
                <BundleButton placement="pricing_card" fullWidth />
              </Stack>
            </CardContent>
          </Card>
        </Container>
      </Box>

      {/* Final CTA */}
      <Box sx={{ bgcolor: "primary.main", color: "primary.contrastText", py: { xs: 6, md: 8 } }}>
        <Container maxWidth="md" sx={{ textAlign: "center" }}>
          <Typography variant="h4" component="h2" sx={{ mb: 2 }}>Ready to create your pay stub?</Typography>
          <Typography variant="body1" sx={{ mb: 4, opacity: 0.9 }}>
            It only takes a few minutes. Pay once per stub — no subscription required.
          </Typography>
          <Button
            size="large"
            variant="contained"
            endIcon={<ArrowForwardIcon />}
            onClick={() => navigate("/create")}
            sx={{ bgcolor: "common.white", color: "primary.main", "&:hover": { bgcolor: "grey.100" } }}
          >
            Get started today
          </Button>
        </Container>
      </Box>

      {/* What this is, stated plainly, on the page the customer actually reads. */}
      <Container maxWidth="md" sx={{ py: 4 }}>
        <Typography variant="caption" color="text.secondary" align="center" sx={{ display: "block", lineHeight: 1.8 }}>
          {CORE_DISCLAIMER}
        </Typography>
      </Container>
    </Box>
  );
};

export default HeroPage;
