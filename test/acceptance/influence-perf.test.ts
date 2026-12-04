/**
 * TASK-18 I8, AC12 (specs/influence-api-v2.md §9, §11): six influences in one game day, three of
 * them notes read in the evening, leave the share of next-day plans that come from the model where
 * a day without influences has it. The model is slow and has one slot, and the clock is paced in
 * real time, so tomorrow's plans and note replies wait for the same slot. Runs in the serial perf
 * project because the pacing is wall-clock.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MockChatProvider } from '../../src/server/llm/providers/mock.ts';
import type { LlmTask } from '../../src/server/llm/types.ts';
import type { NoteOutcomes } from '../../src/shared/influence.ts';
import { isAwakeAt } from '../../src/server/sim/plan.ts';
import { at } from '../../src/shared/time.ts';
import type { GameMinutes, VillagerId } from '../../src/shared/types.ts';
import { startInfluenceServer, type InfluenceServer } from '../helpers/influence-server.ts';
import { sleep } from '../helpers/world.ts';

/** Real ms per model call and per game minute (see slow-model-v2.test.ts for the ratio). */
const LATENCY_MS = Number(process.env.TPP_AC12_LATENCY_MS ?? 120);
const PACE_MS = 5;
const SEED = 16;
const VILLAGERS = 12;
const START = at(0, '06:00');
/** Day 1's plans are settled by then (made the evening before, or at dawn). */
const END = at(1, '09:00');
const NOTE_TEXT = 'Someone left fresh plums on the bench by the fountain, help yourself.';

interface Run {
  /** Day-1 plan source per resident. */
  sources: Map<VillagerId, string>;
  /** Every model task enqueued, in order, with the game time and queue priority. */
  enqueued: { task: LlmTask; at: GameMinutes; priority: number | undefined; load: number }[];
  /** When each note influence was read (game minutes), from the influence log at the end. */
  notesReadAt: (number | null)[];
  accepted: string[];
  refused: string[];
  /** 503 busy answers that were retried. */
  busy: number;
}

/** Returns false to be tried again a game minute later (503 busy). */
type Step = { at: GameMinutes; send: (s: InfluenceServer) => Promise<boolean> };

async function day(plan: (run: Run) => Step[]): Promise<Run> {
  const provider = new MockChatProvider('mock');
  provider.setLatency(LATENCY_MS);
  const s = await startInfluenceServer({
    villagers: VILLAGERS,
    seed: SEED,
    startAt: START,
    provider,
    drainLlm: false,
    embeddings: false,
    config: { llm: { concurrency: 1 }, sim: { wakeUpTimeoutSec: 0 } },
  });
  const run: Run = { sources: new Map(), enqueued: [], notesReadAt: [], accepted: [], refused: [], busy: 0 };
  const queue = (
    s.engine as unknown as {
      queue: {
        enqueue: (r: { task: LlmTask }, o?: { priority?: number }) => unknown;
        stats: () => { queued: number; running: number };
      };
    }
  ).queue;
  const enqueue = queue.enqueue.bind(queue);
  queue.enqueue = (req, opts) => {
    const { queued, running } = queue.stats();
    run.enqueued.push({
      task: req.task,
      at: s.world.now(),
      priority: opts?.priority,
      load: queued + running,
    });
    return enqueue(req, opts);
  };
  const pending = plan(run).sort((a, b) => a.at - b.at);
  try {
    while (s.world.now() < END) {
      for (const step of pending.filter((p) => p.at <= s.world.now())) {
        // A 503 is retried every game minute until the end, like a caller that backs off.
        if (await step.send(s)) pending.splice(pending.indexOf(step), 1);
      }
      await s.world.advance(1, { chunk: 1 });
      await sleep(PACE_MS);
    }
    for (const v of s.world.state().villagers) {
      if (s.world.profile(v.id).transient) continue;
      run.sources.set(v.id, v.plan?.day === 1 ? v.plan.source : 'none');
    }
    run.notesReadAt = (await s.log()).entries
      .filter((e) => e.endpoint === 'note')
      .map((e) => (e.outcomes as NoteOutcomes).readAt ?? null);
  } finally {
    await s.close();
  }
  return run;
}

const share = (r: Run) => [...r.sources.values()].filter((x) => x === 'llm').length / r.sources.size;

/** Residents with a house door who are home and awake in the evening. */
function noteTargets(s: InfluenceServer, n: number): VillagerId[] {
  return s.engine.profiles
    .filter((p) => {
      const home = s.engine.map.locations.find((l) => l.id === p.homeId);
      return !p.transient && home?.kind === 'house' && !!home.door && isAwakeAt(p, at(0, '20:30'));
    })
    .slice(0, n)
    .map((p) => p.id);
}

