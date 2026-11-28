/** TASK-18 I7: the event influence handler on the player world (spec §4.3, AC7). */
import { describe, expect, it } from 'vitest';
import type { ChatProvider, ChatRequest, ChatResponse, HealthResult } from '../../../src/server/llm/types.ts';
import { PriorityLlmQueue } from '../../../src/server/llm/queue.ts';
import type { PlayerWorldSave } from '../../../src/server/player/index.ts';
import type { InfluenceSaveData } from '../../../src/server/persistence/types.ts';
import { InfluenceService } from '../../../src/server/sim/influence.ts';
import type { EventBody, EventOutcomes, InfluenceRequest } from '../../../src/shared/influence.ts';
import { at } from '../../../src/shared/time.ts';
import { PLAYER_ID, type Location, type VillageEvent } from '../../../src/shared/types.ts';
import { profile, setup, villager } from './fake-host.ts';

const BODY: EventBody = {
  title: 'Lantern walk',
  text: 'Bring a lantern, we walk around the square.',
  location: 'square',
  time: '10:00',
};
const event = (over: Partial<EventBody> = {}): InfluenceRequest => ({
  endpoint: 'event',
  body: { ...BODY, ...over },
});

const loc = (l: Pick<Location, 'id' | 'name' | 'kind'> & Partial<Location>): Location => ({
  area: { x: 20, y: 8, w: 2, h: 2 },
  entry: { x: 20, y: 10 },
  ...l,
});

function world(
  opts: {
    restore?: { pw: Partial<PlayerWorldSave>; influence: InfluenceSaveData; events: VillageEvent[] };
  } = {},
) {
  const { host, pw } = setup(opts.restore ? { restore: opts.restore.pw } : {});
  host.map.locations.push(
    loc({ id: 'cafe', name: 'Cafe', kind: 'food', hours: { open: '08:00', close: '12:00' } }),
    loc({ id: 'forest_glade', name: 'Glade', kind: 'nature', district: 'forest' }),
    loc({ id: 'hotel', name: 'Hotel', kind: 'public' }),
    loc({ id: 'butcher', name: 'Butcher', kind: 'shop' }),
  );
  if (opts.restore) host.events.push(...structuredClone(opts.restore.events));
  host.time = at(0, '08:00');
  const town: string[] = [];
  const service = new InfluenceService({
    config: { perGameDay: 6, logMax: 500 },
    now: () => host.time,
    busy: () => false,
    townLog: (text) => {
      town.push(text);
      return new Date(0).toISOString();
    },
    emit: () => {},
    ...(opts.restore ? { restore: opts.restore.influence } : {}),
  });
  pw.registerInfluence(service);
  return { host, pw, service, town };
}

const outcomes = (service: InfluenceService, i = 0) => service.log({}).entries[i]!.outcomes as EventOutcomes;

const refusal = (res: unknown, field: string) =>
  expect(res).toMatchObject({ ok: false, status: 422, error: 'invalid', field });

