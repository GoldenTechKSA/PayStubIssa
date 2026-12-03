import { describe, expect, it, vi } from 'vitest';
import { lastJob, recordJob, recordProcessStart, withRollupMarker } from '../src/admin/job-runs';
import { openDatabase } from '../src/db';
import { makeService, makeTelemetry } from './helpers';

describe('job markers', () => {
  it('round-trips the latest run of a job', () => {
    const db = openDatabase(':memory:');
    expect(lastJob(db, 'rollup')).toBeNull();
    recordJob(db, 'rollup', '2 days written', new Date('2026-12-03T01:00:00Z'));
    recordJob(db, 'rollup', undefined, new Date('2026-12-03T02:00:00Z'));
    recordJob(db, 'orders_prune', '0 orders deleted', new Date('2026-12-03T03:00:00Z'));
    expect(lastJob(db, 'rollup')).toEqual({ at: '2026-12-03T02:00:00.000Z', detail: null });
    expect(lastJob(db, 'orders_prune')?.detail).toBe('0 orders deleted');
  });

  it('never throws when the write fails', () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const broken: any = { prepare: () => { throw new Error('read-only database'); } };
    expect(() => recordJob(broken, 'rollup')).not.toThrow();
    expect(() => recordProcessStart(broken)).not.toThrow();
    expect(err).toHaveBeenCalledWith('[job-runs] could not record a job run:', 'read-only database');
    err.mockRestore();
  });

  it('adds one process_starts row per boot', () => {
    const db = openDatabase(':memory:');
    recordProcessStart(db, new Date('2026-12-03T01:00:00Z'));
    recordProcessStart(db, new Date('2026-12-03T05:00:00Z'));
    expect(db.prepare('SELECT at FROM process_starts ORDER BY at').all()).toEqual([{ at: '2026-12-03T01:00:00.000Z' }, { at: '2026-12-03T05:00:00.000Z' }]);
  });

  it('marks a roll-up only when it wrote days', () => {
    const db = openDatabase(':memory:');
    const results = [[], ['2026-12-02', '2026-12-03']];
    const marked = withRollupMarker({ run: () => results.shift()! }, db);
    expect(marked.run()).toEqual([]);
    expect(lastJob(db, 'rollup')).toBeNull();
    expect(marked.run()).toEqual(['2026-12-02', '2026-12-03']);
    expect(lastJob(db, 'rollup')?.detail).toBe('2 days written');
  });

  it('is left by the telemetry and order prunes', () => {
    const { db, service } = makeService({ retentionDays: 30 });
    const { telemetry } = makeTelemetry(db);
    telemetry.prune();
    service.prune();
    expect(lastJob(db, 'telemetry_prune')?.detail).toBe('0 rows deleted');
    expect(lastJob(db, 'orders_prune')?.detail).toBe('0 orders deleted');
  });
});