async function send(s: InfluenceServer, run: Run, endpoint: string, body: unknown): Promise<boolean> {
  const r = await s.post(endpoint, body);
  if (r.status === 503) {
    run.busy++;
    return false;
  }
  const to = (body as { to?: string }).to;
  (r.status === 200 ? run.accepted : run.refused).push(
    `${endpoint}${to ? ` ${to}` : ''} ${r.status}${r.status === 200 ? '' : ` ${r.body}`}`,
  );
  return true;
}

describe('AC12: next-day plans with six influences', () => {
  let base: Run;
  let infl: Run;

  beforeAll(async () => {
    base = await day(() => []);
    infl = await day((run) => [
      {
        at: at(0, '11:00'),
        send: (s) =>
          send(s, run, 'rumour', { to: 'mia', text: 'The baker is trying a new rye bread.', source: 'crow' }),
      },
      {
        at: at(0, '12:00'),
        send: (s) =>
          send(s, run, 'nudge', { agent: 'tom', thought: 'Maybe I should visit the lake tomorrow.' }),
      },
      {
        at: at(0, '14:00'),
        send: (s) =>
          send(s, run, 'event', {
            title: 'Plum tasting',
            text: 'Plums for everyone at the square.',
            location: 'square',
            time: '16:00',
            minutes: 60,
          }),
      },
      {
        at: at(0, '19:30'),
        send: async (s) => {
          const left = noteTargets(s, 3).filter((to) => !run.accepted.some((a) => a.includes(`note ${to}`)));
          for (const to of left)
            if (!(await send(s, run, 'note', { to, text: NOTE_TEXT, signed: 'a neighbour' }))) return false;
          return true;
        },
      },
    ]);
  }, 600_000);

  afterAll(() => {
    console.log(
      `AC12 latency ${LATENCY_MS} ms: model share of day-1 plans without influences ${share(base).toFixed(3)} ` +
        `(${[...base.sources.values()].join(',')}), with six ${share(infl).toFixed(3)} (${[...infl.sources.values()].join(',')}); ` +
        `accepted ${JSON.stringify(infl.accepted)}, 503 retries ${infl.busy}`,
    );
  });

  it('all six influences are accepted, three of them notes in the evening', () => {
    // Six is also the default day limit (perGameDay), so a seventh would get 429.
    expect(infl.refused).toEqual([]);
    expect(infl.accepted).toHaveLength(6);
    expect(infl.accepted.filter((a) => a.startsWith('note'))).toHaveLength(3);
  });

  it('the three notes are read in the evening, before day 1', () => {
    expect(infl.notesReadAt).toHaveLength(3);
    for (const t of infl.notesReadAt) {
      expect(t).not.toBeNull();
      expect(t!).toBeGreaterThanOrEqual(at(0, '19:30'));
      expect(t!).toBeLessThan(at(1, '00:00'));
    }
  });

  it('every resident has a plan for day 1 in both runs', () => {
    expect(base.sources.size).toBeGreaterThanOrEqual(10);
    expect([...base.sources.values(), ...infl.sources.values()].filter((x) => x === 'none')).toEqual([]);
  });

  it('the share of day-1 plans from the model is the same as without influences', () => {
    expect(share(base)).toBeGreaterThan(0);
    expect(share(infl)).toBeGreaterThanOrEqual(share(base));
  });

  it("evening note replies queue below tomorrow's plans", () => {
    const replies = infl.enqueued.filter((e) => e.task === 'note.reply');
    const tomorrow = infl.enqueued.filter(
      (e) => e.task === 'plan.day' && e.at >= at(0, '18:00') && e.at < END,
    );
    expect(replies.length).toBeGreaterThanOrEqual(1);
    expect(tomorrow.length).toBeGreaterThan(0);
    for (const r of replies) for (const p of tomorrow) expect(r.priority!).toBeLessThan(p.priority!);
  });

  it("tomorrow's plans and note replies compete: some plan is queued while the model is busy after a reply is queued", () => {
    const firstReply = infl.enqueued.find((e) => e.task === 'note.reply')!;
    const contended = infl.enqueued.filter(
      (e) => e.task === 'plan.day' && e.at >= firstReply.at && e.at < END && e.load > 0,
    );
    expect(contended.length).toBeGreaterThan(0);
  });
});
