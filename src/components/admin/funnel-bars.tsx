import React from 'react';
import { Box, Typography } from '@mui/material';
import type { FunnelResponse, FunnelStage } from './api-types';
import { formatRate } from './format';

export const STAGE_LABELS: Record<FunnelStage, string> = {
  visited: 'Visited the site',
  started: 'Started the wizard',
  step1: '1 Company done',
  step2: '2 Employee done',
  step3: '3 Pay period done',
  step4: '4 Earnings done',
  step5: '5 Template done',
  agreed: 'Agreed to the terms',
  paypal: 'Opened PayPal',
  paid: 'Paid',
  downloaded: 'Downloaded or printed',
};

const count = (n: number) => n.toLocaleString('en-US');

/** Share of the first stage, kept between 0 and 100 so a stage larger than the first never overflows its row. */
function widthPercent(sessions: number, first: number): number {
  if (first <= 0) return 0;
  return Math.min(100, Math.max(0, (sessions / first) * 100));
}

/**
 * One row per stage. The bar is only a picture: the label, the count and the loss are always in text,
 * and the stage that lost the most says so in words.
 */
export function FunnelBars({ stages, biggestLoss, compare }: {
  stages: FunnelResponse['stages'];
  biggestLoss: FunnelResponse['biggestLoss'];
  compare: boolean;
}) {
  const first = stages[0]?.sessions ?? 0;
  return (
    <Box component="ol" aria-label="Funnel stages" sx={{ listStyle: 'none', m: 0, p: 0, display: 'grid', gap: 1.5 }}>
      {stages.map((s, i) => {
        const before = i > 0 ? stages[i - 1].sessions : null;
        // A later stage can be larger than an earlier one (people who resume a draft skip steps), and a small base proves nothing.
        const loss = before === null ? null : s.sessions > before ? '—' : formatRate(before - s.sessions, before);
        const lossText = loss === null ? null : loss === '—' ? '—' : `▼ ${loss} lost`;
        const isBiggest = biggestLoss !== null && biggestLoss.to === s.stage;
        return (
          <Box component="li" key={s.stage} sx={{ display: 'grid', gap: 0.5 }}>
            <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: 1 }}>
              <Typography component="span" sx={{ fontWeight: isBiggest ? 700 : 400 }}>{STAGE_LABELS[s.stage]}</Typography>
              <Typography component="span" sx={{ fontWeight: 600 }}>{count(s.sessions)}</Typography>
              {lossText && <Typography component="span" variant="body2" color="text.secondary">{lossText}</Typography>}
              {isBiggest && (
                <Typography component="span" variant="body2" sx={{ color: 'error.dark', fontWeight: 700 }}>Biggest leak</Typography>
              )}
              {compare && (
                <Typography component="span" variant="body2" color="text.secondary" sx={{ ml: 'auto' }}>
                  {`Previous period: ${s.previous === null ? '—' : count(s.previous)}`}
                </Typography>
              )}
            </Box>
            <Box aria-hidden sx={{ height: 12, borderRadius: 1, bgcolor: 'action.hover' }}>
              <Box
                data-testid="funnel-bar"
                style={{ width: `${widthPercent(s.sessions, first)}%` }}
                sx={{ height: '100%', borderRadius: 1, bgcolor: isBiggest ? 'error.main' : 'primary.main' }}
              />
            </Box>
          </Box>
        );
      })}
    </Box>
  );
}
