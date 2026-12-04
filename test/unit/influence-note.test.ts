/** TASK-30 I6: the anonymous note influence (spec §4.2, §9, AC6). */
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { MindWorld } from '../../src/server/cognition/types.ts';
import { startServer } from '../../src/server/net/server.ts';
import { ObserverViews } from '../../src/server/net/observer-views.ts';
import type { Engine } from '../../src/server/sim/engine.ts';
import { isAwakeAt } from '../../src/server/sim/plan.ts';
import type { InfluenceEntry, InfluenceResult, NoteBody } from '../../src/shared/influence.ts';
import { at } from '../../src/shared/time.ts';
import { PLAYER_ID, type DoorNote, type Memory, type VillagerId } from '../../src/shared/types.ts';
import { createSimTestWorld } from '../helpers/sim.ts';
import { awake, createTestWorld, type TestWorld } from '../helpers/world.ts';

const TOKEN = 'influence-note-token-0123456789abcdefgh';
const PLAYER_NAME = 'Kestrel';
const ON = { influence: { enabled: true, token: TOKEN, perGameDay: 0 }, player: { name: PLAYER_NAME } };
const TEXT = 'Your sunflowers by the fountain look thirsty, could someone water them?';

const note = (engine: Engine, body: NoteBody): InfluenceResult =>
  engine.applyInfluence({ endpoint: 'note', body });

function accepted(r: InfluenceResult) {
  if (!r.ok) throw new Error(`refused: ${JSON.stringify(r)}`);
  return r;
}

const entry = (engine: Engine, id: string) =>
  engine.influenceLog({ limit: 200 }).entries.find((e) => e.id === id) as Extract<
    InfluenceEntry,
    { endpoint: 'note' }
  >;

const noteById = (engine: Engine, id: string): DoorNote => engine.notes().find((n) => n.id === id)!;

/** A resident with a house door who is awake at 10:00 and asleep at 02:00. */
function resident(engine: Engine): { id: VillagerId; name: string; homeId: string } {
  const p = engine.profiles.find((x) => {
    if (x.transient || !isAwakeAt(x, at(0, '10:00')) || isAwakeAt(x, at(0, '02:00'))) return false;
    const home = engine.map.locations.find((l) => l.id === x.homeId);
    return home?.kind === 'house' && !!home.door && (home.ownerIds ?? []).includes(x.id);
  });
  if (!p) throw new Error('no resident with a house door');
  return { id: p.id, name: p.name, homeId: p.homeId };
}

const mindWorld = (engine: Engine, id: VillagerId) =>
  (engine as unknown as { mindWorld(id: VillagerId): MindWorld }).mindWorld(id);

