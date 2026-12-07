/** Internal provenance of influence notes and events (influence spec §5): resolvable, never exposed. */
import { describe, expect, it } from 'vitest';
import type { MindWorld } from '../../../src/server/cognition/types.ts';
import { ObserverViews } from '../../../src/server/net/observer-views.ts';
import type { Engine } from '../../../src/server/sim/engine.ts';
import { isAwakeAt } from '../../../src/server/sim/plan.ts';
import type { InfluenceResult } from '../../../src/shared/influence.ts';
import { at } from '../../../src/shared/time.ts';
import type { DoorNote, Memory, VillagerId } from '../../../src/shared/types.ts';
import { createSimTestWorld } from '../../helpers/sim.ts';

const TOKEN = 'influence-provenance-token-0123456789abc';
const ON = { influence: { enabled: true, token: TOKEN, perGameDay: 0 }, player: { name: 'Kestrel' } };
const TEXT = 'Your sunflowers by the fountain look thirsty, could someone water them?';
const EVENT = {
  title: 'Lantern walk',
  text: 'Bring a lantern.',
  location: 'square',
  time: '11:00',
  minutes: 90,
};

function accepted(r: InfluenceResult) {
  if (!r.ok) throw new Error(`refused: ${JSON.stringify(r)}`);
  return r;
}

function resident(engine: Engine): VillagerId {
  const p = engine.profiles.find((x) => {
    if (x.transient || x.id === 'laude' || !isAwakeAt(x, at(0, '10:00'))) return false;
    const home = engine.map.locations.find((l) => l.id === x.homeId);
    return home?.kind === 'house' && !!home.door && (home.ownerIds ?? []).includes(x.id);
  });
  if (!p) throw new Error('no resident with a house door');
  return p.id;
}

const mindWorld = (engine: Engine, id: VillagerId) =>
  (engine as unknown as { mindWorld(id: VillagerId): MindWorld }).mindWorld(id);
const noteById = (engine: Engine, id: string): DoorNote => engine.notes().find((n) => n.id === id)!;
const keepMemories = (engine: Engine, pick: (m: Memory) => boolean) =>
  engine.memories('laude').filter((m) => m.meta.keepId && pick(m));

function expectTagged(ms: readonly Memory[], id: string, count: number) {
  expect(ms).toHaveLength(count);
  for (const m of ms) {
    expect(m.meta.fromInfluenceId).toBe(id);
    expect(m.meta).not.toHaveProperty('influenceId');
  }
}

function readAndReply(engine: Engine, owner: VillagerId, noteId: string) {
  mindWorld(engine, owner).upsertNote({ ...noteById(engine, noteId), status: 'read', readAt: engine.now() });
  mindWorld(engine, owner).upsertNote({
    ...noteById(engine, noteId),
    status: 'replied',
    reply: 'Thank you, I will water them.',
    repliedAt: engine.now(),
    replySource: 'fallback',
  });
}

describe('influence note provenance', () => {
  it('resolves from the note, tags every Keep memory of it, the note-read rumour and its hops', () => {
    const { engine } = createSimTestWorld({ config: ON, startAt: '10:00' });
    const to = resident(engine);
    const r = accepted(
      engine.applyInfluence({ endpoint: 'note', body: { to, text: TEXT, signed: 'the crow' } }),
    );
    const noteId = r.refs.noteId!;
    expect(engine.influenceSource({ noteId })).toBe(r.id);
    expect(mindWorld(engine, to).influenceSource?.({ noteId })).toBe(r.id);
    expectTagged(
      keepMemories(engine, (m) => m.meta.noteId === noteId),
      r.id,
      1,
    );

    readAndReply(engine, to, noteId);
    // Left, read and replied, and still resolvable once the outcomes are complete.
    expectTagged(
      keepMemories(engine, (m) => m.meta.noteId === noteId),
      r.id,
      3,
    );
    expect(engine.influenceSource({ noteId })).toBe(r.id);

    const rumour = engine.playerWorld.rumors.all().find((x) => x.text === TEXT)!;
    const other = engine.profiles.find((p) => p.id !== to && p.id !== 'laude' && !p.transient)!.id;
    expect(engine.influenceSource({ originId: rumour.originMemoryId })).toBe(r.id);
    engine.playerWorld.onLearned({
      originId: rumour.originMemoryId,
      from: to,
      to: other,
      at: engine.now(),
      text: TEXT,
    });
    expectTagged(
      keepMemories(engine, (m) => m.kind === 'heard' && m.meta.originId === rumour.originMemoryId),
      r.id,
      2,
    );
  });

  it('a villager’s ordinary note stays untagged', () => {
    const { engine } = createSimTestWorld({ config: ON, startAt: '10:00' });
    const to = resident(engine);
    const home = engine.profiles.find((p) => p.id === to)!.homeId;
    const from = engine.profiles.find((p) => p.id !== to && p.id !== 'laude' && !p.transient)!.id;
    mindWorld(engine, from).upsertNote({
      id: 'n_plain',
      houseId: home,
      ownerId: to,
      authorId: from,
      text: TEXT,
      postedAt: engine.now(),
      status: 'unread',
    });
    readAndReply(engine, to, 'n_plain');
    const mine = keepMemories(engine, (m) => m.meta.noteId === 'n_plain' || m.text.includes('sunflowers'));
    expect(mine.length).toBeGreaterThanOrEqual(3);
    for (const m of mine) expect(m.meta).not.toHaveProperty('fromInfluenceId');
    expect(engine.influenceSource({ noteId: 'n_plain' })).toBeUndefined();
  });

  it('resolves and tags after a save and restore, also once the note was replied to', () => {
    const a = createSimTestWorld({ config: ON, startAt: '10:00' });
    const to = resident(a.engine);
    const open = accepted(a.engine.applyInfluence({ endpoint: 'note', body: { to, text: TEXT } }));
    const b = createSimTestWorld({ config: ON, startAt: '10:00', restore: a.engine.toSaveData() });
    expect(b.engine.influenceSource({ noteId: open.refs.noteId! })).toBe(open.id);
    readAndReply(b.engine, to, open.refs.noteId!);
    expectTagged(
      keepMemories(b.engine, (m) => m.meta.noteId === open.refs.noteId && m.createdAt >= b.engine.now()),
      open.id,
      3,
    );
    const c = createSimTestWorld({ config: ON, startAt: '10:00', restore: b.engine.toSaveData() });
    expect(c.engine.influenceSource({ noteId: open.refs.noteId! })).toBe(open.id);
  });
});

