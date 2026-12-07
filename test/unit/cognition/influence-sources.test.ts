/**
 * Influence notes, events and notices never reach importance.rate, nor do the talks that carry
 * them on (influence spec §5, AC10). The engine resolves provenance through MindWorld.influenceOf.
 */
import { describe, expect, it } from 'vitest';
import { createConversationRunner } from '../../../src/server/cognition/conversation.ts';
import type { ChatRequest } from '../../../src/server/llm/types.ts';
import { MockChatProvider } from '../../../src/server/llm/providers/mock.ts';
import { at } from '../../../src/shared/time.ts';
import {
  PLAYER_ID,
  type Conversation,
  type ConversationMessage,
  type DayPlan,
  type DoorNote,
  type Memory,
  type Notice,
  type PlanBlock,
} from '../../../src/shared/types.ts';
import { createTestVillage, testConfig, type TestVillage } from './helpers.ts';

const INF_NOTE = 'Please bake a blueberry pie for the festival.';
const PLAIN_NOTE = 'Thanks for the lovely turnips yesterday.';
const INF_NOTICE = 'Lantern walk around the lake tonight, everyone welcome.';
const PLAIN_NOTICE = 'Choir practice moved to the mill on Friday.';

function turn(req: ChatRequest): string {
  const m = req.meta!;
  const mine = (m.transcript as ConversationMessage[]).filter((x) => x.speakerId === m.villagerId).length;
  const news = m.news as { text: string }[];
  const say = mine === 0 && news[0] ? `Did you hear? ${news[0].text}` : 'Lovely talking to you!';
  return JSON.stringify({ say, end: (m.transcript as unknown[]).length >= 3 });
}

/** A summary that quotes the whole transcript, as a model summary may. */
function summarize(req: ChatRequest): string {
  const t = (req.meta!.transcript as ConversationMessage[]).map((x) => x.text).join(' ');
  const summary = `We talked about this: ${t}`;
  return JSON.stringify({
    forA: { summary, learned: [], affinityDelta: 1 },
    forB: { summary, learned: [], affinityDelta: 1 },
  });
}

function convo(v: TestVillage, a: string, b: string, id: string): Conversation {
  return {
    id,
    participants: [a, b],
    locationId: 'plaza',
    startedAt: v.time.now,
    messages: [],
    status: 'active',
  };
}

function notice(id: string, text: string, eventId?: string): Notice {
  return {
    id,
    authorId: PLAYER_ID,
    text,
    postedAt: at(0, '07:00'),
    expiresAt: at(1, '07:00'),
    ...(eventId ? { eventId } : {}),
  };
}

const SOURCES: Record<string, string> = { note_inf: 'inf_n', ev_inf: 'inf_e', notice_inf: 'inf_e' };

async function village(reach: Record<string, Notice[]> = {}) {
  const p = new MockChatProvider();
  p.setScript('convo.turn', turn);
  p.setScript('convo.summarize', summarize);
  const rated: string[] = [];
  p.setScript('importance.rate', (req) => {
    const ms = req.meta!.memories as { text: string }[];
    rated.push(...ms.map((m) => m.text));
    return JSON.stringify({ ratings: ms.map(() => 5) });
  });
  const v = createTestVillage({
    start: at(0, '08:00'),
    provider: p,
    extraView: (id) => (reach[id] ? { noticesInReach: reach[id] } : {}),
  });
  for (const w of v.worlds.values())
    w.influenceSource = (ref) =>
      SOURCES[ref.noteId ?? ''] ?? SOURCES[ref.eventId ?? ''] ?? SOURCES[ref.noticeId ?? ''];
  const run = createConversationRunner({
    config: testConfig(),
    queue: v.queue,
    now: () => v.time.now,
    emit: (m) => v.messages.push(m),
  });
  const talk = (a: string, b: string, id: string) =>
    run.run(convo(v, a, b, id), [v.minds.get(a)!, v.minds.get(b)!]);
  const mems = (id: string) => v.minds.get(id)!.memory.all() as Memory[];
  return { v, rated, talk, mems };
}

