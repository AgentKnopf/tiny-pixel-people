// @vitest-environment happy-dom
/** TASK-29 (I9): letters keep their paragraphs on screen, as text, in all four places and the Keep. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ClientMessage, HelloMessage } from '../../../src/shared/protocol.ts';
import { PLAYER_ID, type KeepEntry, type Letter, type Location } from '../../../src/shared/types.ts';
import { mountUi, UiStore, type UiController } from '../../../src/client/ui/index.ts';
import { makeHello } from './fixtures.ts';

const TEXT = 'Dear Mo,\n\nThanks!\nSee you';

let root: HTMLElement;
let ui: UiController;
let hello: HelloMessage;
const sent: ClientMessage[] = [];

const byTestId = (id: string) => {
  const el = root.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  if (!el) throw new Error(`missing ${id}`);
  return el;
};

const POST: Location = {
  id: 'post_office',
  name: 'Post office',
  kind: 'post',
  area: { x: 4, y: 5, w: 2, h: 2 },
  door: { x: 5, y: 6 },
  entry: { x: 5, y: 7 },
  hours: { open: '08:00', close: '18:00' },
  interiorId: 'post_office',
};

const letter = (extra: Partial<Letter>): Letter => ({
  id: 'l1',
  from: PLAYER_ID,
  to: 'ada',
  text: TEXT,
  postedAt: 9 * 60,
  status: 'posted',
  ...extra,
});

function setPlayer(extra: Partial<HelloMessage['snapshot']['player']>) {
  ui.handleMessage({ type: 'player.updated', player: { ...hello.snapshot.player, ...extra } });
}

/** The `.note-body` of every letter under `id`: the text exactly, as text nodes only. */
function bodies(id: string): HTMLElement[] {
  const list = [...byTestId(id).querySelectorAll<HTMLElement>('.letter .note-body')];
  expect(list.length).toBeGreaterThan(0);
  for (const b of list) {
    expect(b.querySelector('br')).toBeNull();
    expect([...b.childNodes].every((n) => n.nodeType === 3)).toBe(true);
  }
  return list;
}

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.reject(new Error('offline'))),
  );
  document.body.innerHTML = '<div id="ui"></div>';
  root = document.querySelector<HTMLElement>('#ui')!;
  sent.length = 0;
  ui = mountUi(root, { send: (m) => sent.push(m) }, new UiStore());
  ui.setConnectionStatus('connected');
  hello = makeHello();
  hello.map.locations.push(POST);
  ui.handleMessage(hello);
});

afterEach(() => {
  ui.destroy();
  vi.unstubAllGlobals();
});

describe('letter paragraphs (TASK-29)', () => {
  it('Letters inbox and sent show the line breaks as text', () => {
    ui.handleMessage({ type: 'letter.updated', letter: letter({ status: 'delivered', deliveredAt: 600 }) });
    ui.handleMessage({
      type: 'letter.updated',
      letter: letter({ id: 'l2', from: 'ada', to: PLAYER_ID, status: 'delivered', deliveredAt: 600 }),
    });
    byTestId('dock-letters').click();
    expect(bodies('letters-inbox').map((b) => b.textContent)).toEqual([`“${TEXT}”`]);
    byTestId('letters-tab-sent').click();
    expect(bodies('letters-sent').map((b) => b.textContent)).toEqual([`“${TEXT}”`]);
  });

  it('the mailbox and the door-note window show the line breaks as text', () => {
    ui.handleMessage({
      type: 'letter.updated',
      letter: letter({ id: 'l3', from: 'bo', to: PLAYER_ID, status: 'delivered', deliveredAt: 600 }),
    });
    ui.handleMessage({ type: 'letter.updated', letter: letter({ status: 'delivered', deliveredAt: 600 }) });
    ui.openDoorNote('player_home');
    expect(bodies('mailbox').map((b) => b.textContent)).toEqual([`“${TEXT}”`]);
    ui.openDoorNote('house_01');
    expect(bodies('door-letters').map((b) => b.textContent)).toEqual([`“${TEXT}”`]);
  });

  it('markup in a letter stays literal text', () => {
    ui.handleMessage({
      type: 'letter.updated',
      letter: letter({ id: 'l4', from: 'ada', to: PLAYER_ID, text: '<b>x</b>\n<br>', status: 'delivered' }),
    });
    byTestId('dock-letters').click();
    const [b] = bodies('letters-inbox');
    expect(b!.textContent).toBe('“<b>x</b>\n<br>”');
    expect(b!.querySelector('b')).toBeNull();
  });

  it('the Keep shows letter and reply entries with their line breaks', () => {
    const entry = (id: string, kind: KeepEntry['kind'], text: string): KeepEntry => ({
      id,
      kind,
      at: 600,
      refId: id,
      authorId: PLAYER_ID,
      recipientId: 'ada',
      text,
    });
    setPlayer({ inside: { locationId: 'post_office', pos: { x: 1, y: 1 } } });
    ui.openKeep();
    ui.handleMessage({
      type: 'keep.data',
      entries: [
        entry('k1', 'letter', `Letter from Kim to Ada: ${TEXT}`),
        entry('k2', 'reply', 'Reply: a\nb'),
      ],
      total: 2,
      offset: 0,
    });
    const texts = [...byTestId('keep-entries').querySelectorAll<HTMLElement>('.keep-text')];
    expect(texts.map((t) => t.textContent)).toEqual([`Letter from Kim to Ada: ${TEXT}`, 'Reply: a\nb']);
    expect(root.querySelector('.keep-letter .keep-text')).not.toBeNull();
    expect(root.querySelector('.keep-reply .keep-text')).not.toBeNull();
    for (const t of texts) expect(t.querySelector('br')).toBeNull();
  });

  it('the stylesheet keeps line breaks in letter bodies and Keep entries', () => {
    const css = readFileSync(join(process.cwd(), 'src/client/styles.css'), 'utf8').replace(
      /\/\*[\s\S]*?\*\//g,
      '',
    );
    const rule = /([^{}]+)\{[^}]*white-space:\s*pre-line[^}]*\}/g;
    const selectors = [...css.matchAll(rule)].flatMap((m) => m[1]!.split(',').map((s) => s.trim()));
    expect(selectors).toContain('.note-body');
    expect(selectors).toContain('.keep-text');
  });
});
