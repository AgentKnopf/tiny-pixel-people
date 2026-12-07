/** Laude's Keep copy of an influence rumour carries its provenance (influence spec §5). */
import { describe, expect, it } from 'vitest';
import { createConversationRunner } from '../../../src/server/cognition/conversation.ts';
import { heuristicImportance } from '../../../src/server/cognition/importance.ts';
import type { ChatRequest } from '../../../src/server/llm/types.ts';
import { MockChatProvider } from '../../../src/server/llm/providers/mock.ts';
import type { PlayerWorldSave } from '../../../src/server/player/index.ts';
import type { InfluenceSaveData } from '../../../src/server/persistence/types.ts';
import { InfluenceService } from '../../../src/server/sim/influence.ts';
import { at } from '../../../src/shared/time.ts';
import type { Observation } from '../../../src/server/cognition/types.ts';
import type { Conversation, ConversationMessage } from '../../../src/shared/types.ts';
import { createTestVillage, testConfig } from '../cognition/helpers.ts';
import { profile, setup, villager } from './fake-host.ts';

const RUMOUR = 'The bakery will sell cherry pie tomorrow.';
const PLAIN = 'The mill wheel is squeaking again.';

function world(restore?: { pw: Partial<PlayerWorldSave>; influence: InfluenceSaveData; time: number }) {
  const { host, pw } = setup(restore ? { restore: restore.pw } : {});
  host.add(profile('laude', 'Laude', 'house_ben'), villager('laude', { x: 18, y: 11 }));
  host.time = restore?.time ?? at(0, '08:00');
  const service = new InfluenceService({
    config: { perGameDay: 6, logMax: 500 },
    now: () => host.time,
    busy: () => false,
    townLog: () => new Date(0).toISOString(),
    emit: () => {},
    ...(restore ? { restore: restore.influence } : {}),
  });
  pw.registerInfluence(service);
  const tell = (to: string) => {
    const res = service.apply({ endpoint: 'rumour', body: { to, text: RUMOUR, source: 'passerby' } });
    if (!res.ok) throw new Error(`rumour refused: ${JSON.stringify(res)}`);
    return { id: res.id, originId: res.refs.originId! };
  };
  const keep = () => host.memoriesOf('laude').filter((m) => m.meta?.keepId);
  return { host, pw, service, tell, keep };
}

describe("Laude's Keep copy of an influence rumour", () => {
  it('tags the start and every hop with fromInfluenceId, never the observer-visible influenceId', () => {
    const { host, pw, tell, keep } = world();
    const { id, originId } = tell('ada');
    pw.onLearned({ originId, from: 'ada', to: 'ben', at: host.time + 5, text: RUMOUR });
    pw.onLearned({ originId, from: 'ben', to: 'cy', at: host.time + 9, text: RUMOUR });
    const copies = keep();
    expect(copies.map((m) => m.text)).toEqual([
      `📒 Rumor started by A passerby: ${RUMOUR}`,
      `📒 Ada told Ben the rumor: ${RUMOUR}`,
      `📒 Ben told Cy the rumor: ${RUMOUR}`,
    ]);
    for (const m of copies) {
      expect(m.meta).toMatchObject({ originId, fromInfluenceId: id });
      expect(m.meta).not.toHaveProperty('influenceId');
    }
    // The Keep entries themselves (shown to the player and observer) carry no provenance.
    for (const e of pw.post.keep.all()) expect(e).not.toHaveProperty('fromInfluenceId');
  });

  it("leaves the player's own whispered rumour untagged", () => {
    const { host, pw, keep } = world();
    expect(pw.handleCommand({ type: 'player.rumor', villagerId: 'ada', text: PLAIN })).toEqual([]);
    const originId = pw.rumors.all()[0]!.originMemoryId;
    pw.onLearned({ originId, from: 'ada', to: 'ben', at: host.time + 5, text: PLAIN });
    expect(keep()).toHaveLength(2);
    for (const m of keep()) expect(m.meta).not.toHaveProperty('fromInfluenceId');
  });

  it('still tags hops after a save and restore', () => {
    const a = world();
    const { id, originId } = a.tell('ada');
    const b = world({
      pw: structuredClone(a.pw.serialize()),
      influence: structuredClone(a.service.serialize()),
      time: a.host.time + 10,
    });
    b.pw.onLearned({ originId, from: 'ada', to: 'ben', at: b.host.time, text: RUMOUR });
    expect(b.keep().at(-1)).toMatchObject({
      text: `📒 Ada told Ben the rumor: ${RUMOUR}`,
      meta: { originId, fromInfluenceId: id },
    });
  });
});

