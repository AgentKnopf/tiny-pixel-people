/** TASK-23: rain plan swaps are saved, so a reload mid-rain still moves blocks back outdoors. */
import { describe, expect, it } from 'vitest';
import type { SaveData } from '../../../src/server/persistence/types.ts';
import type { PlayerWorldSave } from '../../../src/server/player/index.ts';
import type { DayPlan } from '../../../src/shared/types.ts';
import { createSimTestWorld } from '../../helpers/sim.ts';
import { advance, setup, type FakeHost } from './fake-host.ts';

function plan(): DayPlan {
  return {
    day: 0,
    summary: '',
    revision: 1,
    source: 'llm',
    createdAt: 0,
    blocks: [
      { start: 360, end: 470, locationId: 'park', activity: 'morning walk', done: true },
      { start: 480, end: 600, locationId: 'park', activity: 'picnic' },
      { start: 600, end: 700, locationId: 'square', activity: 'chat', eventId: 'ev' },
      { start: 700, end: 800, locationId: 'square', activity: 'people watching' },
      { start: 800, end: 900, locationId: 'bakery', activity: 'buy bread' },
    ],
  };
}

const ORIGINAL = ['park', 'park', 'square', 'square', 'bakery'];
const blocksOf = (host: FakeHost, id: string) =>
  host.states.find((v) => v.id === id)!.plan!.blocks.map((b) => b.locationId);

/** Rain with Ada's outdoor blocks swapped indoors, then a JSON save/load into a fresh world. */
function reloadMidRain(minutes = 120) {
  const a = setup();
  a.host.states.find((v) => v.id === 'ada')!.plan = plan();
  a.pw.weatherCtl.startRain(minutes);
  advance(a.host, a.pw, 10);
  const swapped = blocksOf(a.host, 'ada');
  expect(swapped[1]).not.toBe('park');
  expect(swapped[3]).not.toBe('square');
  const save = JSON.parse(JSON.stringify(a.pw.serialize())) as PlayerWorldSave;
  const b = setup({ restore: save });
  b.host.time = a.host.time;
  // The engine restores villager states (plans included) from the same save.
  b.host.states.find((v) => v.id === 'ada')!.plan = structuredClone(
    a.host.states.find((v) => v.id === 'ada')!.plan,
  );
  return { a, b, save, swapped };
}

