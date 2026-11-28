/** TASK-18 I7: event influence through HTTP and the real engine and minds (spec §4.3, AC7). */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { startServer } from '../../../src/server/net/server.ts';
import type { Engine } from '../../../src/server/sim/engine.ts';
import type { EventOutcomes } from '../../../src/shared/influence.ts';
import { at } from '../../../src/shared/time.ts';
import { PLAYER_ID, type Notice, type VillageEvent } from '../../../src/shared/types.ts';
import { createSimTestWorld } from '../../helpers/sim.ts';
import { createTestWorld, type TestWorld } from '../../helpers/world.ts';

const TOKEN = 'influence-event-token-0123456789abcdefghi';
const HEADERS = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
const CONFIG = { influence: { enabled: true, token: TOKEN }, player: { name: 'Kestrel' } };
const BODY = {
  title: 'Lantern walk',
  text: 'Bring a lantern, we walk around the square.',
  location: 'square',
};

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of closers.splice(0)) await c();
});

async function boot(engine: Engine) {
  const server = await startServer({
    host: '127.0.0.1',
    port: 0,
    staticDir: 'dist/client',
    debug: false,
    llm: { provider: 'mock', model: 'mock-model', embeddings: null },
    engine,
    observer: { config: engine.config.observer, source: engine },
    influence: { config: engine.config.influence },
  });
  closers.push(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;
  return {
    post: async (body: unknown) => {
      const r = await fetch(`${base}/api/influence/event`, {
        method: 'POST',
        headers: HEADERS,
        body: JSON.stringify(body),
      });
      return { status: r.status, json: (await r.json()) as Record<string, unknown> };
    },
    notices: async () => (await (await fetch(`${base}/api/notices`)).json()) as unknown,
  };
}

describe('POST /api/influence/event', () => {
  it('200 with the event id and the notice; past time 422, closed place 422, second event 409', async () => {
    const { engine } = createSimTestWorld({ config: CONFIG, startAt: '10:00' });
    const { post, notices } = await boot(engine);

    expect(await post({ ...BODY, time: '09:00' })).toMatchObject({
      status: 422,
      json: { error: 'invalid', field: 'time' },
    });
    expect(await post({ ...BODY, location: 'house_mia', time: '11:00' })).toMatchObject({
      status: 422,
      json: { field: 'location' },
    });
    // The forest is not walked after 22:00, and nobody would be home in time anyway.
    expect((await post({ ...BODY, location: 'forest', time: '21:30', minutes: 60 })).status).toBe(422);

    const ok = await post({ ...BODY, time: '11:00', minutes: 90 });
    expect(ok.status).toBe(200);
    const eventId = (ok.json.refs as { eventId?: string }).eventId;
    expect(eventId).toMatch(/^event_\d+_\d+$/);
    const ev = engine.events().find((e) => e.id === eventId);
    expect(ev).toMatchObject({
      hostId: PLAYER_ID,
      locationId: 'square',
      start: at(0, '11:00'),
      end: at(0, '12:30'),
    });
    expect(JSON.stringify(await notices())).toContain(eventId!);

    expect(await post({ ...BODY, time: '13:00' })).toEqual({ status: 409, json: { error: 'event_pending' } });
    expect(engine.influence.budget().usedToday).toBe(1);
  });
});

describe('AC7: invitees decide through event.decide and attend', () => {
  let w: TestWorld | undefined;
  let engine: Engine;
  let eventId = '';
  /** The engine may replace the event object when a villager's decision updates it. */
  const event = (): VillageEvent => engine.events().find((e) => e.id === eventId)!;
  let notice: Notice | undefined;
  let atStart: EventOutcomes | undefined;
  const outcomes = () => engine.influenceLog({}).entries[0]!.outcomes as EventOutcomes;

  beforeAll(async () => {
    const world = await createTestWorld({ villagers: 12, seed: 7, startAt: '10:00', config: CONFIG });
    w = world;
    engine = world.engine as unknown as Engine;
    const res = engine.applyInfluence({ endpoint: 'event', body: { ...BODY, time: '11:00', minutes: 90 } });
    if (!res.ok) throw new Error(`event refused: ${JSON.stringify(res)}`);
    eventId = res.refs.eventId!;
    notice = engine.playerWorld.post.notices().find((n) => n.eventId === eventId);
    await world.until(() => event().status === 'happening', 90, 1);
    await world.advance(2);
    atStart = structuredClone(outcomes());
    await world.until(() => event().status === 'done', 120, 1);
  }, 300_000);

  afterAll(() => w?.dispose());

  it('the event invites every resident and its notice is on the board', () => {
    const residents = w!
      .state()
      .villagers.map((v) => v.id)
      .filter((id) => !w!.profile(id).transient);
    expect([...event().invitees].sort()).toEqual([...residents].sort());
    expect(notice).toMatchObject({ authorId: PLAYER_ID, eventId: event().id });
  });

  it('invitees decide; at least one accepts under the mock, and the outcomes match the event', () => {
    expect(event().accepted.length).toBeGreaterThanOrEqual(1);
    expect(event().accepted.length + event().declined.length).toBeGreaterThanOrEqual(
      event().invitees.length - 1,
    );
    expect(outcomes().accepted).toEqual(event().accepted);
    expect(outcomes().declined).toEqual(event().declined);
  });

  it('attended lists who was there from the start, and the event ends done', () => {
    expect(atStart!.status).toBe('happening');
    expect(atStart!.attended.length).toBeGreaterThanOrEqual(1);
    expect(outcomes().status).toBe('done');
    for (const id of atStart!.attended) expect(outcomes().attended).toContain(id);
    for (const id of event().attendees) expect(outcomes().attended).toContain(id);
    // The notice came down when the event ended.
    expect(engine.playerWorld.post.notices().some((n) => n.eventId === event().id)).toBe(false);
  });
});