function turn(req: ChatRequest): string {
  const m = req.meta!;
  const mine = (m.transcript as ConversationMessage[]).filter((x) => x.speakerId === m.villagerId).length;
  const news = m.news as { text: string }[];
  const say = mine === 0 && news[0] ? `Did you hear? ${news[0].text}` : 'Lovely talking to you!';
  return JSON.stringify({ say, end: (m.transcript as unknown[]).length >= 3 });
}

/** A summary that quotes the news, as a model summary often does. */
function summarize(req: ChatRequest): string {
  const offered = req.meta!.offered as { text: string }[];
  const summary = `We talked about this: ${offered.map((o) => o.text).join(' ')}`;
  return JSON.stringify({
    forA: { summary, learned: [], affinityDelta: 1 },
    forB: { summary, learned: [], affinityDelta: 1 },
  });
}

const asObservation = (m: Observation) => ({
  kind: m.kind,
  text: m.text,
  importance: m.importance!,
  meta: m.meta ?? {},
});

describe('a Keep-derived influence rumour in conversation', () => {
  it('never reaches importance.rate, at the next hop or after it; a whispered rumour still does', async () => {
    // The Keep copies exactly as the post office writes them for Laude.
    const pw = world();
    pw.tell('ada');
    const influenced = pw.keep()[0]!;
    expect(influenced.meta?.fromInfluenceId).toBe('inf_1');
    pw.pw.handleCommand({ type: 'player.rumor', villagerId: 'ada', text: PLAIN });
    const plain = pw.keep()[1]!;
    expect(plain.text).toContain('mill wheel');

    const p = new MockChatProvider();
    p.setScript('convo.turn', turn);
    p.setScript('convo.summarize', summarize);
    const rated: string[] = [];
    p.setScript('importance.rate', (req) => {
      const ms = req.meta!.memories as { text: string }[];
      rated.push(...ms.map((m) => m.text));
      return JSON.stringify({ ratings: ms.map(() => 9) });
    });
    const v = createTestVillage({ start: at(0, '08:00'), provider: p });
    await v.advanceTo(at(0, '08:01'));
    const [mia, ben, cleo, dan] = ['mia', 'ben', 'cleo', 'dan'].map((id) => v.minds.get(id)!);
    const run = createConversationRunner({
      config: testConfig(),
      queue: v.queue,
      now: () => v.time.now,
      emit: (m) => v.messages.push(m),
    });
    const convo = (a: string, b: string, id: string): Conversation => ({
      id,
      participants: [a, b],
      locationId: 'plaza',
      startedAt: v.time.now,
      messages: [],
      status: 'active',
    });
    // Cleo and Mia hold the Keep copies, as Laude would.
    cleo!.observe({ ...asObservation(plain), at: v.time.now });
    await run.run(convo('cleo', 'dan', 'c0'), [cleo!, dan!]);
    mia!.observe({ ...asObservation(influenced), at: v.time.now });
    await run.run(convo('mia', 'ben', 'c1'), [mia!, ben!]);
    await run.run(convo('ben', 'dan', 'c2'), [ben!, dan!]);

    const retold = (id: string) =>
      v.minds
        .get(id)!
        .memory.all()
        .find((m) => m.kind === 'heard' && m.meta.originId === influenced.meta?.originId)!;
    for (const id of ['ben', 'dan']) {
      expect(retold(id).text).toContain('cherry pie');
      expect(retold(id).meta.fromInfluenceId).toBe(influenced.meta?.fromInfluenceId);
      expect(retold(id).meta).not.toHaveProperty('influenceId');
    }
    const talk = (id: string, c: string) =>
      v.minds
        .get(id)!
        .memory.all()
        .find((m) => m.kind === 'conversation' && m.meta.conversationId === c)!;
    expect(talk('ben', 'c1').importance).toBe(heuristicImportance('conversation', talk('ben', 'c1').text));

    // Ratings are batched for up to 30 game minutes.
    await v.advanceTo(at(0, '08:45'));
    // Positive control: the plain talk (c0) is rated.
    const plainTalk = (t: string) =>
      t.startsWith('Talked with') && t.includes('mill wheel') && !t.includes('cherry pie');
    expect(rated.filter(plainTalk)).toHaveLength(2);
    expect(rated.filter((t) => t.includes('cherry pie'))).toEqual([]);
  });
});