describe('event influence: a real, attendable player-hosted event', () => {
  it('adds a scheduled VillageEvent hosted by the player, inviting every resident, and posts its notice', () => {
    const { host, pw, service, town } = world();
    host.add(profile('vic', 'Vic', 'hotel', { transient: true }), villager('vic', { x: 14, y: 10 }));
    const res = service.apply(event({ minutes: 90 }));
    expect(res).toMatchObject({ ok: true, id: 'inf_1', tick: at(0, '08:00') });
    const eventId = res.ok ? res.refs.eventId : undefined;
    expect(eventId).toMatch(/^event_\d+_\d+$/);

    expect(host.events).toHaveLength(1);
    expect(host.events[0]).toEqual({
      id: eventId,
      title: 'Lantern walk',
      description: BODY.text,
      hostId: PLAYER_ID,
      locationId: 'square',
      start: at(0, '10:00'),
      end: at(0, '11:30'),
      invitees: ['ada', 'ben', 'cy', 'dot'],
      accepted: [],
      declined: [],
      attendees: [],
      status: 'scheduled',
    });
    // The notice is on the board at once, tied to the event and taken down when it ends.
    const notices = pw.post.notices();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      authorId: PLAYER_ID,
      eventId,
      expiresAt: at(0, '11:30'),
      text: expect.stringContaining('Lantern walk at Town square, 10:00'),
    });
    expect(service.log({}).entries[0]).toMatchObject({
      endpoint: 'event',
      targets: ['ada', 'ben', 'cy', 'dot'],
      refs: { eventId },
      outcomes: { accepted: [], declined: [], attended: [], status: 'scheduled' },
    });
    expect(town).toEqual([`${pw.state.name} announced "Lantern walk" at Town square, 10:00 [influence]`]);
    // One notice only, even after the post office's own per-tick event notices run.
    pw.update(1);
    expect(pw.post.notices()).toHaveLength(1);
  });

  it('minutes defaults to 120', () => {
    const { host, service } = world();
    expect(service.apply(event()).ok).toBe(true);
    expect(host.events[0]!.end - host.events[0]!.start).toBe(120);
  });

  it('outcomes follow the event: decisions, who was there from the start, and the end', () => {
    const { host, pw, service } = world();
    service.apply(event());
    const ev = host.events[0]!;
    ev.accepted.push('ada', 'ben');
    ev.declined.push('cy');
    pw.update(1);
    expect(outcomes(service)).toEqual({
      accepted: ['ada', 'ben'],
      declined: ['cy'],
      attended: [],
      status: 'scheduled',
    });

    host.time = ev.start;
    ev.status = 'happening';
    const square = host.map.locations.find((l) => l.id === 'square')!;
    const ada = host.states.find((s) => s.id === 'ada')!;
    const ben = host.states.find((s) => s.id === 'ben')!;
    ada.pos = { ...square.entry };
    ben.pos = { x: 1, y: 1 };
    host.states.find((s) => s.id === 'cy')!.pos = { x: 1, y: 2 };
    pw.update(1);
    expect(outcomes(service)).toMatchObject({ status: 'happening', attended: ['ada'] });

    // While it runs, attended is who is there now: Ben arrives, Ada leaves.
    ben.pos = { x: square.area.x + 1, y: square.area.y + 1 };
    ada.pos = { x: 1, y: 1 };
    pw.update(1);
    expect(outcomes(service).attended).toEqual(['ben']);

    // At the end it is the event's own record (present for at least half the event).
    host.time = ev.end;
    ev.status = 'done';
    ev.attendees = ['ben'];
    pw.update(1);
    expect(outcomes(service)).toEqual({
      accepted: ['ada', 'ben'],
      declined: ['cy'],
      attended: ['ben'],
      status: 'done',
    });
  });

  it('a passer-by, a visitor or a decliner seen at the place is not an attendee once the event is done', () => {
    const { host, pw, service } = world();
    host.add(profile('vic', 'Vic', 'hotel', { transient: true }), villager('vic', { x: 1, y: 3 }));
    service.apply(event());
    const ev = host.events[0]!;
    ev.accepted.push('ada');
    ev.declined.push('cy');
    host.time = ev.start;
    ev.status = 'happening';
    const square = host.map.locations.find((l) => l.id === 'square')!;
    for (const s of host.states) s.pos = { ...square.entry };
    pw.update(1);
    expect(outcomes(service).attended).toEqual(['ada', 'ben', 'cy', 'vic']);
    for (const s of host.states) if (s.id !== 'ada') s.pos = { x: 1, y: 1 };
    pw.update(1);
    expect(outcomes(service).attended).toEqual(['ada']);

    host.time = ev.end;
    ev.status = 'done';
    ev.attendees = ['ada'];
    pw.update(1);
    expect(outcomes(service).attended).toEqual(['ada']);
    // Tracking stopped: later movement changes nothing.
    for (const s of host.states) s.pos = { ...square.entry };
    pw.update(1);
    expect(outcomes(service).attended).toEqual(['ada']);
  });

  it('the player is never listed, even if the engine record had them', () => {
    const { host, pw, service } = world();
    service.apply(event());
    const ev = host.events[0]!;
    host.time = ev.end;
    ev.status = 'done';
    ev.attendees = [PLAYER_ID, 'ben'];
    pw.update(1);
    expect(outcomes(service).attended).toEqual(['ben']);
  });

  it('a cancelled event ends tracking with status cancelled', () => {
    const { host, pw, service } = world();
    service.apply(event());
    host.events[0]!.status = 'cancelled';
    pw.update(1);
    expect(outcomes(service).status).toBe('cancelled');
  });
});

