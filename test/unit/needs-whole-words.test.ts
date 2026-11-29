/** TASK-24: needs refill only for whole matching words (and the intended stems), in sim and cognition alike. */
import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG } from '../../src/server/config.ts';
import { needOverride } from '../../src/server/cognition/planning.ts';
import { addresses, NEED_KEYS, type NeedKey, updateNeeds } from '../../src/server/sim/needs.ts';
import { loadMap } from '../../src/server/sim/world.ts';
import type { Needs, PlanBlock } from '../../src/shared/types.ts';

const decay = DEFAULT_CONFIG.needs.decayPerHour;
const locations = loadMap().locations;
const loc = (id: string) => locations.find((l) => l.id === id)!;

describe('needs restore rules: whole words only', () => {
  it.each([
    ['hunger', 'teach a class'],
    ['hunger', 'teaching the children'],
    ['hunger', 'shop for food'],
    ['energy', 'work at the restaurant'],
    ['energy', 'restock the shelves'],
    ['energy', 'walk in the forest'],
    ['energy', 'get ready for work'],
    ['energy', 'sweep the restaurant floor'],
    ['fun', 'get ready for work'],
    ['fun', 'already planning the week'],
    ['fun', 'sort the single socks'],
  ] as const)('%s is not refilled by "%s"', (need, activity) => {
    expect(addresses(need, activity, null)).toBe(false);
  });

  it.each([
    ['hunger', 'have lunch', null],
    ['hunger', 'have tea with a friend', null],
    ['hunger', 'try the new pastries', null],
    ['hunger', 'a slice of cake', null],
    ['hunger', 'bake bread', 'bakery'],
    ['hunger', 'baking at the bakery', 'bakery'],
    ['energy', 'read a book', null],
    ['energy', 'reading by the window', null],
    ['energy', 'take a nap', null],
    ['energy', 'rest at home', null],
    ['energy', 'sleep in', null],
    ['social', 'teach a class', null],
    ['social', 'the celebration on the square', null],
    ['social', 'chat with neighbours', null],
    ['fun', 'exploring the woods', null],
    ['fun', 'explore the hills', null],
    ['fun', 'sing a song', null],
    ['fun', 'read a story', null],
  ] as const)('%s is refilled by "%s"', (need, activity, at) => {
    expect(addresses(need, activity, at ? loc(at) : null)).toBe(true);
  });

  it('a teacher at work refills social, not hunger', () => {
    const n = { hunger: 50, energy: 50, social: 50, fun: 50 };
    updateNeeds(n, { status: 'acting', activity: 'teach a class', location: null }, 60, decay);
    expect(n.hunger).toBeCloseTo(50 - decay.hunger);
    expect(n.social).toBeGreaterThan(50);
  });

  it('a restaurant worker gains no energy from the word', () => {
    const n = { hunger: 50, energy: 50, social: 50, fun: 50 };
    updateNeeds(n, { status: 'acting', activity: 'work at the restaurant', location: null }, 60, decay);
    expect(n.energy).toBeCloseTo(50 - decay.energy);
  });
});

describe('cognition ADDRESSES agrees with the sim restore words', () => {
  const corpus = [
    'teach a class',
    'work at the restaurant',
    'get ready for work',
    'walk in the forest',
    'restock the shelves',
    'shop for food',
    'have lunch',
    'have tea',
    'try the pastries',
    'read a book',
    'take a nap',
    'rest at home',
    'relax at home',
    'chat with neighbours',
    'the celebration on the square',
    'celebrate the harvest',
    'exploring the woods',
    'sing a song',
    'sort the single socks',
    'play games',
    'fishing at the pond',
    'mind the store',
    'bake bread',
  ];
  const block = (activity: string): PlanBlock => ({ start: 600, end: 720, locationId: 'square', activity });
  const overridden = (need: NeedKey, activity: string) => {
    const needs = { hunger: 80, energy: 80, social: 80, fun: 80 } as Needs;
    needs[need] = 5;
    return needOverride(needs, block(activity), locations, 'house_01', 600, () => false) !== null;
  };

  it.each(NEED_KEYS)('%s: the block counts as fixing the need exactly when the sim refills it', (need) => {
    for (const activity of corpus)
      expect({ activity, fixes: !overridden(need, activity) }).toEqual({
        activity,
        fixes: addresses(need, activity, null),
      });
  });
});

describe('every override activity refills its own need', () => {
  const at = (id: string) => loc(id);
  it.each([
    ['energy', 'take a nap', 'house_01'],
    ['energy', 'take a nap at home', 'house_01'],
    ['hunger', 'grab a bite to eat', 'bakery'],
    ['hunger', 'grab a bite at the café', 'bakery'],
    ['hunger', 'grab a bite at the burger joint', 'burger_joint'],
    ['hunger', 'grab a bite to eat at the bakery', 'bakery'],
    ['hunger', 'grab an ice cream snack', 'square'],
    ['hunger', 'eat a snack at home', 'house_01'],
    ['social', 'look for someone to chat with', 'square'],
    ['fun', 'stroll and play in the park', 'park'],
  ] as const)('%s: "%s"', (need, activity, where) => {
    expect(addresses(need, activity, at(where))).toBe(true);
    const n = { hunger: 15, energy: 15, social: 15, fun: 15 };
    updateNeeds(n, { status: 'acting', activity, location: at(where) }, 60, decay);
    expect(n[need]).toBeGreaterThan(15);
  });

  it('bake-off still counts for social and fun', () => {
    expect(addresses('social', 'the great bake-off', null)).toBe(true);
    expect(addresses('fun', 'the great bake-off', null)).toBe(true);
  });
});

describe('job titles are not activities', () => {
  // A work block named after the job ("Working as Retired teacher") refills nothing by its title;
  // only explicit social or fun activity words do.
  it.each([
    ['social', 'Working as Retired teacher'],
    ['hunger', 'Working as Retired teacher'],
    ['fun', 'Working as Storyteller'],
    ['social', 'Working as Storyteller'],
  ] as const)('%s is not refilled by "%s"', (need, activity) => {
    expect(addresses(need, activity, null)).toBe(false);
  });

  it('a retired teacher at work and a storyteller at work only lose needs', () => {
    for (const activity of ['Working as Retired teacher', 'Working as Storyteller']) {
      const n = { hunger: 50, energy: 50, social: 50, fun: 50 };
      updateNeeds(n, { status: 'acting', activity, location: null }, 60, decay);
      expect({ activity, ...n }).toEqual({
        activity,
        hunger: 50 - decay.hunger,
        energy: 50 - decay.energy,
        social: 50 - decay.social,
        fun: 50 - decay.fun,
      });
    }
  });

  it('the explicit activities still count', () => {
    expect(addresses('social', 'teach a class', null)).toBe(true);
    expect(addresses('fun', 'tell a story', null)).toBe(true);
  });
});
