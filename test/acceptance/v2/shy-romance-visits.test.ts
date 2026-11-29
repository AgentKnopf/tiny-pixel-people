/**
 * AC25, post office visits: Franzi keeps dropping by the post office, measured over 12 seeded
 * weeks instead of one. A single week is chaotic: any change to needs, plans or chats moves where
 * Franzi is when her visit starts, and one seed swings by 2 days either way (seed 25 went 5 -> 3
 * with an unrelated needs fix). Pooled over 84 days the same changes move the totals by a few days,
 * while a real regression (visits planned on fewer days, or planned visits she no longer reaches)
 * moves them by ten or more. See the thresholds below.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { at, dayOf } from '../../../src/shared/time.ts';
import type { VillagerState } from '../../../src/shared/types.ts';
import { readyV2, waitingForV2 } from '../../helpers/features.ts';
import { V2 } from '../../helpers/v2.ts';
import { createTestWorld } from '../../helpers/world.ts';

const F = [...V2.romance, 'postOffice' as const];
const FRANZI = 'franzi';
const POST_OFFICE = 'post_office';
const DAYS = 7;
const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
const TOTAL = SEEDS.length * DAYS;
// Spec v2 §7.1: a visit on most days (romance.shyVisitChance 0.7), 20-40 minutes in opening hours.
// Measured on seeds 1-12 (main ce15d75 / with PR #86): planned 58/84 days, reached 52 / 49 of 84,
// 90% / 85% of planned days. A 40-seed sweep put a random 12-seed panel through both visit checks
// 100% / 98% of the time, and failed it for visits planned half as often (0% pass) and for visits
// cut to 10-20 minutes (11% pass).
const MIN_PLANNED_DAYS = Math.ceil(0.5 * TOTAL);
const MIN_VISIT_DAYS = Math.ceil(0.5 * TOTAL);
const MIN_REACHED_SHARE = 0.75;

interface Week {
  seed: number;
  shyCrush: boolean;
  planned: Set<number>;
  visited: Set<number>;
}

const VISIT = 'drop by the post office';

// Only the inserted visit counts: an errand that happens to be at the post office must not hide a broken insertion.
const visitPlanned = (v: VillagerState, day: number) =>
  v.plan?.day === day && v.plan.blocks.some((b) => b.locationId === POST_OFFICE && b.activity === VISIT);

async function week(seed: number): Promise<Week> {
  const w = await createTestWorld({ villagers: 12, seed, startAt: '06:00' });
  const shyCrush = (w.state().romances ?? []).some(
    (r) => r.shy && r.stage === 'crush' && r.pair.includes(FRANZI) && r.pair.includes('laude'),
  );
  const out: Week = { seed, shyCrush, planned: new Set(), visited: new Set() };
  try {
    await w.advanceTo(at(DAYS, '06:00'), {
      onStep: ({ time, snapshot }) => {
        const v = snapshot().villagers.find((x) => x.id === FRANZI);
        if (!v) return;
        const day = dayOf(time);
        if (day >= DAYS) return;
        if (visitPlanned(v, day)) out.planned.add(day);
        if (v.locationId === POST_OFFICE) out.visited.add(day);
      },
    });
  } finally {
    w.dispose();
  }
  return out;
}

const table = (weeks: Week[]) =>
  weeks
    .map(
      (x) =>
        `seed ${x.seed}: planned ${[...x.planned].join(',') || '-'} visited ${[...x.visited].join(',') || '-'}`,
    )
    .join('\n');

describe.skipIf(!readyV2(...F))(
  `AC25: Franzi's post office visits over 12 seeded weeks${waitingForV2(...F)}`,
  () => {
    const weeks: Week[] = [];

    beforeAll(async () => {
      for (const seed of SEEDS) weeks.push(await week(seed));
    }, 900_000);

    it('every seed starts with the shy crush between Franzi and Laude', () => {
      expect(weeks.filter((x) => !x.shyCrush).map((x) => x.seed)).toEqual([]);
    });

    it(`her plans have a post office visit on at least ${MIN_PLANNED_DAYS} of the ${TOTAL} days`, () => {
      const planned = weeks.reduce((n, x) => n + x.planned.size, 0);
      expect(planned, table(weeks)).toBeGreaterThanOrEqual(MIN_PLANNED_DAYS);
    });

    it(`she is at the post office on at least ${MIN_VISIT_DAYS} of the ${TOTAL} days`, () => {
      const visited = weeks.reduce((n, x) => n + x.visited.size, 0);
      expect(visited, table(weeks)).toBeGreaterThanOrEqual(MIN_VISIT_DAYS);
    });

    it(`she gets there on at least ${MIN_REACHED_SHARE * 100}% of the days a visit is planned`, () => {
      const planned = weeks.reduce((n, x) => n + x.planned.size, 0);
      const reached = weeks.reduce((n, x) => n + [...x.planned].filter((d) => x.visited.has(d)).length, 0);
      expect(planned).toBeGreaterThan(0);
      expect(reached / planned, `${reached}/${planned}\n${table(weeks)}`).toBeGreaterThanOrEqual(
        MIN_REACHED_SHARE,
      );
    });

    it('she visits on more than one day in most weeks', () => {
      const repeated = weeks.filter((x) => x.visited.size >= 2).length;
      expect(repeated, table(weeks)).toBeGreaterThanOrEqual(SEEDS.length - 1);
    });
  },
);