describe('note: accepted', () => {
  it('pins an anonymous note on the door: authorId stays the player, signature and anonymous stored', () => {
    const { engine } = createSimTestWorld({ config: ON, startAt: '10:00' });
    const to = resident(engine);
    const r = accepted(note(engine, { to: to.id, text: TEXT, signed: 'the crow' }));
    expect(r.refs.noteId).toMatch(/^n\d+$/);
    expect(noteById(engine, r.refs.noteId!)).toMatchObject({
      houseId: to.homeId,
      ownerId: to.id,
      authorId: PLAYER_ID,
      text: TEXT,
      status: 'unread',
      signature: 'the crow',
      anonymous: true,
      postedAt: engine.now(),
    });
    expect(entry(engine, r.id)).toMatchObject({ endpoint: 'note', targets: [to.id], outcomes: {} });
    const town = engine.townLog.list().filter((t) => t.type === 'influence');
    expect(town.map((t) => t.text)).toEqual([
      `An anonymous note (signed 'the crow') was left for ${to.name} [influence]`,
    ]);
    const left = engine.townLog.list().filter((t) => t.type === 'note_left');
    expect(left).toHaveLength(1);
    expect(left[0]!.text).toMatch(
      new RegExp(`^An anonymous note \\(signed 'the crow'\\) was left for ${to.name}`),
    );
  });

  it('without a signature the note is "an anonymous note"', () => {
    const { engine } = createSimTestWorld({ config: ON, startAt: '10:00' });
    const to = resident(engine);
    const r = accepted(note(engine, { to: to.id, text: TEXT }));
    const n = noteById(engine, r.refs.noteId!);
    expect(n.anonymous).toBe(true);
    expect(n.signature).toBeUndefined();
    expect(engine.townLog.list().find((t) => t.type === 'influence')!.text).toBe(
      `An anonymous note was left for ${to.name} [influence]`,
    );
  });

  it('a sleeping owner is allowed: the note waits on the door', () => {
    const { engine } = createSimTestWorld({ config: ON, startAt: '02:00' });
    const to = resident(engine);
    const r = accepted(note(engine, { to: to.id, text: TEXT, signed: 'a friend' }));
    expect(noteById(engine, r.refs.noteId!).status).toBe('unread');
  });

  it('cleans the text and the signature when applied directly', () => {
    const { engine } = createSimTestWorld({ config: ON, startAt: '10:00' });
    const to = resident(engine);
    const r = accepted(
      note(engine, { to: to.id, text: '  Hello\nthere "friend"  ', signed: ' the\u2028crow ' }),
    );
    expect(noteById(engine, r.refs.noteId!)).toMatchObject({
      text: "Hello there 'friend'",
      signature: 'the crow',
    });
  });

  it('shows anonymous and signature in /api/notes, read and replied outcomes as they happen', () => {
    const { engine } = createSimTestWorld({ config: ON, startAt: '10:00' });
    const to = resident(engine);
    const r = accepted(note(engine, { to: to.id, text: TEXT, signed: 'the crow' }));
    const views = new ObserverViews(engine, { provider: 'mock', model: 'mock' });
    const row = () =>
      (views.notes(new URLSearchParams()).items as Record<string, unknown>[]).find(
        (n) => n.id === r.refs.noteId,
      );
    expect(row()).toMatchObject({ status: 'unread', anonymous: true, signature: 'the crow' });

    const n = noteById(engine, r.refs.noteId!);
    const readAt = engine.now();
    mindWorld(engine, to.id).upsertNote({ ...n, status: 'read', readAt });
    expect(row()!.status).toBe('read');
    expect(entry(engine, r.id).outcomes).toEqual({ readAt });
    mindWorld(engine, to.id).upsertNote({
      ...noteById(engine, n.id),
      status: 'replied',
      reply: 'Thank you, I will water the sunflowers.',
      repliedAt: readAt + 5,
      replySource: 'fallback',
    });
    expect(row()!.status).toBe('replied');
    expect(entry(engine, r.id).outcomes).toEqual({ readAt, repliedAt: readAt + 5, replySource: 'fallback' });
  });

  it('keeps tracking the outcomes after a save and restore', () => {
    const a = createSimTestWorld({ config: ON, startAt: '10:00' });
    const to = resident(a.engine);
    const r = accepted(note(a.engine, { to: to.id, text: TEXT }));
    const b = createSimTestWorld({ config: ON, startAt: '10:00', restore: a.engine.toSaveData() });
    const n = noteById(b.engine, r.refs.noteId!);
    mindWorld(b.engine, to.id).upsertNote({ ...n, status: 'read', readAt: b.engine.now() });
    expect(entry(b.engine, r.id).outcomes.readAt).toBe(b.engine.now());
  });

  it("the Keep and Laude's memories never name the player, from posting to reply and the rumour", () => {
    const { engine } = createSimTestWorld({ config: ON, startAt: '10:00' });
    const to = resident(engine);
    const r = accepted(note(engine, { to: to.id, text: TEXT, signed: 'the crow' }));
    const n = noteById(engine, r.refs.noteId!);
    mindWorld(engine, to.id).upsertNote({ ...n, status: 'read', readAt: engine.now() });
    mindWorld(engine, to.id).upsertNote({
      ...noteById(engine, n.id),
      status: 'replied',
      reply: 'Thank you, I will water the sunflowers.',
      repliedAt: engine.now(),
      replySource: 'llm',
    });
    const keep = engine.playerWorld.post.keep.all();
    const mine = keep.filter((e) => e.refId === n.id || e.text.includes('sunflowers'));
    expect(mine.length).toBeGreaterThanOrEqual(3);
    expect(mine.filter((e) => e.text.includes(PLAYER_NAME))).toEqual([]);
    expect(mine.filter((e) => e.recipientId === PLAYER_ID)).toEqual([]);
    const posted = mine.find((e) => e.kind === 'note' && e.refId === n.id)!;
    expect(posted.authorLabel).toBe("someone signing as 'the crow'");
    expect(posted.text).toContain("someone signing as 'the crow'");
    const rumour = mine.find((e) => e.kind === 'rumor');
    expect(rumour?.text).toBe(`Rumor started by someone signing as 'the crow': ${TEXT}`);
    const laude = engine.memories('laude').filter((m) => m.meta.keepId);
    expect(laude.length).toBeGreaterThan(0);
    expect(laude.filter((m) => m.text.includes(PLAYER_NAME))).toEqual([]);
    // The rumour panel shows the truth.
    expect(engine.playerWorld.rumors.all().find((x) => x.text === TEXT)?.startedBy).toBe(PLAYER_ID);
  });
});

