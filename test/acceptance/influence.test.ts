/**
 * TASK-18 I8: the whole influence API (specs/influence-api-v2.md AC1-AC11) through real HTTP on
 * seeded worlds with the mock provider, plus the documented local setup (a real `main.ts` process
 * with test/fixtures/influence/influence-demo.json). AC12 is measured in influence-perf.test.ts.
 * The 408 slow-body timeout stays covered at unit level (test/unit/influence-http.test.ts) rather
 * than waiting out a real timeout here.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../../src/server/config.ts';
import type { Engine } from '../../src/server/sim/engine.ts';
import { isAwakeAt } from '../../src/server/sim/plan.ts';
import { isAt } from '../../src/server/sim/world.ts';
import type {
  EventOutcomes,
  InfluenceEntry,
  NoteOutcomes,
  NudgeOutcomes,
  RumourOutcomes,
  WeatherOutcomes,
} from '../../src/shared/influence.ts';
import { at, MINUTES_PER_DAY, parseClock } from '../../src/shared/time.ts';
import { PLAYER_ID, type Memory, type VillageEvent, type VillagerId } from '../../src/shared/types.ts';
import { repoPath } from '../helpers/features.ts';
import {
  authHeaders,
  INFLUENCE_TEST_TOKEN,
  jsonHeaders,
  rawCall,
  startInfluenceServer,
  type InfluenceServer,
  type Reply,
} from '../helpers/influence-server.ts';
import { awake, sleep, type TestWorld } from '../helpers/world.ts';

const PLAYER_NAME = 'Kestrel';
/** A plain memory added next to each influence, so the importance.rate checks have a positive control. */
const CONTROL = { kind: 'conversation', text: 'Ben told me the mill wheel is squeaking again' } as const;
const PATHS = ['rumour', 'note', 'event', 'nudge', 'weather', 'log'].map((p) => `/api/influence/${p}`);
const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];

