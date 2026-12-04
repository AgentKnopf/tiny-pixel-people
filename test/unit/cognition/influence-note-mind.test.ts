/** TASK-30 I6: how a villager reads and answers an anonymous influence note (spec §4.2, §9). */
import { describe, expect, it } from 'vitest';
import { newsText } from '../../../src/server/cognition/gossip.ts';
import { PRIORITY } from '../../../src/server/cognition/mind.ts';
import { MockChatProvider } from '../../../src/server/llm/providers/mock.ts';
import { at } from '../../../src/shared/time.ts';
import type { DoorNote, Memory } from '../../../src/shared/types.ts';
import { createTestVillage, testConfig } from './helpers.ts';

const TEXT = 'Could you bake a blueberry pie for the festival?';

function note(over: Partial<DoorNote> = {}): DoorNote {
  return {
    id: 'note1',
    houseId: 'house_mia',
    ownerId: 'mia',
    authorId: 'player',
    text: TEXT,
    postedAt: at(0, '17:00'),
    status: 'unread',
    ...over,
  };
}

async function readNote(n: DoorNote, playerName = 'Kestrel') {
  const p = new MockChatProvider();
  p.setScript('note.reply', () => 'Of course, one blueberry pie coming up!');
  const base = testConfig();
  const v = createTestVillage({
    start: at(0, '18:00'),
    provider: p,
    config: { ...base, player: { ...base.player, name: playerName } },
  });
  v.notes.push(n);
  v.minds.get('mia')!.onArrive(v.view('mia'), 'house_mia');
  await v.queue.drain();
  const memories = v.minds.get('mia')!.serialize().memories as Memory[];
  const reqs = v.queue.requests.filter((r) => r.task === 'note.reply');
  return { v, memories, reqs };
}

describe('anonymous influence notes in the mind', () => {
  it('a signed note: memory and reply prompt say "someone signing as", no heardFrom, no player name', async () => {
    const { v, memories, reqs } = await readNote(note({ anonymous: true, signature: 'the crow' }));
    const found = memories.find((m) => m.meta.noteId === 'note1' && m.text.startsWith('I found'))!;
    expect(found.text).toBe(`I found a note on my door from someone signing as 'the crow': "${TEXT}"`);
    expect(found.meta.heardFrom).toBeUndefined();
    expect(found.meta.originId).toBe('note1');
    expect(reqs).toHaveLength(1);
    const prompt = reqs[0]!.messages.map((m) => m.content).join('\n');
    expect(prompt).toContain(`You found a note on your door from someone signing as 'the crow'`);
    expect(prompt).not.toContain('Kestrel');
    expect(prompt).not.toContain('the newcomer');
    expect(reqs[0]!.meta?.authorId).toBeUndefined();
    const replied = memories.find((m) => m.meta.noteId === 'note1' && m.text.startsWith('I replied'))!;
    expect(replied.text).toMatch(/^I replied to the note from someone signing as 'the crow': /);
    expect(v.notes[0]).toMatchObject({ status: 'replied', replySource: 'llm' });
  });

  it('an unsigned note: "someone anonymous"', async () => {
    const { memories, reqs } = await readNote(note({ anonymous: true }));
    const found = memories.find((m) => m.meta.noteId === 'note1' && m.text.startsWith('I found'))!;
    expect(found.text).toBe(`I found a note on my door from someone anonymous: "${TEXT}"`);
    expect(reqs[0]!.messages.map((m) => m.content).join('\n')).toContain('from someone anonymous:');
  });

  it("the reply to an anonymous note queues below tomorrow's plan; a player note keeps its priority", async () => {
    const anon = await readNote(note({ anonymous: true }));
    expect(anon.v.queue.priorities.get(anon.reqs[0]!)).toBe(PRIORITY.planTomorrow - 5);
    expect(PRIORITY.planTomorrow - 5).toBeLessThan(
      Math.min(PRIORITY.planTomorrow, PRIORITY.planToday, PRIORITY.planRescue),
    );
    const plain = await readNote(note());
    expect(plain.v.queue.priorities.get(plain.reqs[0]!)).toBe(PRIORITY.noteReply);
    const found = plain.memories.find((m) => m.text.startsWith('I found'))!;
    expect(found.text).toContain('from Kestrel');
    expect(found.meta.heardFrom).toBe('player');
  });

  it('still answers an anonymous note when the model never does (180-minute fallback)', async () => {
    const p = new MockChatProvider();
    p.setScript('note.reply', () => new Promise<string>(() => {}));
    const v = createTestVillage({ start: at(0, '18:00'), provider: p });
    v.notes.push(note({ anonymous: true, signature: 'the crow' }));
    v.minds.get('mia')!.onArrive(v.view('mia'), 'house_mia');
    expect(v.notes[0]!.status).toBe('read');
    v.time.now = at(0, '21:01');
    const t0 = Date.now();
    while (v.notes[0]!.status !== 'replied' && Date.now() - t0 < 2000)
      await new Promise((r) => setTimeout(r, 10));
    expect(v.notes[0]).toMatchObject({ status: 'replied', replySource: 'fallback' });
  });

  it('newsText retells the note without its author', () => {
    for (const author of [
      "someone signing as 'the crow'",
      'someone anonymous',
      "someone signing as 'Dr: Who'",
    ]) {
      const m = { text: `I found a note on my door from ${author}: "${TEXT}"` } as Memory;
      expect(newsText(m)).toBe(`Someone left me a note: "${TEXT}"`);
    }
  });
});