describe('event influence: 422 on time and place', () => {
  it('a location that does not exist, a house, the hotel or the butcher', () => {
    const { host, service } = world();
    for (const location of ['nowhere', 'house_ada', 'player_home', 'hotel', 'butcher'])
      refusal(service.apply(event({ location })), 'location');
    expect(host.events).toEqual([]);
    expect(service.budget().usedToday).toBe(0);
    expect(service.log({}).entries).toEqual([]);
  });

  it('a place that is closed for any part of the span', () => {
    const { service } = world();
    // The cafe is open 08:00-12:00.
    refusal(service.apply(event({ location: 'cafe', time: '11:00', minutes: 90 })), 'location');
    expect(service.apply(event({ location: 'cafe', time: '10:00', minutes: 120 })).ok).toBe(true);
  });

  it('the forest closes at 22:00', () => {
    const { host, service } = world();
    // Late bedtimes, so only the forest's hours can refuse it.
    for (const p of host.profiles.values()) p.sleepTime = '23:59';
    refusal(service.apply(event({ location: 'forest_glade', time: '21:00', minutes: 90 })), 'location');
    expect(service.apply(event({ location: 'forest_glade', time: '20:00', minutes: 120 })).ok).toBe(true);
  });

  it('a start less than 30 game minutes from now, or earlier today', () => {
    const { host, service } = world();
    host.time = at(0, '09:31');
    refusal(service.apply(event({ time: '10:00' })), 'time');
    refusal(service.apply(event({ time: '07:00' })), 'time');
    host.time = at(0, '09:30');
    expect(service.apply(event({ time: '10:00' })).ok).toBe(true);
  });

  it('"time" is today: on day 2 an HH:MM is that day', () => {
    const { host, service } = world();
    host.time = at(2, '08:00');
    const res = service.apply(event({ time: '10:00' }));
    expect(res.ok).toBe(true);
    expect(host.events[0]!.start).toBe(at(2, '10:00'));
  });

  it('an end less than 60 minutes before the earliest resident bedtime; visitors do not count', () => {
    const { host, service } = world();
    host.add(
      profile('vic', 'Vic', 'hotel', { transient: true, sleepTime: '19:00' }),
      villager('vic', { x: 14, y: 10 }),
    );
    // Everyone sleeps at 22:00: the event must end by 21:00.
    refusal(service.apply(event({ time: '20:00', minutes: 61 })), 'time');
    expect(service.apply(event({ time: '20:00', minutes: 60 })).ok).toBe(true);
  });

  it('the earliest resident bedtime decides', () => {
    const { host, service } = world();
    host.profiles.get('ben')!.sleepTime = '20:30';
    // Ben sleeps at 20:30: the event must end by 19:30.
    refusal(service.apply(event({ time: '18:00', minutes: 120 })), 'time');
    expect(service.apply(event({ time: '18:00', minutes: 90 })).ok).toBe(true);
  });

  it('a malformed time, minutes out of range, empty or long text from a direct caller', () => {
    const { host, service } = world();
    refusal(service.apply(event({ time: '9:00' })), 'time');
    refusal(service.apply(event({ time: '25:00' })), 'time');
    refusal(service.apply(event({ minutes: 29 })), 'minutes');
    refusal(service.apply(event({ minutes: 181 })), 'minutes');
    refusal(service.apply(event({ minutes: 60.5 })), 'minutes');
    refusal(service.apply(event({ title: '  ' })), 'title');
    refusal(service.apply(event({ title: 'x'.repeat(41) })), 'title');
    refusal(service.apply(event({ text: 'x'.repeat(201) })), 'text');
    expect(host.events).toEqual([]);
  });
});

