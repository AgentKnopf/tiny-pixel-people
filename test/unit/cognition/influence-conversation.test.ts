/** The talk that carries an influence rumour is never sent to importance.rate (influence spec §5, §11). */
import { describe, expect, it } from 'vitest';
import { createConversationRunner } from '../../../src/server/cognition/conversation.ts';
import { heuristicImportance } from '../../../src/server/cognition/importance.ts';
import type { ChatRequest } from '../../../src/server/llm/types.ts';
import { MockChatProvider } from '../../../src/server/llm/providers/mock.ts';
import { at } from '../../../src/shared/time.ts';
import type { Conversation, ConversationMessage } from '../../../src/shared/types.ts';
import { createTestVillage, testConfig, type TestVillage } from './helpers.ts';

const RUMOUR = 'The bakery will sell cherry pie tomorrow.';
const PLAIN = 'The mill wheel is squeaking again.';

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

describe('conversations that carry an influence rumour', () => {
  it('keep the heuristic importance for the talk summary; plain gossip is still rated', async () => {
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
    mia!.observe({
      at: v.time.now,
      kind: 'heard',
      text: `A passerby told me: ${RUMOUR}`,
      importance: 7,
      meta: { originId: 'fact_1', influenceId: 'inf_1' },
    });
    cleo!.observe({
      at: v.time.now,
      kind: 'heard',
      text: PLAIN,
      importance: 7,
      meta: { originId: 'fact_2' },
    });
    const run = createConversationRunner({
      config: testConfig(),
      queue: v.queue,
      now: () => v.time.now,
      emit: (m) => v.messages.push(m),
    });
    await run.run(convo(v, 'mia', 'ben', 'c1'), [mia!, ben!]);
    await run.run(convo(v, 'cleo', 'dan', 'c2'), [cleo!, dan!]);

    const talk = (id: string, c: string) =>
      v.minds
        .get(id)!
        .memory.all()
        .find((m) => m.kind === 'conversation' && m.meta.conversationId === c)!;
    for (const id of ['mia', 'ben']) {
      expect(talk(id, 'c1').text).toContain('cherry pie');
      expect(talk(id, 'c1').importance).toBe(heuristicImportance('conversation', talk(id, 'c1').text));
    }
    expect(ben!.memory.all().some((m) => m.kind === 'heard' && m.text.includes('cherry pie'))).toBe(true);

    // Ratings are batched for up to 30 game minutes.
    await v.advanceTo(at(0, '08:45'));
    // Positive control: the plain talk summaries are rated.
    expect(rated.filter((t) => t.startsWith('Talked with') && t.includes('mill wheel'))).toHaveLength(2);
    expect(rated.filter((t) => t.includes('cherry pie'))).toEqual([]);
    expect(talk('mia', 'c1').importance).toBe(heuristicImportance('conversation', talk('mia', 'c1').text));
  });

  it('keep every later retelling and its talk summaries out of importance.rate (A → B → C → D)', async () => {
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
    // Positive control first: Dan's plain news reaches Cleo and their summaries are rated.
    dan!.observe({ at: v.time.now, kind: 'heard', text: PLAIN, importance: 7, meta: { originId: 'fact_2' } });
    await run.run(convo(v, 'dan', 'cleo', 'c0'), [dan!, cleo!]);
    mia!.observe({
      at: v.time.now,
      kind: 'heard',
      text: `A passerby told me: ${RUMOUR}`,
      importance: 7,
      meta: { originId: 'fact_1', influenceId: 'inf_1' },
    });
    await run.run(convo(v, 'mia', 'ben', 'c1'), [mia!, ben!]);
    await run.run(convo(v, 'ben', 'cleo', 'c2'), [ben!, cleo!]);
    await run.run(convo(v, 'cleo', 'dan', 'c3'), [cleo!, dan!]);

    const retold = (m: typeof mia) =>
      m!.memory.all().find((x) => x.kind === 'heard' && x.meta.originId === 'fact_1')!;
    for (const m of [ben, cleo, dan]) {
      expect(retold(m).text).toContain('cherry pie');
      // Only the memory the influence API added carries the observer-visible influenceId.
      expect(retold(m).meta.influenceId).toBeUndefined();
      expect(retold(m).meta.fromInfluenceId).toBe('inf_1');
    }
    expect(retold(dan).meta.heardFrom).toBe('cleo');

    await v.advanceTo(at(0, '08:45'));
    expect(rated.filter((t) => t.startsWith('Talked with') && t.includes('mill wheel'))).toHaveLength(2);
    expect(rated.filter((t) => t.includes('cherry pie'))).toEqual([]);
  });
});
