import { describe, expect, it } from 'vitest';
import { at } from '../../../src/shared/time.ts';
import { PLAYER_ID } from '../../../src/shared/types.ts';
import type { ChatRequest } from '../../../src/server/llm/types.ts';
import type { VillagerProfile } from '../../../src/shared/types.ts';
import { MockChatProvider } from '../../../src/server/llm/providers/mock.ts';
import type { Mind } from '../../../src/server/cognition/mind.ts';
import { createTestVillage, type TestVillage } from './helpers.ts';

function scriptedPlan(req: ChatRequest): string {
  const p = req.meta?.profile as VillagerProfile;
  return (
    'Here is my plan:\n```json\n' +
    JSON.stringify({
      summary: `${p.name} has a busy day`,
      blocks: [
        { start: '06:00', end: '07:00', location: 'home', activity: 'breakfast' },
        { start: '07:00', end: '12:00', location: 'plaza', activity: 'work hard' },
        { start: '12:00', end: '13:00', location: 'cafe', activity: 'lunch' },
        { start: '13:00', end: '18:00', location: 'plaza', activity: 'more work' },
        { start: '18:00', end: '22:00', location: 'home', activity: 'dinner and reading' },
      ],
    }) +
    '\n```'
  );
}

async function village(time: string): Promise<TestVillage> {
  const provider = new MockChatProvider();
  provider.setScript('plan.day', scriptedPlan);
  const v = createTestVillage({ start: at(0, '05:59'), provider });
  await v.advanceTo(at(0, time));
  for (const m of v.minds.values()) alwaysKeen(m);
  return v;
}

/** Every chance roll says yes, so only a hard rule can turn a chat down. */
function alwaysKeen(m: Mind): void {
  (m.deps as { random: () => number }).random = () => 0;
}

const hunger = (v: TestVillage, id: string, n: number) => (v.states.get(id)!.needs.hunger = n);

function tell(v: TestVillage, id: string): void {
  v.minds.get(id)!.observe({
    at: v.time.now,
    kind: 'heard',
    text: "The mayor's cat is named Biscuit.",
    importance: 8,
    meta: { originId: 'fact_9' },
  });
}

describe('chats wait while a hungry villager is eating', () => {
  it('turns a chat down during a meal block only while hunger is below 20', async () => {
    const v = await village('12:10');
    const mia = v.minds.get('mia')!;
    hunger(v, 'mia', 19);
    expect(mia.wantsToTalkTo(v.view('mia'), 'ben')).toBe(false);
    hunger(v, 'mia', 20);
    expect(mia.wantsToTalkTo(v.view('mia'), 'ben')).toBe(true);
  });

  it('turns a chat down during a hunger override, and chats again once fed', async () => {
    const v = await village('10:00');
    const mia = v.minds.get('mia')!;
    hunger(v, 'mia', 10);
    expect(mia.update(v.view('mia'))).toMatchObject({ activity: expect.stringMatching(/eat|bite/) });
    expect(mia.wantsToTalkTo(v.view('mia'), 'ben')).toBe(false);
    hunger(v, 'mia', 20);
    expect(mia.wantsToTalkTo(v.view('mia'), 'ben')).toBe(true);
  });

  it('still chats when hungry outside a meal', async () => {
    const v = await village('10:00');
    hunger(v, 'mia', 5);
    expect(v.minds.get('mia')!.wantsToTalkTo(v.view('mia'), 'ben')).toBe(true);
  });

  it('still talks to the player while eating hungry', async () => {
    const v = await village('12:10');
    hunger(v, 'mia', 5);
    expect(v.minds.get('mia')!.wantsToTalkTo(v.view('mia'), PLAYER_ID)).toBe(true);
  });

  it('does not walk off from a meal to spread news while hungry', async () => {
    const v = await village('12:10');
    const mia = v.minds.get('mia')!;
    tell(v, 'mia');
    tell(v, 'cleo');
    hunger(v, 'mia', 10);
    v.time.now += 1;
    expect(mia.update(v.view('mia')).type).not.toBe('talk');
    hunger(v, 'mia', 50);
    v.time.now += 1;
    expect(mia.update(v.view('mia'))).toMatchObject({ type: 'talk' });
  });

  it('does not walk up with news to someone eating hungry', async () => {
    const v = await village('10:00');
    const mia = v.minds.get('mia')!;
    tell(v, 'mia');
    tell(v, 'cleo');
    tell(v, 'dan');
    hunger(v, 'ben', 10);
    v.minds.get('ben')!.update(v.view('ben'));
    v.time.now += 1;
    expect(mia.update(v.view('mia')).type).not.toBe('talk');
    hunger(v, 'ben', 50);
    v.time.now += 1;
    expect(mia.update(v.view('mia'))).toMatchObject({ type: 'talk', targetId: 'ben' });
  });
});