/** Every reply from every server in this file; none may carry CORS headers (AC3). */
const allReplies: Reply[] = [];
const servers: InfluenceServer[] = [];
async function boot(opts: Parameters<typeof startInfluenceServer>[0] = {}): Promise<InfluenceServer> {
  const s = await startInfluenceServer({
    embeddings: false,
    ...opts,
    config: { player: { name: PLAYER_NAME }, ...opts.config },
  });
  servers.push(s);
  return s;
}
const tmpDirs: string[] = [];
function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}
afterAll(async () => {
  for (const s of servers.splice(0)) {
    allReplies.push(...s.replies);
    await s.close();
  }
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const entryOf = <E extends InfluenceEntry['endpoint']>(entries: InfluenceEntry[], id: string) =>
  entries.find((e) => e.id === id) as Extract<InfluenceEntry, { endpoint: E }> | undefined;

/** A resident awake at 10:00 and asleep at 02:00. */
function dayPerson(engine: Engine): VillagerId {
  const p = engine.profiles.find(
    (x) => !x.transient && isAwakeAt(x, at(0, '10:00')) && !isAwakeAt(x, at(0, '02:00')),
  );
  if (!p) throw new Error('no day person');
  return p.id;
}

/** Every prompt the mock answers, as `<task> <messages>`. */
function capturePrompts(w: TestWorld): string[] {
  const prompts: string[] = [];
  const chat = w.provider.chat.bind(w.provider);
  w.provider.chat = (req) => {
    prompts.push(`${req.task} ${req.messages.map((m) => m.content).join('\n')}`);
    return chat(req);
  };
  return prompts;
}

describe('AC1: disabled', () => {
  it('every method on every /api/influence path answers 404, the log included', async () => {
    const s = await boot({ influence: { enabled: false } });
    expect(s.engine.config.influence.enabled).toBe(false);
    for (const path of [...PATHS, '/api/influence', '/api/influence/storm'])
      for (const method of METHODS) {
        const r = await s.call(method, path, {
          headers: jsonHeaders(),
          ...(method === 'GET' || method === 'HEAD' ? {} : { body: '{}' }),
        });
        expect(r.status, `${method} ${path}`).toBe(404);
      }
  });
});

describe('AC2 and AC4: startup errors', () => {
  const load = (influence: Record<string, unknown>) => () =>
    loadConfig({ env: {}, cwd: tmp('tpp-inf-cfg-'), overrides: { influence } });

  it('enabled with an empty or 31-character token is a readable ConfigError', () => {
    for (const token of ['', 'x'.repeat(31)]) {
      expect(load({ enabled: true, token })).toThrow(ConfigError);
      expect(load({ enabled: true, token })).toThrow(/influence\.token/);
    }
    expect(load({ enabled: true, token: 'x'.repeat(32) })).not.toThrow();
  });

  it('perGameDay -1 or 1.5 fails at startup', () => {
    for (const perGameDay of [-1, 1.5]) expect(load({ perGameDay })).toThrow(ConfigError);
    expect(load({ perGameDay: 0 })).not.toThrow();
  });
});

describe('AC3 and AC4: access and status order over HTTP (default limit 6)', () => {
  let s: InfluenceServer;
  const bodies = {
    nudge: (agent: string) => ({ agent, thought: 'The lake looks lovely today.' }),
  };

  beforeAll(async () => {
    s = await boot({ villagers: 10, seed: 42, startAt: '10:00', config: { post: { maxNotices: 3 } } });
  });

  it('a wrong or missing token gets 401 before the body is read: a 10 MiB body is not a 413', async () => {
    const big = await s.call('POST', '/api/influence/weather', {
      headers: { ...jsonHeaders('wrong-token-0123456789abcdef0123456789') },
      body: { bytes: 10 * 1024 * 1024 },
    });
    expect(big.status).toBe(401);
    const none = await s.call('POST', '/api/influence/weather', {
      headers: { 'content-type': 'application/json' },
      body: '{"weather":"clear"}',
    });
    expect(none.status).toBe(401);
    expect((await s.call('GET', '/api/influence/log')).status).toBe(401);
  });

  it('a foreign Host gets 403', async () => {
    const r = await s.call('POST', '/api/influence/weather', {
      headers: { ...jsonHeaders(), host: 'evil.example:80' },
      body: '{"weather":"clear"}',
    });
    expect(r.status).toBe(403);
    expect(r.json()).not.toEqual({ error: 'The influence API only accepts local clients.' });
  });

  const lanIp = Object.values(networkInterfaces())
    .flat()
    .find((i) => i && i.family === 'IPv4' && !i.internal)?.address;
  it.skipIf(!lanIp)('a non-loopback client gets 403, even with the right token', async () => {
    const lan = await boot({ villagers: 4, host: '0.0.0.0' });
    const r = await fetch(`http://${lanIp}:${lan.port}/api/influence/log`, { headers: authHeaders() });
    expect(r.status).toBe(403);
    // The same status as the Host check, so the body tells which check refused it.
    expect(await r.json()).toEqual({ error: 'The influence API only accepts local clients.' });
    expect([...r.headers.keys()].filter((h) => h.startsWith('access-control-'))).toEqual([]);
  });

  it('405 (with Allow), 415, 413 and 400 for an unknown field', async () => {
    const get = await s.call('GET', '/api/influence/rumour', { headers: authHeaders() });
    expect(get.status).toBe(405);
    expect(get.headers.allow).toBe('POST');
    const options = await s.call('OPTIONS', '/api/influence/weather', { headers: authHeaders() });
    expect(options.status).toBe(405);
    expect(options.headers.allow).toBe('POST');
    const postLog = await s.call('POST', '/api/influence/log', { headers: jsonHeaders(), body: '{}' });
    expect(postLog.status).toBe(405);
    expect(postLog.headers.allow).toBe('GET, HEAD');
    expect(
      (await s.post('weather', { weather: 'clear' }, { ...authHeaders(), 'content-type': 'text/plain' }))
        .status,
    ).toBe(415);
    const tooBig = await s.post('nudge', { agent: 'mia', thought: 'x'.repeat(5000) });
    expect(tooBig.status).toBe(413);
    expect((await s.post('weather', { weather: 'clear', storm: true })).status).toBe(400);
    expect((await s.post('weather', { weather: 'rain', hours: 4 })).status).toBe(400);
  });

  it('422 for an unknown id, a past time, a place that cannot host, a closed place and a late end', async () => {
    const unknown = await s.post('nudge', bodies.nudge('nobody'));
    expect(unknown.status).toBe(422);
    expect(unknown.json()).toMatchObject({ error: 'invalid', field: 'agent' });
    const event = { title: 'Lantern walk', text: 'Bring a lantern.', location: 'square' };
    const past = await s.post('event', { ...event, time: '09:00' });
    expect(past.status).toBe(422);
    expect(past.json()).toMatchObject({ error: 'invalid', field: 'time' });
    const house = s.engine.map.locations.find((l) => l.kind === 'house')!.id;
    const home = await s.post('event', { ...event, location: house, time: '11:00' });
    expect(home.status).toBe(422);
    expect(home.json()).toMatchObject({ field: 'location', message: expect.stringContaining("can't host") });
    // The post office is open 08:00-18:00, so 17:30 for an hour runs past closing.
    const closed = await s.post('event', { ...event, location: 'post_office', time: '17:30', minutes: 60 });
    expect(closed.status).toBe(422);
    expect(closed.json()).toMatchObject({ field: 'location', message: expect.stringContaining('not open') });
    // The square is always open; the earliest bedtime is 21:00, so events must end by 20:00.
    const late = await s.post('event', { ...event, location: 'square', time: '19:30', minutes: 60 });
    expect(late.status).toBe(422);
    expect(late.json()).toMatchObject({ field: 'time', message: expect.stringContaining('must end by') });
  });

  it('409 already raining, not raining and board full; the 7th accepted call gets 429; refusals are free', async () => {
    expect((await s.post('weather', { weather: 'clear' })).json()).toEqual({ error: 'not_raining' });
    expect((await s.post('weather', { weather: 'rain', hours: 1 })).status).toBe(200);
    expect((await s.post('weather', { weather: 'rain', hours: 2 })).json()).toEqual({
      error: 'already_raining',
    });
    expect((await s.post('weather', { weather: 'clear' })).status).toBe(200);

    for (let i = 0; i < 3; i++) s.engine.playerWorld.post.postNotice('mia', `Lost cat ${i}`, s.engine.now());
    const full = await s.post('event', {
      title: 'Lantern walk',
      text: 'Bring a lantern.',
      location: 'square',
      time: '11:00',
    });
    expect(full.status).toBe(409);
    expect(full.json()).toEqual({ error: 'board_full' });

    const id = dayPerson(s.engine);
    for (let i = 0; i < 4; i++) expect((await s.post('nudge', bodies.nudge(id))).status).toBe(200);
    const seventh = await s.post('nudge', bodies.nudge(id));
    expect(seventh.status).toBe(429);
    expect(seventh.json()).toEqual({ error: 'limit', resetsAtTick: MINUTES_PER_DAY });
    const log = await s.log();
    expect(log.entries).toHaveLength(6);
    expect(log.budget).toEqual({ limit: 6, usedToday: 6, resetsAtTick: MINUTES_PER_DAY });
  });

  it('409 asleep with wakesAt for a sleeping target, counting nothing', async () => {
    const night = await boot({ villagers: 10, seed: 42, startAt: '02:00' });
    const id = dayPerson(night.engine);
    const r = await night.post('nudge', bodies.nudge(id));
    expect(r.status).toBe(409);
    expect(r.json()).toEqual({
      error: 'asleep',
      wakesAt: parseClock(night.engine.profiles.find((p) => p.id === id)!.wakeTime),
    });
    expect((await night.log()).budget?.usedToday).toBe(0);
  });

  it('503 busy while the village waits on the model, counting nothing', async () => {
    const busy = await boot({ villagers: 6, seed: 42, startAt: '06:00', neverAnswer: true });
    await busy.world.advance(2);
    const r = await busy.post('weather', { weather: 'rain', hours: 1 });
    expect(r.status).toBe(503);
    expect(r.json()).toEqual({ error: 'busy' });
    const log = await busy.log();
    expect(log.status).toBe(200);
    expect(log.entries).toEqual([]);
    expect(log.budget?.usedToday).toBe(0);
  });

  it('with perGameDay 0, 20 accepted calls in one game day all return 200 and are all logged', async () => {
    const open = await boot({ villagers: 6, seed: 42, startAt: '10:00', influence: { perGameDay: 0 } });
    const id = dayPerson(open.engine);
    for (let i = 0; i < 20; i++)
      expect((await open.post('nudge', { agent: id, thought: `Thought number ${i}` })).status).toBe(200);
    const log = await open.log('?limit=200');
    expect(log.entries).toHaveLength(20);
    expect(log.budget).toMatchObject({ limit: 0, usedToday: 20 });
  });
});

describe('AC5 and AC10: a rumour with unsafe characters is cleaned and spreads through gossip', () => {
  const A = 'mia';
  const B = 'tom';
  const RAW = 'The bakery will sell\ncherry pie\u2028tomorrow,\u202E said "Bo"\u0000.';
  const CLEAN = "The bakery will sell cherry pie tomorrow, said 'Bo'.";
  let s: InfluenceServer;
  let prompts: string[] = [];
  let id = '';
  let originId = '';
  let sentAt = 0;
  let spreadAt: number | null = null;
  let C = '';
  let secondHop = false;
  let D = '';
  let fromKeep = false;
  let carried: Memory[] = [];
  let entry: Extract<InfluenceEntry, { endpoint: 'rumour' }> | undefined;

  beforeAll(async () => {
    s = await boot({
      villagers: 12,
      seed: 25,
      startAt: '10:00',
      embeddings: true,
      influence: { perGameDay: 0 },
    });
    prompts = capturePrompts(s.world);
    sentAt = s.world.now();
    const r = await s.post('rumour', { to: A, text: RAW, source: 'passerby' });
    if (r.status !== 200) throw new Error(`rumour refused: ${r.status} ${r.body}`);
    ({ id } = r.json<{ id: string }>());
    originId = r.json<{ refs: { originId: string } }>().refs.originId;
    s.engine.mind(A)!.observe({ ...CONTROL, at: s.world.now() });
    expect(s.world.command({ type: 'player.pairTalk', aId: A, bId: B })).toEqual([]);
    const spread = () =>
      s.engine.townLog
        .list()
        .some((e) => e.type === 'gossip_spread' && e.data?.originId === originId && e.agents.includes(B));
    await s.world.until(() => spread(), 120, 1);
    if (spread()) spreadAt = s.world.now();
    // Second hop: B retells it to C, a resident A never talked to about it.
    const c = s.world
      .state()
      .villagers.find((v) => v.id !== A && v.id !== B && awake(v) && !s.world.profile(v.id).transient);
    if (!c) throw new Error('no third villager awake');
    C = c.id;
    expect(s.world.command({ type: 'player.pairTalk', aId: B, bId: C })).toEqual([]);
    const reachedC = () =>
      s.world.memories(C).some((m) => m.kind === 'heard' && m.text.includes('cherry pie'));
    await s.world.until(() => reachedC(), 120, 1);
    secondHop = reachedC();
    // The post office Keeper logs the rumour; when she shares it from her log, that copy is still
    // influence text.
    const keeper = s.engine.profiles.find((p) => p.id === 'laude');
    const d = s.world
      .state()
      .villagers.find(
        (v) => ![A, B, C, 'laude'].includes(v.id) && awake(v) && !s.world.profile(v.id).transient,
      );
    if (!keeper || !awake(s.world.villager('laude')) || !d)
      throw new Error('no keeper or fourth villager awake');
    D = d.id;
    expect(s.world.command({ type: 'player.pairTalk', aId: 'laude', bId: D })).toEqual([]);
    const reachedD = () => s.world.memories(D).some((m) => m.text.includes('cherry pie'));
    await s.world.until(() => reachedD(), 120, 1);
    fromKeep = reachedD();
    carried = s.world
      .state()
      .villagers.flatMap((v) =>
        s.world.memories(v.id).filter((m) => m.meta.originId === originId || m.text.includes('cherry pie')),
      );
    entry = entryOf<'rumour'>((await s.log()).entries, id);
    // Ratings are batched for up to 30 game minutes; let the control's batch go out.
    await s.world.advance(40);
  }, 300_000);

  it("A's memory has the influence id, importance 7 and the source label, with the cleaned text", () => {
    const m = s.world.memories(A).find((x) => x.meta.originId === originId && x.kind === 'heard');
    expect(m).toMatchObject({
      importance: 7,
      text: `A passerby told me: ${CLEAN}`,
      meta: { influenceId: id },
    });
    expect(entry?.payload).toEqual({ to: A, text: CLEAN, source: 'passerby' });
  });

  it('within 2 game hours of a forced talk, gossip_spread matches the origin and spreadTo has B', () => {
    expect(spreadAt).not.toBeNull();
    expect(spreadAt! - sentAt).toBeLessThanOrEqual(120);
    expect((entry!.outcomes as RumourOutcomes).spreadTo).toContainEqual(
      expect.objectContaining({ from: A, to: B }),
    );
  });

  // AC10 is about memories the influence creates (the rumour and what gossip carries on); a
  // villager may still legitimately remember meeting the avatar by name elsewhere.
  it("no villager memory of the rumour, the Keep included, contains the player's name", () => {
    expect(carried.filter((m) => m.villagerId === B && m.kind === 'heard').length).toBeGreaterThanOrEqual(1);
    expect(carried.filter((m) => m.text.includes(PLAYER_NAME)).map((m) => m.text)).toEqual([]);
    const keep = s.engine.playerWorld.post.keep.all();
    expect(keep.some((e) => e.text.startsWith('Rumor started by A passerby:'))).toBe(true);
    expect(keep.filter((e) => e.text.includes(PLAYER_NAME))).toEqual([]);
  });

  it('no stored memory or captured prompt contains a line break, U+2028, U+202E, NUL or the double quote', () => {
    const BAD = ['\n', '\r', '\u2028', '\u2029', '\u202e', '\u0000'];
    const badIn = (t: string) => BAD.filter((c) => t.includes(c));
    for (const m of carried) {
      expect(badIn(m.text)).toEqual([]);
      expect(m.text).not.toContain('"Bo"');
    }
    const about = prompts.filter((p) => p.includes('cherry pie'));
    expect(about.length).toBeGreaterThanOrEqual(1);
    for (const p of about) {
      expect(badIn(p).filter((c) => c !== '\n' && c !== '\r')).toEqual([]);
      expect(p).not.toContain('"Bo"');
      expect(p).not.toMatch(/sell\s*\n\s*cherry/);
    }
    expect(about.some((p) => p.includes(CLEAN))).toBe(true);
  });

  it('B retells the rumour to C in a second talk', () => {
    expect(secondHop).toBe(true);
    expect(carried.filter((m) => m.villagerId === C && m.kind === 'heard').length).toBeGreaterThanOrEqual(1);
  });

  it('the Keeper shares it from her log with a fourth villager', () => {
    expect(fromKeep).toBe(true);
  });

  it('the influence memory, its retellings and talks that carry it are never sent to importance.rate', () => {
    const rated = prompts
      .filter((p) => p.startsWith('importance.rate'))
      .flatMap((p) => p.split('\n').filter((l) => /^\d+\. /.test(l)))
      .map((l) => l.replace(/^\d+\. /, ''));
    // Positive control: a plain memory added at the same time is rated, so the filter is not over nothing.
    expect(rated.filter((l) => l.includes('mill wheel')).length).toBeGreaterThan(0);
    expect(carried.filter((m) => m.kind === 'heard').length).toBeGreaterThanOrEqual(3);
    // Spec §5/AC10: influence text never reaches the rater, including the summary of a talk
    // that carried it.
    expect(rated.filter((l) => l.includes('cherry pie'))).toEqual([]);
  });
});

describe('AC6: an anonymous note is read when the owner gets home awake, then replied', () => {
  const TEXT = 'Your sunflowers by the fountain look thirsty, could someone water them?';
  let s: InfluenceServer;
  let ownerId = '';
  let id = '';
  let noteId = '';
  let firstHomeAwake: number | null = null;
  const whileAway = new Set<string>();
  let forged: Reply | undefined;
  let entry: Extract<InfluenceEntry, { endpoint: 'note' }> | undefined;
  let names: string[] = [];

  beforeAll(async () => {
    s = await boot({
      villagers: 10,
      seed: 11,
      startAt: '09:00',
      embeddings: true,
      influence: { perGameDay: 0 },
    });
    const w = s.world;
    names = w.state().villagers.map((v) => w.profile(v.id).name);
    const awayResident = () =>
      w.state().villagers.find((v) => {
        if (!awake(v) || v.locationId === null) return false;
        const p = w.profile(v.id);
        const home = s.engine.map.locations.find((l) => l.id === p.homeId);
        return (
          !p.transient &&
          v.locationId !== p.homeId &&
          home?.kind === 'house' &&
          !!home.door &&
          (home.ownerIds ?? []).includes(v.id)
        );
      });
    if (!(await w.until(() => awayResident() !== undefined, 6 * 60)))
      throw new Error('nobody away from home');
    ownerId = awayResident()!.id;
    forged = await s.post('note', { to: ownerId, text: TEXT, signed: w.profile(ownerId).name });
    const r = await s.post('note', { to: ownerId, text: TEXT, signed: 'the crow' });
    if (r.status !== 200) throw new Error(`note refused: ${r.status} ${r.body}`);
    ({ id } = r.json<{ id: string }>());
    noteId = r.json<{ refs: { noteId: string } }>().refs.noteId;
    const status = async () =>
      (await s.get<{ id: string; status: string }[]>('/api/notes?limit=1000')).find((n) => n.id === noteId)
        ?.status ?? 'missing';
    const homeId = w.profile(ownerId).homeId;
    const end = at(1, '02:00');
    let st = await status();
    while (w.now() < end && st !== 'replied') {
      const before = w.now();
      if (firstHomeAwake === null) whileAway.add(st);
      await w.advance(1, { chunk: 1 });
      const v = w.villager(ownerId);
      if (firstHomeAwake === null && v.locationId === homeId && awake(v)) firstHomeAwake = before;
      st = await status();
    }
    entry = entryOf<'note'>((await s.log()).entries, id);
  }, 300_000);

  it('a signature equal to a villager name gets 422', () => {
    expect(forged?.status).toBe(422);
    expect(forged?.json()).toMatchObject({ error: 'invalid', field: 'signed' });
  });

  it('/api/notes shows it unread until the owner is home awake, then read and replied', () => {
    expect(firstHomeAwake).not.toBeNull();
    expect([...whileAway]).toEqual(['unread']);
    const seen = s.world
      .of('note.updated')
      .filter((m) => m.note.id === noteId)
      .map((m) => m.note.status)
      .filter((st, i, all) => st !== all[i - 1]);
    expect(seen).toEqual(['unread', 'read', 'replied']);
  });

  it('readAt and repliedAt (within 180 game minutes) are in the log outcomes', () => {
    const o = entry!.outcomes as NoteOutcomes;
    expect(o.readAt).toBeGreaterThanOrEqual(firstHomeAwake!);
    expect(o.repliedAt! - o.readAt!).toBeLessThanOrEqual(180);
    expect(['llm', 'fallback']).toContain(o.replySource);
  });

  it('the memory text names neither the player nor any villager as author', () => {
    const mems = s.world.memories(ownerId).filter((m) => m.meta.noteId === noteId);
    const found = mems.find((m) => m.text.startsWith('I found a note'));
    expect(found?.text).toBe(`I found a note on my door from someone signing as 'the crow': "${TEXT}"`);
    for (const m of mems) {
      expect(m.text).not.toContain(PLAYER_NAME);
      for (const n of names) expect(m.text.split(':')[0]).not.toContain(n);
    }
  });
});

describe('AC7: an influence event is announced, decided and attended', () => {
  const BODY = {
    title: 'Lantern walk',
    text: 'Bring a lantern, we walk around the square.',
    location: 'square',
  };
  let s: InfluenceServer;
  let eventId = '';
  let notices: unknown;
  let atStart: EventOutcomes | undefined;
  let onSquareAtStart: string[] = [];
  let second: Reply | undefined;
  const event = (): VillageEvent => s.engine.events().find((e) => e.id === eventId)!;
  const outcomes = async () => entryOf<'event'>((await s.log()).entries, 'inf_1')!.outcomes as EventOutcomes;

  beforeAll(async () => {
    s = await boot({ villagers: 12, seed: 7, startAt: '10:00', embeddings: true });
    const r = await s.post('event', { ...BODY, time: '11:00', minutes: 90 });
    if (r.status !== 200) throw new Error(`event refused: ${r.status} ${r.body}`);
    eventId = r.json<{ refs: { eventId: string } }>().refs.eventId;
    notices = await s.get('/api/notices');
    second = await s.post('event', { ...BODY, time: '13:00' });
    await s.world.until(() => event().status === 'happening', 90, 1);
    await s.world.advance(2);
    atStart = structuredClone(await outcomes());
    const square = s.engine.map.locations.find((l) => l.id === 'square')!;
    onSquareAtStart = s.world
      .state()
      .villagers.filter((v) => v.status !== 'sleeping' && isAt(square, v.pos))
      .map((v) => v.id);
    await s.world.until(() => event().status === 'done', 120, 1);
  }, 300_000);

  it('creates a player-hosted VillageEvent whose notice is in /api/notices; a second one gets 409', () => {
    expect(event()).toMatchObject({ hostId: PLAYER_ID, locationId: 'square', start: at(0, '11:00') });
    expect(JSON.stringify(notices)).toContain(eventId);
    expect(second?.status).toBe(409);
    expect(second?.json()).toEqual({ error: 'event_pending' });
  });

  it('invitees decide and at least one accepts; the outcomes match the event', async () => {
    expect(event().accepted.length).toBeGreaterThanOrEqual(1);
    const o = await outcomes();
    expect(o.accepted).toEqual(event().accepted);
    expect(o.declined).toEqual(event().declined);
  });

  it('attended lists who was there at the start', async () => {
    expect(atStart!.status).toBe('happening');
    expect(atStart!.attended.length).toBeGreaterThanOrEqual(1);
    expect([...atStart!.attended].sort()).toEqual([...onSquareAtStart].sort());
    expect((await outcomes()).status).toBe('done');
  });
});

/** The memory lines of every captured importance.rate prompt. */
function ratedLines(prompts: readonly string[]): string[] {
  return prompts
    .filter((p) => p.startsWith('importance.rate'))
    .flatMap((p) => p.split('\n').filter((l) => /^\d+\. /.test(l)))
    .map((l) => l.replace(/^\d+\. /, ''));
}

/**
 * Force talks along a chain: each next villager is an awake resident not yet in it, and a hop
 * counts once they hold a new memory quoting `key`. Returns the chain reached.
 */
async function relay(s: InfluenceServer, from: VillagerId, key: string, hops: number): Promise<VillagerId[]> {
  const chain = [from];
  const tried = new Set<VillagerId>();
  while (chain.length <= hops) {
    const prev = chain.at(-1)!;
    const next = s.world
      .state()
      .villagers.find(
        (v) => !chain.includes(v.id) && !tried.has(v.id) && awake(v) && !s.world.profile(v.id).transient,
      );
    if (!next) break;
    tried.add(next.id);
    const since = s.world.now();
    if (s.world.command({ type: 'player.pairTalk', aId: prev, bId: next.id }).length) continue;
    const carries = () => s.world.memories(next.id).some((m) => m.createdAt >= since && m.text.includes(key));
    if (await s.world.until(carries, 120, 1)) chain.push(next.id);
  }
  return chain;
}

/**
 * The post office Keeper logs influence rumours, notes read and notices; make her tell one of
 * those entries to a resident outside `exclude`. Returns whether that resident now quotes `key`.
 */
async function keeperHop(s: InfluenceServer, key: string, exclude: VillagerId[]): Promise<boolean> {
  expect(s.world.state().villagers.some((v) => v.id === 'laude' && awake(v))).toBe(true);
  expect(s.engine.playerWorld.post.keep.all().some((e) => e.text.includes(key))).toBe(true);
  for (const v of s.world.state().villagers) {
    if (v.id === 'laude' || exclude.includes(v.id) || !awake(v) || s.world.profile(v.id).transient) continue;
    const since = s.world.now();
    if (s.world.command({ type: 'player.pairTalk', aId: 'laude', bId: v.id }).length) continue;
    const carries = () => s.world.memories(v.id).some((m) => m.createdAt >= since && m.text.includes(key));
    if (await s.world.until(carries, 120, 1)) return true;
  }
  return false;
}

describe('AC10 for notes and events: talks that retell them are never sent to importance.rate', () => {
  it('an anonymous note, its reply and the rumour it starts, retold owner -> B -> C and from the Keep', async () => {
    const TEXT = 'The old well behind the mill has fresh water again, tell everyone.';
    // 12 residents, so the Keeper (Laude) lives in the village.
    const s = await boot({ villagers: 12, seed: 11, startAt: '09:00', embeddings: true });
    const prompts = capturePrompts(s.world);
    const w = s.world;
    const homeAwake = () =>
      w.state().villagers.find((v) => {
        const p = w.profile(v.id);
        const home = s.engine.map.locations.find((l) => l.id === p.homeId);
        return awake(v) && !p.transient && v.locationId === p.homeId && home?.kind === 'house' && !!home.door;
      });
    if (!(await w.until(() => homeAwake() !== undefined, 6 * 60))) throw new Error('nobody home awake');
    const owner = homeAwake()!.id;
    const r = await s.post('note', { to: owner, text: TEXT, signed: 'the crow' });
    expect(r.status, r.body).toBe(200);
    const read = () => w.memories(owner).some((m) => m.text.includes('old well behind the mill'));
    expect(await w.until(read, 180, 1)).toBe(true);
    s.engine.mind(owner)!.observe({ ...CONTROL, at: w.now() });
    const chain = await relay(s, owner, 'old well behind the mill', 2);
    expect(chain).toHaveLength(3);
    // The read note is also a rumour in the Keeper's log; she passes it on from there.
    expect(await keeperHop(s, 'old well behind the mill', chain)).toBe(true);
    await w.advance(40);
    const rated = ratedLines(prompts);
    expect(rated.filter((l) => l.includes('mill wheel')).length).toBeGreaterThan(0);
    expect(rated.filter((l) => l.includes('old well behind the mill'))).toEqual([]);
  }, 300_000);

  it('an influence event, its notice and the decisions, retold from an invitee -> B -> C and from the Keep', async () => {
    const BODY = { title: 'Kite day', text: 'Bring a kite to the meadow by the square.', location: 'square' };
    const s = await boot({ villagers: 12, seed: 7, startAt: '10:00', embeddings: true });
    const prompts = capturePrompts(s.world);
    const w = s.world;
    const r = await s.post('event', { ...BODY, time: '15:00', minutes: 60 });
    expect(r.status, r.body).toBe(200);
    const knower = () =>
      w.state().villagers.find((v) => awake(v) && w.memories(v.id).some((m) => m.text.includes('Kite day')));
    expect(await w.until(() => knower() !== undefined, 120, 1)).toBe(true);
    const first = knower()!.id;
    s.engine.mind(first)!.observe({ ...CONTROL, at: w.now() });
    const chain = await relay(s, first, 'Kite day', 2);
    expect(chain).toHaveLength(3);
    // The Keeper logs the event notice and passes it on from her log.
    expect(await keeperHop(s, 'Kite day', chain)).toBe(true);
    await w.advance(40);
    const rated = ratedLines(prompts);
    expect(rated.filter((l) => l.includes('mill wheel')).length).toBeGreaterThan(0);
    expect(rated.filter((l) => l.includes('Kite day') || l.includes('Bring a kite'))).toEqual([]);
  }, 300_000);
});
describe('AC8: a nudge is a quiet, tagged observation that a later plan can draw on', () => {
  let s: InfluenceServer;
  let prompts: string[] = [];
  let target = '';
  let id = '';
  let planned = false;
  let entry: Extract<InfluenceEntry, { endpoint: 'nudge' }> | undefined;

  beforeAll(async () => {
    s = await boot({ villagers: 4, seed: 42, startAt: '10:00', embeddings: true });
    prompts = capturePrompts(s.world);
    target = dayPerson(s.engine);
    const r = await s.post('nudge', {
      agent: target,
      thought: 'I keep thinking about the pink house next door.',
    });
    if (r.status !== 200) throw new Error(`nudge refused: ${r.status} ${r.body}`);
    ({ id } = r.json<{ id: string }>());
    s.engine.mind(target)!.observe({ ...CONTROL, at: s.world.now() });
    const done = async () => entryOf<'nudge'>((await s.log()).entries, id)?.outcomes.planAfter !== undefined;
    for (let i = 0; i < 30 && !(planned = await done()); i++) await s.world.advance(60);
    entry = entryOf<'nudge'>((await s.log()).entries, id);
  }, 300_000);

  it('stores kind observation, importance 3 and the influence id', () => {
    const m = s.world.memories(target).find((x) => x.meta.influenceId === id);
    expect(m).toMatchObject({ kind: 'observation', importance: 3 });
  });

  it('outcomes.planAfter is set after the next plan', () => {
    expect(planned).toBe(true);
    const o = entry!.outcomes as NudgeOutcomes;
    expect(o.planAfter!.tick).toBeGreaterThanOrEqual(entry!.tick);
    expect(['llm', 'fallback']).toContain(o.planAfter!.source);
  });

  it('no captured prompt contains the influence id or the word "nudge"', () => {
    expect(prompts.length).toBeGreaterThan(0);
    for (const p of prompts) {
      expect(p).not.toMatch(/inf_\d/);
      expect(p.toLowerCase()).not.toContain('nudge');
    }
    expect(
      prompts.filter((p) => p.startsWith('importance.rate') && p.includes('mill wheel')).length,
    ).toBeGreaterThan(0);
    expect(prompts.filter((p) => p.startsWith('importance.rate') && p.includes('pink house'))).toEqual([]);
  });
});

describe('AC9: rain for 2 game hours swaps outdoor blocks indoors and back', () => {
  let s: InfluenceServer;
  type Blocks = Record<string, string[]>;
  const blocks = (): Blocks =>
    Object.fromEntries(
      s.world.state().villagers.map((v) => [v.id, (v.plan?.blocks ?? []).map((b) => b.locationId ?? '-')]),
    );

  beforeAll(async () => {
    s = await boot({ villagers: 10, seed: 42, startAt: '09:00' });
    await s.world.advance(30);
  }, 120_000);

  it('rain sets until = now + 120; clear moves the blocks back; the outcomes count the swaps', async () => {
    const before = blocks();
    const now = s.world.now();
    const rain = await s.post('weather', { weather: 'rain', hours: 2 });
    expect(rain.status).toBe(200);
    expect(s.engine.playerWorld.weather).toMatchObject({ state: 'rain', until: now + 120 });
    const during = blocks();
    const moved = Object.keys(before).reduce(
      (n, v) => n + before[v]!.filter((loc, i) => during[v]![i] !== loc).length,
      0,
    );
    expect(moved).toBeGreaterThan(0);
    expect((await s.post('weather', { weather: 'clear' })).status).toBe(200);
    expect(blocks()).toEqual(before);
    const [entry] = (await s.log()).entries;
    expect(entry!.outcomes as WeatherOutcomes).toEqual({ startedAt: now, endedAt: now, swaps: moved });
  });

  it('rain that runs out by itself ends at its time, records endedAt and moves the blocks back', async () => {
    const before = blocks();
    // Visitors may arrive meanwhile; compare the villagers that were already here.
    const same = () => Object.fromEntries(Object.entries(blocks()).filter(([v]) => v in before));
    const now = s.world.now();
    expect((await s.post('weather', { weather: 'rain', hours: 1 })).status).toBe(200);
    expect(same()).not.toEqual(before);
    await s.world.advance(61);
    expect(s.engine.playerWorld.weather.state).toBe('clear');
    expect(same()).toEqual(before);
    const entries = (await s.log()).entries;
    expect(entries.at(-1)!.outcomes).toMatchObject({ startedAt: now, endedAt: now + 60 });
  });
});

describe('AC11: save and restore keep the log, the outcomes and the day counter', () => {
  it('after restore the same entries come back and the 7th call of the day still gets 429', async () => {
    const a = await boot({ villagers: 6, seed: 42, startAt: '10:00' });
    const id = dayPerson(a.engine);
    expect((await a.post('weather', { weather: 'rain', hours: 1 })).status).toBe(200);
    for (let i = 0; i < 5; i++)
      expect((await a.post('nudge', { agent: id, thought: `Saved thought ${i}` })).status).toBe(200);
    await a.world.advance(70);
    const saved = await a.log();
    expect(saved.entries).toHaveLength(6);
    expect(saved.entries[0]!.outcomes).toMatchObject({ endedAt: expect.any(Number) });
    const save = JSON.parse(JSON.stringify(a.engine.toSaveData()));

    const b = await boot({ villagers: 6, seed: 42, restore: save });
    const restored = await b.log();
    expect(restored.entries).toEqual(saved.entries);
    expect(restored.budget).toEqual(saved.budget);
    const r = await b.post('nudge', { agent: id, thought: 'One too many' });
    expect(r.status).toBe(429);
    expect((await b.post('weather', { weather: 'rain', hours: 1 })).status).toBe(429);
  });
});

describe('the documented local setup (test/fixtures/influence/influence-demo.json)', () => {
  const FIXTURE = repoPath('test/fixtures/influence/influence-demo.json');
  const TSX = repoPath('node_modules/.bin/tsx');
  const MAIN = repoPath('src/server/main.ts');

  /**
   * Run main.ts from the repo root (it reads data/) with the fixture, saving to a temp dir instead
   * of ./saves, on a port the OS picks (TPP_PORT=0, read back from the startup line); resolves once
   * it listens (or exits).
   */
  async function run(env: Record<string, string>) {
    const dir = tmp('tpp-inf-main-');
    const config = join(dir, 'config.json');
    const fixture = JSON.parse(readFileSync(FIXTURE, 'utf8')) as { persistence: { dir: string } };
    fixture.persistence.dir = join(dir, 'saves');
    writeFileSync(config, JSON.stringify(fixture));
    const child = spawn(TSX, [MAIN, '--config', config, '--new'], {
      cwd: repoPath('.'),
      env: { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? dir, TPP_PORT: '0', ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (c: Buffer) => (out += c));
    child.stderr.on('data', (c: Buffer) => (out += c));
    const exited = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
    const deadline = Date.now() + 30_000;
    let code: number | null | undefined;
    void exited.then((c) => (code = c));
    const listening = () => /influence API at http:\/\/127\.0\.0\.1:(\d+)\//.exec(out);
    while (code === undefined && !listening() && Date.now() < deadline) await sleep(50);
    return {
      port: Number(listening()?.[1] ?? 0),
      dir,
      output: () => out,
      exitCode: () => code,
      async stop() {
        if (code !== undefined) return;
        child.kill('SIGTERM');
        const killer = setTimeout(() => child.kill('SIGKILL'), 5_000);
        await exited;
        clearTimeout(killer);
      },
    };
  }

  it('the fixture has no token and enables influence with the mock provider', () => {
    const cfg = loadConfig({ path: FIXTURE, env: { INFLUENCE_TOKEN: INFLUENCE_TEST_TOKEN } });
    expect(cfg.influence).toMatchObject({ enabled: true, token: INFLUENCE_TEST_TOKEN, perGameDay: 6 });
    expect(cfg.llm.provider).toBe('mock');
    expect(() => loadConfig({ path: FIXTURE, env: {} })).toThrow(ConfigError);
  });

  it('starts with INFLUENCE_TOKEN, answers the documented calls, and never logs the token', async () => {
    const p = await run({ INFLUENCE_TOKEN: INFLUENCE_TEST_TOKEN, TPP_DEBUG: '1', TPP_LOG_LEVEL: 'debug' });
    try {
      expect(p.port).toBeGreaterThan(0);
      expect(p.output()).toContain(`influence API at http://127.0.0.1:${p.port}/api/influence/`);
      const rain = await rawCall(p.port, 'POST', '/api/influence/weather', {
        headers: jsonHeaders(),
        body: '{"weather":"rain","hours":2}',
      });
      expect(rain.status).toBe(200);
      expect(rain.json()).toMatchObject({ id: 'inf_1', refs: { worldEventId: expect.any(String) } });
      const log = await rawCall(p.port, 'GET', '/api/influence/log', { headers: authHeaders() });
      expect(log.status).toBe(200);
      expect(JSON.parse(String(log.headers['x-influence-budget']))).toMatchObject({ limit: 6, usedToday: 1 });
      const noToken = await rawCall(p.port, 'POST', '/api/influence/weather', {
        headers: { 'content-type': 'application/json' },
        body: '{"weather":"clear"}',
      });
      expect(noToken.status).toBe(401);
      allReplies.push(rain, log, noToken);
    } finally {
      await p.stop();
    }
    expect(p.output()).toContain('effective config');
    expect(p.output()).not.toContain(INFLUENCE_TEST_TOKEN);
    expect(readdirSync(p.dir)).toContain('config.json');
  }, 60_000);

  it('a 31-character token stops startup with a readable error that does not echo the token', async () => {
    const short = 'y'.repeat(31);
    const p = await run({ INFLUENCE_TOKEN: short });
    await p.stop();
    expect(p.exitCode()).toBe(1);
    expect(p.output()).toMatch(/influence\.token/);
    expect(p.output()).not.toContain(short);
  }, 60_000);
});

describe('AC3: no CORS headers on any response', () => {
  it('a browser preflight from a foreign origin gets no CORS headers', async () => {
    const s = await boot({ villagers: 4, seed: 42, startAt: '10:00' });
    const r = await s.call('OPTIONS', '/api/influence/rumour', {
      headers: {
        origin: 'http://evil.example',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'authorization, content-type',
      },
    });
    expect(r.status, r.body).toBeGreaterThanOrEqual(400);
    expect(Object.keys(r.headers).filter((h) => h.startsWith('access-control-'))).toEqual([]);
  });

  it('none of the responses in this file carry an access-control header', () => {
    const replies = [...allReplies, ...servers.flatMap((s) => s.replies)];
    expect(replies.length).toBeGreaterThan(50);
    const cors = replies.filter((r) => Object.keys(r.headers).some((h) => h.startsWith('access-control-')));
    expect(cors.map((r) => `${r.status} ${JSON.stringify(r.headers)}`)).toEqual([]);
  });
});