describe('influence event provenance', () => {
  it("resolves from the event and its notice, and tags Laude's Keep memory of the notice", () => {
    const { engine } = createSimTestWorld({ config: ON, startAt: '10:00' });
    const r = accepted(engine.applyInfluence({ endpoint: 'event', body: EVENT }));
    const eventId = r.refs.eventId!;
    const notice = engine.playerWorld.post.notices().find((n) => n.eventId === eventId)!;
    expect(engine.influenceSource({ eventId })).toBe(r.id);
    expect(engine.influenceSource({ noticeId: notice.id })).toBe(r.id);
    expectTagged(
      keepMemories(engine, (m) => m.meta.noticeId === notice.id),
      r.id,
      1,
    );
  });

  it('a notice that is not an influence stays untagged', () => {
    const { engine } = createSimTestWorld({ config: ON, startAt: '10:00' });
    const villagerId = resident(engine);
    const n = engine.playerWorld.post.postNotice(villagerId, 'Lost: a blue scarf.', engine.now());
    if (!('id' in n)) throw new Error('notice refused');
    expect(engine.influenceSource({ noticeId: n.id })).toBeUndefined();
    for (const m of keepMemories(engine, (x) => x.meta.noticeId === n.id))
      expect(m.meta).not.toHaveProperty('fromInfluenceId');
  });

  it('resolves after a save and restore, also once the event is over', () => {
    const a = createSimTestWorld({ config: ON, startAt: '10:00' });
    const r = accepted(a.engine.applyInfluence({ endpoint: 'event', body: EVENT }));
    const eventId = r.refs.eventId!;
    const noticeId = a.engine.playerWorld.post.notices().find((n) => n.eventId === eventId)!.id;
    const save = a.engine.toSaveData();
    const ev = save.events.find((e: { id: string }) => e.id === eventId)!;
    ev.status = 'done';
    const b = createSimTestWorld({ config: ON, startAt: '10:00', restore: save });
    expect(b.engine.influenceSource({ eventId })).toBe(r.id);
    expect(b.engine.influenceSource({ noticeId })).toBe(r.id);
  });
});

describe('influence provenance stays internal', () => {
  it('no client message, observer view, note, notice or Keep entry carries it', () => {
    const { engine, messages } = createSimTestWorld({ config: ON, startAt: '10:00' });
    const to = resident(engine);
    const note = accepted(engine.applyInfluence({ endpoint: 'note', body: { to, text: TEXT } }));
    readAndReply(engine, to, note.refs.noteId!);
    accepted(engine.applyInfluence({ endpoint: 'event', body: EVENT }));
    const views = new ObserverViews(engine, { provider: 'mock', model: 'mock' });
    const q = new URLSearchParams();
    const exposed = JSON.stringify([
      messages,
      engine.notes(),
      engine.playerWorld.post.notices(),
      engine.playerWorld.post.keep.all(),
      engine.playerWorld.rumors.all(),
      views.notes(q),
      views.events(q),
      views.keep(q),
      views.memories('laude', q),
    ]);
    expect(exposed).not.toContain('fromInfluenceId');
    // Laude's Keep copies are derived memories: the observer sees no influence id on them.
    expect(JSON.stringify(views.memories('laude', q))).not.toContain('influence_id');
  });
});