describe('note: refused', () => {
  const refused = (r: InfluenceResult, field: string) =>
    expect(r).toMatchObject({ ok: false, status: 422, error: 'invalid', field });

  it('422 for an unknown villager or a visitor, counting nothing', () => {
    const { engine } = createSimTestWorld({ config: ON, startAt: '10:00' });
    refused(note(engine, { to: 'nobody', text: TEXT }), 'to');
    const to = resident(engine);
    const rt = (engine as unknown as { runtimes: Map<VillagerId, { profile: { transient?: boolean } }> })
      .runtimes;
    rt.get(to.id)!.profile.transient = true;
    refused(note(engine, { to: to.id, text: TEXT }), 'to');
    expect(engine.notes()).toEqual([]);
    expect(engine.influenceLog({}).entries).toEqual([]);
    expect(engine.influence.budget().usedToday).toBe(0);
  });

  it('422 for a signature that forges an author: a villager id or name, the player, or the Keep', () => {
    const { engine } = createSimTestWorld({ config: ON, startAt: '10:00' });
    const to = resident(engine);
    const other = engine.profiles.find((p) => p.id !== to.id)!;
    for (const signed of [
      other.name,
      other.name.toUpperCase(),
      ` ${other.name.toLowerCase()} `,
      other.id,
      to.name,
      PLAYER_NAME,
      PLAYER_NAME.toLowerCase(),
      "Laude's Keep",
      'laude\u2019s keep',
      'LAUDE’S   KEEP',
    ])
      refused(note(engine, { to: to.id, text: TEXT, signed }), 'signed');
    expect(engine.notes()).toEqual([]);
    expect(engine.influence.budget().usedToday).toBe(0);
    // A name inside a longer signature is not a forged author.
    accepted(note(engine, { to: to.id, text: TEXT, signed: `a friend of ${other.name}` }));
  });

  it('422 for empty or too long text or signature when applied directly', () => {
    const { engine } = createSimTestWorld({ config: ON, startAt: '10:00' });
    const to = resident(engine);
    refused(note(engine, { to: to.id, text: '   ' }), 'text');
    refused(note(engine, { to: to.id, text: 'x'.repeat(501) }), 'text');
    refused(note(engine, { to: to.id, text: TEXT, signed: 'x'.repeat(25) }), 'signed');
    refused(note(engine, { to: to.id, text: TEXT, signed: ' ' }), 'signed');
  });
});

describe('POST /api/influence/note', () => {
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const c of closers.splice(0)) await c();
  });

  it('200 with the note id; a `from` field 400; a forged signature 422', async () => {
    const { engine } = createSimTestWorld({ config: ON, startAt: '10:00' });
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
    const post = async (body: unknown) => {
      const r = await fetch(`http://127.0.0.1:${server.port}/api/influence/note`, {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: r.status, json: (await r.json()) as Record<string, unknown> };
    };
    const to = resident(engine);
    const ok = await post({ to: to.id, text: TEXT, signed: '  the crow ' });
    expect(ok).toMatchObject({
      status: 200,
      json: { id: 'inf_1', refs: { noteId: expect.stringMatching(/^n\d+$/) } },
    });
    expect(noteById(engine, ok.json.refs ? (ok.json.refs as { noteId: string }).noteId : '').signature).toBe(
      'the crow',
    );
    expect((await post({ to: to.id, text: TEXT, from: to.id })).status).toBe(400);
    expect(await post({ to: to.id, text: TEXT, signed: PLAYER_NAME })).toMatchObject({
      status: 422,
      json: { error: 'invalid', field: 'signed' },
    });
  });
});

