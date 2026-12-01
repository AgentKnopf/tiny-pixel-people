/**
 * A hungry villager at a meal is not pulled into chats by other villagers. Before, one walk-and-talk
 * chat after another took a villager away from the bakery, each after about a minute of eating, and
 * hunger stayed at 0 for hours (seed 33, Franzi).
 */
import { describe, expect, it } from 'vitest';
import { formatClock } from '../../../src/shared/time.ts';
import { fixesHunger } from '../../../src/server/cognition/planning.ts';
import { ready, SIM_FEATURES, waitingFor } from '../../helpers/features.ts';
import { createTestWorld, currentBlock } from '../../helpers/world.ts';

const FEATURES = [...SIM_FEATURES, 'needs'] as const;

describe.skipIf(!ready(...FEATURES))(`chats during a hungry meal${waitingFor(...FEATURES)}`, () => {
  it('no chat, first or repeated, takes a villager with hunger below 20 away from a meal or a hunger override', async () => {
    const w = await createTestWorld({
      villagers: 12,
      seed: 33,
      startAt: '07:00',
      config: { needs: { decayPerHour: { hunger: 30, energy: 4, social: 5, fun: 4 } } },
    });
    const seen = new Set<string>();
    const interrupted: string[] = [];
    let hungryMeals = 0;
    await w.advanceTo('22:00', {
      chunk: 1,
      onStep: ({ time, snapshot }) => {
        const villagers = new Map(snapshot().villagers.map((v) => [v.id, v]));
        for (const v of villagers.values()) {
          const b = currentBlock(v, time);
          if (v.needs.hunger < 18 && b && fixesHunger(b.activity)) hungryMeals++;
        }
        for (const c of w.conversations()) {
          if (seen.has(c.id)) continue;
          seen.add(c.id);
          for (const id of c.participants) {
            const v = villagers.get(id);
            const b = v && currentBlock(v, c.startedAt);
            // A minute between the decision and this check: allow for that minute's decay.
            if (v && b && !b.eventId && !b.taskId && v.needs.hunger < 19 && fixesHunger(b.activity))
              interrupted.push(
                `${id} ${formatClock(c.startedAt)} hunger ${v.needs.hunger.toFixed(1)} "${b.activity}"`,
              );
          }
        }
      },
    });
    w.dispose();
    expect(hungryMeals).toBeGreaterThan(0);
    expect(interrupted).toEqual([]);
  }, 180_000);
});