describe('rain swaps in the save', () => {
  it('the natural end of a reloaded rain moves the blocks back outdoors', () => {
    const { b } = reloadMidRain(60);
    expect(b.pw.weather.state).toBe('rain');
    advance(b.host, b.pw, 60);
    expect(b.pw.weather.state).toBe('clear');
    expect(blocksOf(b.host, 'ada')).toEqual(ORIGINAL);
  });

  it('clearing a reloaded rain moves the blocks back outdoors', () => {
    const { b } = reloadMidRain();
    b.pw.weatherCtl.stopRain();
    expect(blocksOf(b.host, 'ada')).toEqual(ORIGINAL);
  });

  it('a reloaded rain does not swap the same blocks twice', () => {
    const { b, swapped } = reloadMidRain();
    advance(b.host, b.pw, 5);
    expect(blocksOf(b.host, 'ada')).toEqual(swapped);
  });

  it('the swap list is saved only while it rains and stays out of the snapshot', () => {
    const { save, b } = reloadMidRain();
    expect(save.rainSwaps).toEqual([
      expect.objectContaining({ villagerId: 'ada', day: 0, start: 480, original: 'park' }),
      expect.objectContaining({ villagerId: 'ada', day: 0, start: 700, original: 'square' }),
    ]);
    expect(b.pw.snapshot()).not.toHaveProperty('rainSwaps');
    b.pw.weatherCtl.stopRain();
    expect(b.pw.serialize().rainSwaps ?? []).toEqual([]);
  });

  it('an old save without the swap list still loads and stops the rain (nothing to move back)', () => {
    const { save, swapped } = reloadMidRain(60);
    delete save.rainSwaps;
    const c = setup({ restore: save });
    c.host.time = save.weather.since + 10;
    c.host.states.find((v) => v.id === 'ada')!.plan = {
      ...plan(),
      blocks: plan().blocks.map((bl, i) => ({ ...bl, locationId: swapped[i]! })),
    };
    advance(c.host, c.pw, 60);
    expect(c.pw.weather.state).toBe('clear');
    expect(blocksOf(c.host, 'ada')).toEqual(swapped);
  });

  it('ignores malformed swap entries and swaps left from a save where it is not raining', () => {
    const { save } = reloadMidRain();
    const bad = structuredClone(save);
    bad.rainSwaps = [{ villagerId: 'ada' } as never, ...(save.rainSwaps ?? [])];
    expect(() => setup({ restore: bad })).not.toThrow();
    const dry = structuredClone(save);
    dry.weather = { state: 'clear', since: 0, until: null };
    expect(setup({ restore: dry }).pw.serialize().rainSwaps ?? []).toEqual([]);
  });

  it.each([{}, 'swaps', 42, null, true])('a rain save whose rainSwaps is %j loads with no swaps', (value) => {
    const { save } = reloadMidRain();
    const bad = { ...structuredClone(save), rainSwaps: value as never };
    let world: ReturnType<typeof setup> | undefined;
    expect(() => (world = setup({ restore: bad }))).not.toThrow();
    expect(world!.pw.weather.state).toBe('rain');
    expect(world!.pw.serialize().rainSwaps ?? []).toEqual([]);
  });

  it('valid entries next to malformed ones survive the load and still move back', () => {
    const { a, save } = reloadMidRain();
    const valid = save.rainSwaps ?? [];
    const bad = structuredClone(save);
    bad.rainSwaps = [
      { villagerId: 'ada' } as never,
      null as never,
      'x' as never,
      { ...valid[0]!, day: 'today' } as never,
      ...valid,
    ];
    const c = setup({ restore: bad });
    c.host.time = a.host.time;
    c.host.states.find((v) => v.id === 'ada')!.plan = structuredClone(
      a.host.states.find((v) => v.id === 'ada')!.plan,
    );
    expect(c.pw.serialize().rainSwaps).toEqual(valid);
    c.pw.weatherCtl.stopRain();
    expect(blocksOf(c.host, 'ada')).toEqual(ORIGINAL);
  });

  it('drops a swap whose outdoor place is no longer on the map', () => {
    const { save } = reloadMidRain();
    const gone = structuredClone(save);
    gone.rainSwaps = [{ ...gone.rainSwaps![0]!, original: 'demolished_park' }, gone.rainSwaps![1]!];
    expect(setup({ restore: gone }).pw.serialize().rainSwaps).toEqual([save.rainSwaps![1]]);
  });
});

describe('rain swaps through the engine save', () => {
  it('a reload mid-rain then clear moves every swapped block back to its outdoor place', async () => {
    const on = { influence: { enabled: true, token: 'rain-swaps-token-0123456789abcdefghij' } };
    const a = createSimTestWorld({ config: on, startAt: '09:00' });
    await a.engine.advance(1);
    expect(a.engine.applyInfluence({ endpoint: 'weather', body: { weather: 'rain', hours: 3 } }).ok).toBe(
      true,
    );
    await a.engine.advance(5);
    const save = JSON.parse(JSON.stringify(a.engine.toSaveData())) as SaveData;
    const swaps = save.rainSwaps ?? [];
    expect(swaps.length).toBeGreaterThan(0);
    const blockAt = (plan: DayPlan | null | undefined, start: number) =>
      plan?.blocks.find((bl) => bl.start === start);
    for (const sw of swaps) {
      const saved = save.villagers.find((v) => v.id === sw.villagerId)!.plan;
      expect(blockAt(saved, sw.start)?.locationId).toBe(sw.swapped);
      expect(['public', 'nature']).toContain(a.engine.map.locations.find((l) => l.id === sw.original)?.kind);
    }

    const b = createSimTestWorld({ config: on, restore: save });
    expect(b.engine.applyInfluence({ endpoint: 'weather', body: { weather: 'clear' } }).ok).toBe(true);
    const plans = new Map(b.engine.snapshot().villagers.map((v) => [v.id, v.plan]));
    const now = b.engine.now() % 1440;
    const open = swaps.filter((sw) => (blockAt(plans.get(sw.villagerId), sw.start)?.end ?? 0) > now);
    expect(open.length).toBeGreaterThan(0);
    for (const sw of open) expect(blockAt(plans.get(sw.villagerId), sw.start)?.locationId).toBe(sw.original);
    expect(b.engine.toSaveData().rainSwaps ?? []).toEqual([]);
  });
});