describe('AC6: an anonymous note is read when the owner gets home awake and answered within 180 minutes', () => {
  let w: TestWorld;
  let engine: Engine;
  let ownerId = '';
  let influenceId = '';
  let noteId = '';
  let firstHomeAwake: number | null = null;
  const statusWhileAway = new Set<string>();
  const statuses: string[] = [];
  const replyPrompts: string[] = [];
  let names: string[] = [];

  beforeAll(async () => {
    w = await createTestWorld({ villagers: 10, startAt: '09:00', seed: 11, config: ON });
    engine = w.engine as unknown as Engine;
    const chat = w.provider.chat.bind(w.provider);
    w.provider.chat = (req) => {
      if (req.task === 'note.reply') replyPrompts.push(req.messages.map((m) => m.content).join('\n'));
      return chat(req);
    };
    names = w.state().villagers.map((v) => w.profile(v.id).name);
    const awayResident = (tw: TestWorld) =>
      tw.state().villagers.find((v) => {
        if (!awake(v) || v.locationId === null) return false;
        const p = tw.profile(v.id);
        const home = engine.map.locations.find((l) => l.id === p.homeId);
        return (
          !p.transient &&
          v.locationId !== p.homeId &&
          home?.kind === 'house' &&
          !!home.door &&
          (home.ownerIds ?? []).includes(v.id)
        );
      });
    if (!(await w.until((tw) => awayResident(tw) !== undefined, 6 * 60)))
      throw new Error('nobody away from home');
    ownerId = awayResident(w)!.id;
    const homeId = w.profile(ownerId).homeId;
    const r = accepted(note(engine, { to: ownerId, text: TEXT, signed: 'the crow' }));
    influenceId = r.id;
    noteId = r.refs.noteId!;
    const views = new ObserverViews(engine, { provider: 'mock', model: 'mock' });
    const status = () =>
      (views.notes(new URLSearchParams()).items as { id: string; status: string }[]).find(
        (n) => n.id === noteId,
      )?.status ?? 'missing';
    let before = w.now();
    const sample = () => {
      const v = w.villager(ownerId);
      if (firstHomeAwake === null && v.locationId === homeId && awake(v)) firstHomeAwake = before;
      if (firstHomeAwake === null) statusWhileAway.add(status());
      if (statuses.at(-1) !== status()) statuses.push(status());
    };
    sample();
    const end = at(1, '02:00');
    while (w.now() < end && status() !== 'replied') {
      before = w.now();
      await w.advance(1, { chunk: 1 });
      sample();
    }
  }, 300_000);

  afterAll(() => w?.dispose());

  it('is unread in /api/notes until the owner is home awake, then read, then replied', () => {
    expect(firstHomeAwake).not.toBeNull();
    expect([...statusWhileAway]).toEqual(['unread']);
    // The mock can answer within the arrival step, so /api/notes may jump from unread to replied;
    // the broadcasts show every status the note went through.
    expect(statuses.at(0)).toBe('unread');
    expect(statuses.at(-1)).toBe('replied');
    const seen = w
      .of('note.updated')
      .filter((m) => m.note.id === noteId)
      .map((m) => m.note.status)
      .filter((s, i, all) => s !== all[i - 1]);
    expect(seen).toEqual(['unread', 'read', 'replied']);
  });

  it('sets readAt, repliedAt (within 180 game minutes) and replySource', () => {
    const o = entry(engine, influenceId).outcomes;
    expect(o.readAt).toBeGreaterThanOrEqual(firstHomeAwake!);
    expect(o.repliedAt! - o.readAt!).toBeLessThanOrEqual(180);
    expect(['llm', 'fallback']).toContain(o.replySource);
    expect(noteById(engine, noteId)).toMatchObject({ readAt: o.readAt, repliedAt: o.repliedAt });
  });

  it('the memory and the reply prompt name neither the player nor any villager as author', () => {
    const mems = w.memories(ownerId).filter((m: Memory) => m.meta.noteId === noteId);
    const found = mems.find((m) => m.text.startsWith('I found a note'))!;
    expect(found.text).toBe(`I found a note on my door from someone signing as 'the crow': "${TEXT}"`);
    expect(found.meta.heardFrom).toBeUndefined();
    for (const m of mems) {
      expect(m.text).not.toContain(PLAYER_NAME);
      expect(m.text).not.toContain('the newcomer');
      for (const n of names) expect(m.text.split(':')[0]).not.toContain(n);
    }
    expect(replyPrompts.length).toBeGreaterThanOrEqual(1);
    for (const p of replyPrompts) {
      expect(p).toContain("from someone signing as 'the crow'");
      expect(p).not.toContain(PLAYER_NAME);
      expect(p).not.toContain('the newcomer');
    }
  });

  it("no villager memory about the note, Laude's Keep log included, names the player", () => {
    const ids = w.state().villagers.map((v) => v.id);
    const about = ids.flatMap((id) =>
      w
        .memories(id)
        .filter(
          (m) => m.meta.noteId === noteId || m.meta.originId === noteId || m.text.includes('sunflowers'),
        ),
    );
    expect(about.length).toBeGreaterThan(0);
    expect(
      about.filter((m) => m.text.includes(PLAYER_NAME)).map((m) => `${m.villagerId}: ${m.text}`),
    ).toEqual([]);
    expect(engine.playerWorld.post.keep.all().filter((e) => e.text.includes(PLAYER_NAME))).toEqual([]);
  });
});