const tag = (m: Memory | undefined) => m?.meta.fromInfluenceId;

describe('influence provenance for notes, events and notices', () => {
  it('an influence note: the owner memories are tagged and no talk about it is rated; a plain note is', async () => {
    const { v, rated, talk, mems } = await village();
    v.notes.push(
      {
        id: 'note_inf',
        houseId: 'house_mia',
        ownerId: 'mia',
        authorId: PLAYER_ID,
        text: INF_NOTE,
        postedAt: at(0, '07:00'),
        status: 'unread',
        anonymous: true,
        signature: 'the crow',
      } satisfies DoorNote,
      {
        id: 'note_plain',
        houseId: 'house_dan',
        ownerId: 'dan',
        authorId: PLAYER_ID,
        text: PLAIN_NOTE,
        postedAt: at(0, '07:00'),
        status: 'unread',
      } satisfies DoorNote,
    );
    v.minds.get('mia')!.onArrive(v.view('mia'), 'house_mia');
    v.minds.get('dan')!.onArrive(v.view('dan'), 'house_dan');
    await v.queue.drain();
    const miaNote = mems('mia').filter((m) => m.meta.noteId === 'note_inf');
    expect(miaNote.map((m) => m.text.slice(0, 14))).toEqual(['I found a note', 'I replied to t']);
    for (const m of miaNote) {
      expect(tag(m)).toBe('inf_n');
      expect(m.meta.influenceId).toBeUndefined();
    }
    expect(
      mems('dan')
        .filter((m) => m.meta.noteId === 'note_plain')
        .map(tag),
    ).toEqual([undefined, undefined]);

    // Positive control first, before anyone else knows the influence note.
    await talk('dan', 'cleo', 'c0');
    await talk('mia', 'ben', 'c1');
    await talk('ben', 'cleo', 'c2');
    expect(tag(mems('cleo').find((m) => m.kind === 'heard' && m.text.includes('blueberry')))).toBe('inf_n');
    await v.advanceTo(at(0, '08:45'));
    expect(rated.filter((t) => t.includes('blueberry'))).toEqual([]);
    // Positive control: the plain note's talk is rated.
    expect(rated.filter((t) => t.startsWith('Talked with') && t.includes('turnips')).length).toBeGreaterThan(
      0,
    );
  });

  it('an influence event notice and event memories are tagged and never rated; a plain notice is', async () => {
    const { v, rated, talk, mems } = await village({
      mia: [notice('notice_inf', INF_NOTICE, 'ev_inf')],
      dan: [notice('notice_plain', PLAIN_NOTICE)],
    });
    await v.advanceTo(at(0, '08:01'));
    const read = (id: string, n: string) => mems(id).find((m) => m.meta.noticeId === n);
    expect(tag(read('mia', 'notice_inf'))).toBe('inf_e');
    expect(read('mia', 'notice_inf')!.meta.influenceId).toBeUndefined();
    expect(tag(read('dan', 'notice_plain'))).toBeUndefined();

    // Memories the engine adds about the event (no explicit importance) are tagged and keep the
    // heuristic score; a reflection citing a tagged memory is tagged too.
    const mia = v.minds.get('mia')!;
    const went = mia.addMemory({
      at: v.time.now,
      kind: 'event',
      text: 'I went to "Lantern walk".',
      meta: { eventId: 'ev_inf' },
    });
    expect(tag(went)).toBe('inf_e');
    const plain = mia.addMemory({
      at: v.time.now,
      kind: 'event',
      text: 'I went to the harvest fair.',
      meta: { eventId: 'ev_plain' },
    });
    expect(tag(plain)).toBeUndefined();
    const refl = mia.addMemory({
      at: v.time.now,
      kind: 'reflection',
      text: 'I love lantern walks.',
      importance: 7,
      meta: { sourceIds: [went.id] },
    });
    expect(tag(refl)).toBe('inf_e');

    await talk('dan', 'cleo', 'c0');
    await talk('mia', 'ben', 'c1');
    await talk('ben', 'cleo', 'c2');
    await v.advanceTo(at(0, '08:45'));
    expect(rated.filter((t) => /lantern/i.test(t))).toEqual([]);
    expect(rated.some((t) => t === 'I went to the harvest fair.')).toBe(true);
    expect(
      rated.filter((t) => t.startsWith('Talked with') && t.includes('Choir practice')).length,
    ).toBeGreaterThan(0);
  });

  it('a later talk that recalls an influenced one through "Last time" is not rated', async () => {
    const { v, rated, talk } = await village();
    await v.advanceTo(at(0, '08:01'));
    v.minds.get('mia')!.observe({
      at: v.time.now,
      kind: 'heard',
      text: `A passerby told me: ${INF_NOTE}`,
      importance: 7,
      meta: { originId: 'fact_1', influenceId: 'inf_1' },
    });
    v.minds.get('dan')!.observe({
      at: v.time.now,
      kind: 'heard',
      text: PLAIN_NOTE,
      importance: 7,
      meta: { originId: 'fact_2' },
    });
    await talk('mia', 'ben', 'c1');
    await talk('dan', 'cleo', 'c2');
    // Second talks with nothing new to tell: the speakers repeat the "Last time" line.
    v.provider.setScript('convo.turn', (req) => {
      const user = req.messages.map((m) => m.content).join('\n');
      const last = /Last time: (.*)/.exec(user)?.[1] ?? 'nothing';
      return JSON.stringify({
        say: `Last time ${last}`,
        end: (req.meta!.transcript as unknown[]).length >= 1,
      });
    });
    // Fresh views carry the relationship summaries the first talks left.
    await v.advanceTo(v.time.now + 2);
    await talk('ben', 'mia', 'c3');
    await talk('cleo', 'dan', 'c4');
    await v.advanceTo(at(0, '08:45'));
    const summaries = rated.filter((t) => t.startsWith('Talked with'));
    expect(summaries.filter((t) => t.includes('blueberry'))).toEqual([]);
    expect(summaries.filter((t) => t.includes('Last time') && t.includes('turnips')).length).toBeGreaterThan(
      0,
    );
  });

  it('a talk while on an influence event block is not rated, even without news', async () => {
    const { v, rated, talk } = await village();
    await v.advanceTo(at(0, '08:01'));
    // The engine shows the current block as the villager's activity; the turn prompt reads it.
    const setBlock = (id: string, eventId: string, activity: string) => {
      const mind = v.minds.get(id)! as unknown as { plan: DayPlan | null };
      const blocks: PlanBlock[] = [{ start: 480, end: 600, locationId: 'plaza', activity, eventId }];
      mind.plan = { day: 0, summary: '', blocks, revision: 1, source: 'fallback', createdAt: 0 };
      v.states.get(id)!.activity.text = activity;
    };
    setBlock('mia', 'ev_inf', 'Lantern walk');
    setBlock('dan', 'ev_plain', 'Harvest fair');
    v.provider.setScript('convo.turn', (req) => {
      const user = req.messages.map((m) => m.content).join('\n');
      const doing = /You were: ([^.]+)\./.exec(user)?.[1] ?? 'nothing';
      return JSON.stringify({
        say: `I am at the ${doing}.`,
        end: (req.meta!.transcript as unknown[]).length >= 1,
      });
    });
    await talk('mia', 'ben', 'c1');
    await talk('dan', 'cleo', 'c2');
    await v.advanceTo(at(0, '08:45'));
    const summaries = rated.filter((t) => t.startsWith('Talked with'));
    expect(summaries.filter((t) => /Lantern/.test(t))).toEqual([]);
    expect(summaries.filter((t) => /Harvest fair/.test(t)).length).toBeGreaterThan(0);
  });
});