describe('event influence: 409 conflicts', () => {
  it('a second event while one is scheduled or running is event_pending', () => {
    const { host, pw, service } = world();
    expect(service.apply(event()).ok).toBe(true);
    expect(service.apply(event({ time: '12:00' }))).toEqual({
      ok: false,
      status: 409,
      error: 'event_pending',
    });
    host.time = host.events[0]!.start;
    host.events[0]!.status = 'happening';
    pw.update(1);
    expect(service.apply(event({ time: '14:00' }))).toMatchObject({ status: 409, error: 'event_pending' });
    host.events[0]!.status = 'done';
    pw.update(1);
    expect(service.apply(event({ time: '14:00' })).ok).toBe(true);
    expect(host.events).toHaveLength(2);
    expect(service.budget().usedToday).toBe(2);
  });

  it('a villager event or the toolbar party does not block an influence event', () => {
    const { host, service } = world();
    host.events.push({
      id: 'event_1_1',
      title: 'Picnic',
      description: 'Picnic',
      hostId: 'ada',
      locationId: 'park',
      start: at(0, '12:00'),
      end: at(0, '14:00'),
      invitees: ['ben'],
      accepted: [],
      declined: [],
      attendees: [],
      status: 'scheduled',
    });
    expect(service.apply(event()).ok).toBe(true);
  });

  it('a full board is board_full and no villager notice is evicted', () => {
    const { host, pw, service } = world();
    const max = 12;
    for (let i = 0; i < max; i++) pw.post.postNotice('ada', `Notice ${i}`, host.time);
    const before = pw.post.notices().map((n) => n.id);
    expect(before).toHaveLength(max);
    expect(service.apply(event())).toEqual({ ok: false, status: 409, error: 'board_full' });
    expect(pw.post.notices().map((n) => n.id)).toEqual(before);
    expect(host.events).toEqual([]);
    expect(service.budget().usedToday).toBe(0);
  });

  it('422 comes before 409', () => {
    const { service } = world();
    service.apply(event());
    refusal(service.apply(event({ location: 'nowhere' })), 'location');
  });
});

/** A provider that never answers: every job stays running or queued. */
class StuckProvider implements ChatProvider {
  readonly kind = 'mock' as const;
  readonly model = 'stuck';
  chat(_req: ChatRequest): Promise<ChatResponse> {
    return new Promise(() => {});
  }
  health(): Promise<HealthResult> {
    return Promise.resolve({ ok: true, message: 'stuck' });
  }
}

describe('event influence: room in the LLM queue for every decision', () => {
  function crowded(cap: number, queued: number, residents: number) {
    const w = world();
    const queue = new PriorityLlmQueue({ chat: new StuckProvider(), concurrency: 1, maxQueued: cap });
    w.host.llm = queue;
    const dropped: string[] = [];
    // One job runs; the rest wait.
    for (let i = 0; i <= queued; i++)
      queue
        .enqueue({ task: 'importance.rate', messages: [{ role: 'user', content: `job ${i}` }] })
        .catch((err: Error) => dropped.push(err.message));
    for (let i = w.host.profiles.size; i < residents; i++)
      w.host.add(profile(`r${i}`, `R${i}`, 'house_ben'), villager(`r${i}`, { x: 3 + i, y: 12 }));
    return { ...w, queue, dropped };
  }

  it('cap 8 with 5 queued: an event for 11 residents is 503 busy and no queued job is dropped', async () => {
    const { host, service, queue, dropped } = crowded(8, 5, 11);
    expect(queue.stats().queued).toBe(5);
    expect(service.apply(event())).toEqual({ ok: false, status: 503, error: 'busy' });
    await Promise.resolve();
    expect(queue.stats().queued).toBe(5);
    expect(dropped).toEqual([]);
    expect(host.events).toEqual([]);
    expect(service.budget().usedToday).toBe(0);
    expect(service.log({}).entries).toEqual([]);
  });

  it('accepted when every invitee fits in the free space', () => {
    const { service } = crowded(16, 5, 11);
    expect(service.apply(event()).ok).toBe(true);
  });

  it('a 422 is still a 422 when the queue is full', () => {
    const { service } = crowded(8, 5, 11);
    refusal(service.apply(event({ location: 'nowhere' })), 'location');
  });
});

describe('event influence: save and restore', () => {
  it('a restored scheduled event still blocks a second one and its outcomes keep updating', () => {
    const a = world();
    a.service.apply(event());
    a.host.events[0]!.accepted.push('ada');
    a.pw.update(1);
    const saved = {
      pw: structuredClone(a.pw.serialize()),
      influence: structuredClone(a.service.serialize()),
      events: structuredClone(a.host.events),
    };
    const b = world({ restore: saved });
    expect(b.service.apply(event({ time: '12:00' }))).toMatchObject({ status: 409, error: 'event_pending' });
    b.host.events[0]!.declined.push('ben');
    b.pw.update(1);
    expect(outcomes(b.service)).toMatchObject({ accepted: ['ada'], declined: ['ben'], status: 'scheduled' });
    // The restored notice is not posted twice.
    expect(b.pw.post.notices()).toHaveLength(1);
  });
});
