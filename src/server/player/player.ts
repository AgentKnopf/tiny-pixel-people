import { noteAuthorLabel } from '../cognition/prompts/common.ts';
import type { LearnedFact } from '../cognition/types.ts';
import type { RainSwap } from '../persistence/types.ts';
import type { AnimalChange } from '../sim/types.ts';
import { cleanText } from '../net/influence-text.ts';
import { SAY_MAX_LENGTH, type ClientMessage, type ServerMessage } from '../../shared/protocol.ts';
import type { InfluenceId } from '../../shared/influence.ts';
import { parseClock } from '../../shared/time.ts';
import {
  PLAYER_HOME_ID,
  PLAYER_ID,
  type DoorNote,
  type EventId,
  type FoodStock,
  type GameMinutes,
  type GroundItem,
  type HotelState,
  type HouseVisit,
  type KeepEntry,
  type Letter,
  type LetterId,
  type Notice,
  type Provenance,
  type ItemId,
  type LocationId,
  type Memory,
  type PlanBlock,
  type PlayerState,
  type Point,
  type Rumor,
  type VillageEvent,
  type VillagerId,
  type VillagerProfile,
  type VillagerState,
  type VisitorInfo,
  type Weather,
  type WorldEvent,
} from '../../shared/types.ts';
import { loadCatalogs, type WorldCatalogs } from './catalog.ts';
import { Ctx, type PlayerWorldConfig } from './context.ts';
import { DecorController } from './decor.ts';
import { Economy } from './economy.ts';
import { Farm, isOpen, nearLocation } from './farm-economy.ts';
import { Hotel } from './hotel.ts';
import {
  eventInfluence,
  rumourInfluence,
  weatherInfluence,
  type EventDraft,
  type EventInfluence,
  type InfluenceRegistry,
  type RumourInfluence,
} from './influence.ts';
import { HouseVisits } from './house-visits.ts';
import { PostOffice } from './post-office.ts';
import { distance, isWalkable, stepAlong, tileOf, walkableNeighbours } from './geometry.ts';
import type { PlayerHost } from './host.ts';
import { addToBackpack, countOf, ItemField, removeFromBackpack } from './inventory.ts';
import { PetController } from './pet.ts';
import { Rumors } from './rumors.ts';
import { Strangers } from './strangers.ts';
import type { CommandResult, PlayerService } from './types.ts';
import { Visitors } from './visitors.ts';
import { WeatherController } from './weather.ts';
import { WorldEventLog } from './world-event-log.ts';
import { WorldEvents } from './world-events.ts';

export const PLAYER_TILES_PER_MINUTE = 2;
/** The player walks up to a villager first when farther than this (tiles). */
export const TALK_DISTANCE = 1.5;
export const PET_NAME_MAX = 24;

/** The part of a save / snapshot owned by WP8. */
export interface PlayerWorldSave {
  player: PlayerState;
  rumors: Rumor[];
  weather: Weather;
  items: GroundItem[];
  worldEvents: WorldEvent[];
  /** Transient profiles: v1 strangers and train visitors (`visitor: true`). */
  strangers: VillagerProfile[];
  // v2
  stock: FoodStock;
  /** null in a migrated v1 save: the hotel is built from config. */
  hotel: HotelState | null;
  visitors: VisitorInfo[];
  houseVisits: HouseVisit[];
  letters: Letter[];
  notices: Notice[];
  keep: KeepEntry[];
  /** Absent in older saves. */
  rainSwaps?: RainSwap[];
}

/** Snapshot part owned by WP8: the save minus transient profiles, rain swaps and the Keep (fetched with keep.open). */
export type PlayerWorldSnapshot = Omit<PlayerWorldSave, 'strangers' | 'keep' | 'rainSwaps'> & {
  keepSize: number;
};

export interface CreatePlayerWorldOptions {
  host: PlayerHost;
  config: PlayerWorldConfig;
  /** Default: loaded from ./data. */
  catalogs?: WorldCatalogs;
  restore?: Partial<PlayerWorldSave>;
}

type PlayerCommand = Extract<
  ClientMessage,
  {
    type:
      | `player.${string}`
      | 'world.trigger'
      | 'decor.toggle'
      | 'pet.command'
      | 'letter.send'
      | 'letter.read'
      | 'notice.post'
      | 'keep.open';
  }
>;

const HANDLED = new Set<string>([
  'player.move',
  'player.say',
  'player.rumor',
  'player.pairTalk',
  'player.gift',
  'world.trigger',
  'decor.toggle',
  'pet.command',
  'player.buy',
  'player.ride',
  'player.enter',
  'player.exit',
  'letter.send',
  'letter.read',
  'notice.post',
  'keep.open',
]);

/**
 * WP8 facade: player avatar, gold, backpack, pet, decorating, rumors, weather and world events.
 * The engine calls `update(dt)` every sim step, routes commands through `handleCommand`, forwards
 * the cognition hooks (`onLearned`, `onTaskCompleted`, `onNoteRead`, `onDebugInject`) and puts
 * `snapshot()` into hello/state and `serialize()` into the save.
 */
export class PlayerWorld implements PlayerService {
  readonly ctx: Ctx;
  readonly rumors: Rumors;
  readonly events: WorldEvents;
  readonly weatherCtl: WeatherController;
  readonly items: ItemField;
  readonly strangers: Strangers;
  readonly economy: Economy;
  readonly decor: DecorController;
  readonly pet: PetController;
  readonly farm: Farm;
  readonly hotel: Hotel;
  readonly visitors: Visitors;
  readonly houseVisits: HouseVisits;
  readonly post: PostOffice;
  private readonly log: WorldEventLog;
  private readonly player: PlayerState;
  private rumourInfluence?: RumourInfluence;
  private eventInfluence?: EventInfluence;
  /** Influence events by event id, for as long as the influence log keeps them (internal). */
  private readonly eventSources = new Map<EventId, InfluenceId>();

  constructor(opts: CreatePlayerWorldOptions) {
    const { host, config, restore = {} } = opts;
    this.ctx = new Ctx(host, config, opts.catalogs ?? loadCatalogs());
    this.ctx.continueIdsAfter(restore);
    this.player = restore.player ? structuredClone(restore.player) : this.initialPlayer();
    this.log = new WorldEventLog(this.ctx, restore.worldEvents);
    this.rumors = new Rumors(this.ctx, restore.rumors, (rumor, hop, source) => {
      const fromInfluenceId = source?.influenceId ?? this.influenceSource({ originId: rumor.originMemoryId });
      const tag = fromInfluenceId !== undefined ? { fromInfluenceId } : {};
      this.post.log(
        hop
          ? { kind: 'rumor', rumor, hop, ...tag }
          : {
              kind: 'rumor',
              rumor,
              ...(source?.authorLabel !== undefined ? { authorLabel: source.authorLabel } : {}),
              ...tag,
            },
        this.ctx.host.now(),
      );
    });
    this.post = new PostOffice(
      this.ctx,
      this.player,
      {
        caw: () => this.ctx.host.caw?.('letter'),
        influenceOf: (event) =>
          event.kind === 'note'
            ? this.influenceSource({ noteId: event.note.id })
            : event.kind === 'notice'
              ? this.influenceSource({ ...(event.notice.eventId ? { eventId: event.notice.eventId } : {}) })
              : event.kind === 'rumor'
                ? event.fromInfluenceId
                : undefined,
      },
      { letters: restore.letters, notices: restore.notices, keep: restore.keep },
    );
    this.weatherCtl = new WeatherController(this.ctx, this.log, restore.weather, restore.rainSwaps);
    this.items = new ItemField(this.ctx, restore.items);
    const transients = restore.strangers ?? [];
    this.strangers = new Strangers(
      this.ctx,
      this.log,
      transients.filter((p) => !p.visitor),
    );
    this.events = new WorldEvents(this.ctx, this.log, this.weatherCtl, this.strangers);
    this.economy = new Economy(this.ctx, this.player);
    this.farm = new Farm(this.ctx, this.player, (d, why) => this.economy.addGold(d, why), restore.stock);
    this.hotel = new Hotel(Math.max(this.ctx.hotel.rooms, this.ctx.visitors.max), restore.hotel);
    this.visitors = new Visitors(
      this.ctx,
      this.hotel,
      {
        updated: (visitor) => {
          this.ctx.emit({ type: 'visitor.updated', visitor: structuredClone(visitor) });
          this.ctx.emit({ type: 'hotel.updated', hotel: structuredClone(this.hotel.state()) });
        },
      },
      { infos: restore.visitors, profiles: transients.filter((p) => p.visitor) },
    );
    this.houseVisits = new HouseVisits(
      this.ctx,
      this.player,
      {
        playerChanged: () => this.broadcastPlayer(),
        greeted: (_visit, villagerId, text) =>
          this.ctx.emit({
            type: 'conversation.message',
            conversationId: playerConversationId(villagerId),
            speakerId: villagerId,
            listenerId: PLAYER_ID,
            text,
            time: this.ctx.host.now(),
          }),
      },
      restore.houseVisits,
    );
    this.decor = new DecorController(this.ctx, this.player, (d, why) => this.economy.addGold(d, why));
    this.pet = new PetController(this.ctx);
  }

  get state(): Readonly<PlayerState> {
    return this.player;
  }

  get weather(): Readonly<Weather> {
    return this.weatherCtl.weather;
  }

  /**
   * Register the influence endpoints this world owns (weather, rumour, event). Call after
   * construction so `resume` finds the restored weather, rumours and events (spec v2 influence
   * §4.1, §4.3, §4.5).
   */
  registerInfluence(registry: InfluenceRegistry): void {
    this.rumourInfluence = rumourInfluence({
      now: () => this.ctx.host.now(),
      villager: (id) => this.ctx.villager(id),
      profile: (id) => this.ctx.host.profile(id),
      nameOf: (id) => this.ctx.nameOf(id),
      tell: (to, text, label, influenceId) => this.tellInfluenceRumour(to, text, label, influenceId),
      update: (id, update) => registry.updateOutcomes('rumour', id, update),
    });
    registry.register('rumour', this.rumourInfluence.handler);
    registry.register(
      'weather',
      weatherInfluence(
        this.weatherCtl,
        () => this.ctx.host.now(),
        (id, update) => registry.updateOutcomes('weather', id, update),
      ),
    );
    this.eventInfluence = eventInfluence({
      now: () => this.ctx.host.now(),
      location: (id) => this.ctx.location(id),
      zoo: () => ({ open: parseClock(this.ctx.zoo.openTime), close: parseClock(this.ctx.zoo.closeTime) }),
      villagers: () =>
        this.ctx.host.villagers().flatMap((state) => {
          const profile = this.ctx.host.profile(state.id);
          return profile ? [{ state, profile }] : [];
        }),
      events: () => this.ctx.host.villageEvents(),
      playerName: () => this.player.name,
      board: () =>
        this.ctx.post.enabled ? { notices: this.post.notices().length, max: this.ctx.post.maxNotices } : null,
      queueRoom: () => {
        const q = this.ctx.host.llm;
        return q?.maxQueued === undefined ? null : q.maxQueued - q.stats().queued;
      },
      host: (draft, influenceId) => this.hostInfluenceEvent(draft, influenceId),
      restored: (eventId, influenceId) => this.eventSources.set(eventId, influenceId),
      update: (id, update) => registry.updateOutcomes('event', id, update),
    });
    registry.register('event', this.eventInfluence.handler);
  }

  private hostInfluenceEvent(draft: EventDraft, influenceId: InfluenceId): string {
    const now = this.ctx.host.now();
    const event: VillageEvent = {
      id: this.ctx.id('event'),
      ...draft,
      accepted: [],
      declined: [],
      attendees: [],
      status: 'scheduled',
    };
    this.eventSources.set(event.id, influenceId);
    this.ctx.host.addVillageEvent(event);
    this.post.postEventNotice(event, now);
    return event.id;
  }

  // ---------- engine loop ----------

  /** Advance by `dt` game minutes. Synchronous and cheap. */
  update(dt: number): void {
    const walked = this.movePlayer(dt);
    let changed = walked.length > 0;
    changed = this.collectItems(walked) || changed;
    changed = this.pet.update(dt, this.player) || changed;
    if (changed) this.broadcastPlayer();
    this.items.update();
    this.weatherCtl.update();
    this.log.update();
    this.economy.update(dt);
    this.decor.update();
    const now = this.ctx.host.now();
    if (this.farm.update(now)) this.broadcastStock();
    this.visitors.update(now);
    if (this.houseVisits.update(dt, now)) this.broadcastPlayer();
    this.post.update(now);
    this.eventInfluence?.sync();
    for (const letter of this.post.readAtHome(now)) this.ctx.host.letterRead?.(letter.to, letter);
  }

  /** Handles player.*, world.trigger, decor.toggle and pet.command; null for anything else. */
  handleCommand(cmd: ClientMessage): ServerMessage[] | null {
    if (!HANDLED.has(cmd.type)) return null;
    if (cmd.type === 'keep.open') return this.openKeep(cmd);
    let res: CommandResult;
    try {
      res = this.run(cmd as PlayerCommand);
    } catch (err) {
      res = { ok: false, reason: (err as Error).message };
    }
    if (res.ok) return [];
    return [{ type: 'error', message: res.reason, ...(cmd.requestId ? { requestId: cmd.requestId } : {}) }];
  }

  private run(cmd: PlayerCommand): CommandResult {
    switch (cmd.type) {
      case 'player.move':
        return this.moveTo(cmd.to);
      case 'player.say':
        return this.say(cmd.villagerId, cmd.text, cmd.mode);
      case 'player.rumor':
        return this.tellRumor(cmd.villagerId, cmd.text);
      case 'player.pairTalk':
        return this.pairTalk(cmd.aId, cmd.bId);
      case 'player.gift':
        return this.gift(cmd.villagerId, cmd.itemId);
      case 'world.trigger':
        return this.events.trigger(cmd.kind, cmd.villagerId ? { villagerId: cmd.villagerId } : {});
      case 'decor.toggle':
        return this.toggleDecoration(cmd.itemId);
      case 'pet.command':
        return this.petCommand(cmd.action, cmd.name);
      case 'player.buy':
        return this.buy(cmd.locationId, cmd.itemId);
      case 'player.ride':
        return this.ride(cmd.locationId);
      case 'player.enter':
        return this.houseVisits.enter(cmd.locationId, this.ctx.host.now());
      case 'player.exit':
        return this.houseVisits.exit(this.ctx.host.now());
      case 'letter.send':
        return this.post.playerSend(cmd.to, cmd.text, this.ctx.host.now());
      case 'letter.read':
        return this.post.playerRead(cmd.letterId, this.ctx.host.now());
      case 'notice.post':
        return this.post.playerNotice(cmd.text, this.ctx.host.now());
      case 'keep.open':
        return { ok: false, reason: 'unreachable' };
    }
  }

  private openKeep(cmd: Extract<ClientMessage, { type: 'keep.open' }>): ServerMessage[] {
    const opts = {
      ...(cmd.query !== undefined ? { query: cmd.query } : {}),
      ...(cmd.kind !== undefined ? { kind: cmd.kind } : {}),
      ...(cmd.offset !== undefined ? { offset: cmd.offset } : {}),
      ...(cmd.limit !== undefined ? { limit: cmd.limit } : {}),
    };
    const res = this.post.open(opts);
    const requestId = cmd.requestId ? { requestId: cmd.requestId } : {};
    if (!res.ok) return [{ type: 'error', message: res.reason, ...requestId }];
    return [{ type: 'keep.data', entries: res.entries, total: res.total, offset: res.offset, ...requestId }];
  }

  // ---------- cognition / engine hooks ----------

  /**
   * The influence a note, event, notice or rumour origin came from; undefined for anything a
   * villager or the player made. Internal provenance: never shown to the observer or a prompt.
   */
  influenceSource(ref: {
    noteId?: string;
    eventId?: string;
    noticeId?: string;
    originId?: string;
  }): string | undefined {
    const note = (id: string) => this.ctx.host.influenceOfNote?.(id);
    if (ref.noteId) {
      const id = note(ref.noteId);
      if (id) return id;
    }
    if (ref.eventId) {
      const id = this.eventSources.get(ref.eventId);
      if (id) return id;
    }
    if (ref.noticeId) {
      const eventId = this.post.notices().find((n) => n.id === ref.noticeId)?.eventId;
      const id = eventId ? this.eventSources.get(eventId) : undefined;
      if (id) return id;
    }
    if (ref.originId) {
      // A note-read rumour's origin is the note id (or `note_<id>` without the owner's memory).
      return (
        this.rumourInfluence?.influenceOf(ref.originId) ??
        note(ref.originId) ??
        (ref.originId.startsWith('note_') ? note(ref.originId.slice(5)) : undefined)
      );
    }
    return undefined;
  }

  /** `MindWorld.recordLearned`: a fact passed between villagers; adds a rumor hop if it is tracked. */
  onLearned(fact: LearnedFact): Rumor | null {
    const rumor = this.rumors.recordLearned(fact);
    if (rumor) this.rumourInfluence?.spread(fact);
    return rumor;
  }

  /** `MindWorld.taskCompleted`: pay `economy.taskReward` once per task. */
  onTaskCompleted(villagerId: VillagerId, taskId: string, block: PlanBlock): void {
    this.economy.onTaskCompleted(villagerId, taskId, block);
  }

  /** The owner read a door note; `originId` is the note memory's originId. Starts a rumor. */
  onNoteRead(note: DoorNote, originId: string): Rumor {
    const label = noteAuthorLabel(note);
    const influenceId = this.influenceSource({ noteId: note.id });
    return this.rumors.start(note.text, note.authorId, originId, this.ctx.host.now(), [note.ownerId], {
      ...(label !== null ? { authorLabel: label } : {}),
      ...(influenceId ? { influenceId } : {}),
    });
  }

  /** `debug.inject` gave a villager a fact; track it as a rumor. */
  onDebugInject(villagerId: VillagerId, text: string, originId: string): Rumor {
    return this.rumors.start(text, PLAYER_ID, originId, this.ctx.host.now(), [villagerId]);
  }

  /** Optional: auto-track important `heard` memories as villager-started rumors. */
  onMemoryAdded(memory: Memory): Rumor | null {
    return this.rumors.considerMemory(memory);
  }

  // ---------- v2 engine hooks (spec v2 §3.4, §5) ----------

  /** AnimalSim step result: products and butcher yields become stock (AnimalSim sends the toasts). */
  onAnimalChange(change: AnimalChange): void {
    const res = this.farm.onAnimalChange(change, this.ctx.host.now());
    if (res.changed) this.broadcastStock();
  }

  /**
   * A villager eats or buys at a food venue. Returns whether the item came from stock; a burger
   * that is sold out becomes a veggie burger, so villagers never wait (needs are the engine's job).
   */
  consumeFood(venueId: LocationId, itemId: ItemId): boolean {
    const fromStock = this.farm.take(venueId, itemId);
    if (fromStock && !venueId.startsWith('ice_cream_truck')) this.broadcastStock();
    return fromStock;
  }

  /** The train reached `boarding`: profiles for the engine to spawn on the platform. */
  onTrainArrived(now: GameMinutes): VillagerProfile[] {
    const arriving = this.visitors.onTrainArrived(now);
    if (arriving.length > 0) {
      const names = arriving.map((p) => p.name);
      this.ctx.toast(
        '🚂',
        `${names.join(' and ')} arrived by train${arriving.length === 1 ? '' : ' to stay at the hotel'}`,
      );
    }
    return arriving;
  }

  /** The train is leaving: ids of visitors that board now (the engine removes them). */
  onTrainDeparting(now: GameMinutes, onPlatform: readonly VillagerId[]): VillagerId[] {
    const names = new Map(onPlatform.map((id) => [id, this.ctx.nameOf(id)]));
    const boarding = this.visitors.onTrainDeparting(now, onPlatform);
    if (boarding.length > 0) {
      const who = boarding.map((id) => names.get(id) ?? this.ctx.nameOf(id));
      this.ctx.toast('👋', `${who.join(' and ')} left on the train`);
    }
    return boarding;
  }

  // ---------- v2 post office and house hooks (spec v2 §6, §8) ----------

  /** `MindWorld.upsertNote`: every door note created, read or replied to goes into the Keep. */
  onNoteChanged(note: DoorNote): KeepEntry {
    return this.post.log({ kind: 'note', note }, this.ctx.host.now());
  }

  /** `MindWorld.sendLetter` (letter.reply / letter.write): posted now, delivered at the next round. */
  postLetter(
    from: VillagerId,
    to: VillagerId,
    text: string,
    opts: { replyTo?: LetterId; source?: Provenance } = {},
  ): Letter | null {
    const res = this.post.sendLetter(from, to, text, this.ctx.host.now(), opts);
    return 'id' in res ? res : null;
  }

  /** Optional engine call when an owner arrives home or wakes (the service also watches each step). */
  onOwnerHome(villagerId: VillagerId): HouseVisit[] {
    return this.houseVisits.onOwnerHome(villagerId, this.ctx.host.now());
  }

  /** Mailbox placed: villagers may leave notes for the player (spec §7.16 stretch). */
  mailboxPlaced(): boolean {
    return this.player.placedDecorations.includes('mailbox');
  }

  // ---------- snapshot / save ----------

  snapshot(): PlayerWorldSnapshot {
    const s = this.serialize();
    return {
      player: s.player,
      rumors: s.rumors,
      weather: s.weather,
      items: s.items,
      worldEvents: s.worldEvents,
      stock: s.stock,
      hotel: s.hotel,
      visitors: s.visitors,
      houseVisits: s.houseVisits,
      letters: s.letters,
      notices: s.notices,
      keepSize: s.keep.length,
    };
  }

  serialize(): PlayerWorldSave {
    return structuredClone({
      player: this.player,
      rumors: [...this.rumors.all()],
      weather: this.weatherCtl.weather,
      items: this.items.items,
      worldEvents: this.log.events,
      strangers: [...this.strangers.profiles, ...this.visitors.profiles.values()],
      stock: this.farm.stock(),
      hotel: this.hotel.state(),
      visitors: [...this.visitors.visitors()],
      houseVisits: [...this.houseVisits.visits()],
      ...this.post.serialize(),
      ...(this.weatherCtl.savedSwaps().length > 0 ? { rainSwaps: this.weatherCtl.savedSwaps() } : {}),
    });
  }

  // ---------- PlayerService ----------

  addGold(amount: number, reason: string): void {
    this.economy.addGold(amount, reason);
  }

  /** Pick up a ground item by its GroundItem id (normally automatic when the avatar walks onto it). */
  pickup(groundItemId: string): void {
    const item = this.items.take(groundItemId);
    if (!item) return;
    this.receive(item);
    this.items.broadcast();
    this.broadcastPlayer();
  }

  gift(villagerId: VillagerId, itemId: string): CommandResult {
    const v = this.awakeVillager(villagerId);
    if (!v.ok) return v;
    const def = this.items.def(itemId);
    if (!def) return { ok: false, reason: `Unknown item "${itemId}"` };
    if (countOf(this.player.inventory, itemId) < 1)
      return { ok: false, reason: `You have no ${def.name} to give` };
    removeFromBackpack(this.player, itemId);
    const profile = this.ctx.host.profile(villagerId);
    const liked = isLiked(profile?.likes ?? [], def.id, def.name);
    const name = this.player.name;
    this.ctx.host.addMemory(villagerId, {
      at: this.ctx.host.now(),
      kind: 'event',
      text: `${name} gave me a ${def.name.toLowerCase()} ${def.emoji}${liked ? ', one of my favourite things' : ''}`,
      importance: 5,
    });
    this.ctx.host.adjustAffinity(villagerId, PLAYER_ID, liked ? 2 : 1);
    this.approach(v.villager);
    this.ctx.host.requestPlayerReply({
      villagerId,
      text: `${name} gave you a ${def.name.toLowerCase()} ${def.emoji}`,
      mode: 'gift',
      itemId,
      liked,
      conversationId: playerConversationId(villagerId),
      mailboxPlaced: this.mailboxPlaced(),
    });
    this.ctx.toast('🎁', `You gave ${this.ctx.nameOf(villagerId)} a ${def.name.toLowerCase()}`);
    this.broadcastPlayer();
    return { ok: true };
  }

  toggleDecoration(itemId: string): CommandResult {
    return this.decor.toggle(itemId);
  }

  // ---------- commands ----------

  private moveTo(to: Point): CommandResult {
    if (this.player.inside) return this.houseVisits.moveInside(to);
    const map = this.ctx.host.map;
    if (!to || !Number.isFinite(to.x) || !Number.isFinite(to.y))
      return { ok: false, reason: 'Invalid target' };
    const target = tileOf(to);
    if (!isWalkable(map, target)) return { ok: false, reason: "You can't walk there" };
    const from = tileOf(this.player.pos);
    if (from.x === target.x && from.y === target.y) {
      this.player.path = [];
      return { ok: true };
    }
    const path = this.ctx.host.findPath(from, target);
    if (!path) return { ok: false, reason: "You can't get there from here" };
    this.player.path = path;
    this.broadcastPlayer();
    return { ok: true };
  }

  private say(villagerId: VillagerId, raw: string, mode: 'say' | 'ask'): CommandResult {
    const v = this.awakeVillager(villagerId);
    if (!v.ok) return v;
    const text = cleanSaid(raw);
    if (!text.ok) return text;
    if (mode !== 'say' && mode !== 'ask') return { ok: false, reason: `Unknown mode "${String(mode)}"` };
    this.approach(v.villager);
    const conversationId = playerConversationId(villagerId);
    this.ctx.emit({
      type: 'conversation.message',
      conversationId,
      speakerId: PLAYER_ID,
      listenerId: villagerId,
      text: text.value,
      time: this.ctx.host.now(),
    });
    this.ctx.host.requestPlayerReply({
      villagerId,
      text: text.value,
      mode,
      conversationId,
      mailboxPlaced: this.mailboxPlaced(),
    });
    return { ok: true };
  }

  private tellRumor(villagerId: VillagerId, raw: string): CommandResult {
    const v = this.awakeVillager(villagerId);
    if (!v.ok) return v;
    const text = cleanSaid(raw);
    if (!text.ok) return text;
    const now = this.ctx.host.now();
    const originId = this.ctx.id('fact');
    this.approach(v.villager);
    this.ctx.emit({
      type: 'conversation.message',
      conversationId: playerConversationId(villagerId),
      speakerId: PLAYER_ID,
      listenerId: villagerId,
      text: text.value,
      time: now,
    });
    this.ctx.host.addMemory(villagerId, {
      at: now,
      kind: 'heard',
      text: `${this.player.name} told me: ${text.value}`,
      importance: 7,
      meta: { heardFrom: PLAYER_ID, originId },
    });
    this.rumors.start(text.value, PLAYER_ID, originId, now, [villagerId]);
    this.ctx.toast('🗣', `You whispered a rumor to ${this.ctx.nameOf(villagerId)}`);
    return { ok: true };
  }

  /** An influence rumour: like `tellRumor`, but from `label`, with no walk, speech or toast. */
  private tellInfluenceRumour(to: VillagerId, text: string, label: string, influenceId: string): string {
    const now = this.ctx.host.now();
    const originId = this.ctx.id('fact');
    // Tracked before the memory exists, so nothing can start it as a rumour by `to` instead.
    this.rumors.start(text, PLAYER_ID, originId, now, [to], { authorLabel: label, influenceId });
    this.ctx.host.addMemory(to, {
      at: now,
      kind: 'heard',
      text: `${label} told me: ${text}`,
      importance: 7,
      meta: { originId, influenceId },
    });
    return originId;
  }

  private buy(locationId: LocationId, itemId: ItemId): CommandResult {
    const res = this.farm.buy(locationId, itemId, this.ctx.host.now());
    if (res.ok) {
      if (!locationId.startsWith('ice_cream_truck')) this.broadcastStock();
      this.broadcastPlayer();
    }
    return res;
  }

  private ride(locationId: LocationId): CommandResult {
    const loc = this.ctx.location(locationId);
    if (!loc?.ride) return { ok: false, reason: `"${locationId}" is not a ride` };
    if (!isOpen(loc, this.ctx.host.now(), this.ctx.zoo))
      return { ok: false, reason: `The ${loc.name} is closed right now` };
    if (!nearLocation(loc, this.player.pos)) return { ok: false, reason: `Walk to the ${loc.name} first` };
    const cost = loc.ride.playerCost;
    if (this.player.gold < cost) return { ok: false, reason: `A ride costs ${cost} gold` };
    const join = this.ctx.host.joinRide;
    if (!join) return { ok: false, reason: 'The rides are not running yet' };
    const res = join.call(this.ctx.host, locationId);
    if (!res.ok) return res;
    this.economy.addGold(-cost, `ride on the ${loc.name}`);
    this.ctx.toast('🎢', `You joined the queue for the ${loc.name} (${cost} gold)`);
    return { ok: true };
  }

  private pairTalk(aId: VillagerId, bId: VillagerId): CommandResult {
    if (aId === bId) return { ok: false, reason: 'Pick two different villagers' };
    for (const id of [aId, bId])
      if (!this.ctx.villager(id)) return { ok: false, reason: `Unknown villager "${id}"` };
    return this.ctx.host.startConversation(aId, bId);
  }

  private petCommand(action: 'follow' | 'stay' | 'pet' | 'rename', name?: string): CommandResult {
    const pet = this.player.pet;
    switch (action) {
      case 'follow':
      case 'stay':
        pet.mode = action;
        this.ctx.toast('🐾', action === 'follow' ? `${pet.name} follows you` : `${pet.name} stays put`);
        break;
      case 'pet':
        this.ctx.toast('❤', `You pet ${pet.name}`);
        this.ctx.log(`${this.player.name} pet ${pet.name}`);
        return { ok: true };
      case 'rename': {
        const res = cleanText(name, PET_NAME_MAX);
        if (!res.ok) return { ok: false, reason: `Pet names need 1–${PET_NAME_MAX} characters` };
        const n = res.text;
        pet.name = n;
        this.ctx.toast('🐾', `Your pet is now called ${n}`);
        break;
      }
      default:
        return { ok: false, reason: `Unknown pet action "${String(action)}"` };
    }
    this.broadcastPlayer();
    return { ok: true };
  }

  // ---------- helpers ----------

  /** Returns the tiles reached this step (waypoints passed, then the current tile). */
  private movePlayer(dt: number): Point[] {
    if (this.player.path.length === 0) return [];
    const before = tileOf(this.player.pos);
    const step = stepAlong(this.player.pos, this.player.path, PLAYER_TILES_PER_MINUTE * dt);
    const passed = this.player.path.slice(0, this.player.path.length - step.path.length);
    this.player.pos = step.pos;
    this.player.path = step.path;
    if (step.facing) this.player.facing = step.facing;
    const after = tileOf(this.player.pos);
    const moved = after.x !== before.x || after.y !== before.y || step.path.length === 0;
    return moved ? [...passed, after] : [];
  }

  /** At high speed one step can cross several tiles, so check every tile walked over. */
  private collectItems(tiles: readonly Point[]): boolean {
    const taken = tiles.flatMap((t) => this.items.takeAt(t));
    if (taken.length === 0) return false;
    for (const item of taken) this.receive(item);
    this.items.broadcast();
    return true;
  }

  private receive(item: GroundItem): void {
    addToBackpack(this.player, item.itemId);
    const def = this.items.def(item.itemId);
    this.ctx.toast(def?.emoji ?? '🎒', `Picked up ${def ? def.name.toLowerCase() : item.itemId}`);
  }

  /** Walk next to a villager if the player is not already close. */
  private approach(v: VillagerState): void {
    if (distance(this.player.pos, v.pos) <= TALK_DISTANCE) return;
    const [goal] = walkableNeighbours(this.ctx.host.map, v.pos, this.player.pos);
    if (!goal) return;
    const path = this.ctx.host.findPath(tileOf(this.player.pos), goal);
    if (path) {
      this.player.path = path;
      this.broadcastPlayer();
    }
  }

  private awakeVillager(
    id: VillagerId,
  ): { ok: true; villager: VillagerState } | { ok: false; reason: string } {
    const villager = this.ctx.villager(id);
    if (!villager) return { ok: false, reason: `Unknown villager "${id}"` };
    if (villager.status === 'sleeping') return { ok: false, reason: `${this.ctx.nameOf(id)} is asleep` };
    return { ok: true, villager };
  }

  private broadcastStock(): void {
    this.ctx.emit({ type: 'stock.updated', stock: structuredClone(this.farm.stock()) });
  }

  private broadcastPlayer(): void {
    this.ctx.emit({ type: 'player.updated', player: structuredClone(this.player) });
  }

  private initialPlayer(): PlayerState {
    const home = this.ctx.location(PLAYER_HOME_ID);
    const map = this.ctx.host.map;
    const start = home?.entry ?? { x: Math.floor(map.width / 2), y: Math.floor(map.height / 2) };
    const [petSpot] = walkableNeighbours(map, start, start);
    const { name, petName, petSpecies } = this.ctx.cfg.player;
    return {
      id: PLAYER_ID,
      name,
      pos: { ...start },
      facing: 'down',
      path: [],
      homeId: PLAYER_HOME_ID,
      gold: this.ctx.cfg.economy.startGold,
      inventory: [],
      ownedDecorations: [],
      placedDecorations: [],
      pet: {
        name: petName,
        species: petSpecies,
        pos: petSpot ?? { ...start },
        facing: 'down',
        mode: 'follow',
      },
    };
  }
}

export function createPlayerWorld(opts: CreatePlayerWorldOptions): PlayerWorld {
  return new PlayerWorld(opts);
}

/** Stable conversation id for player ↔ villager chat bubbles. */
export function playerConversationId(villagerId: VillagerId): string {
  return `player:${villagerId}`;
}

/** A gift is liked when a `likes` entry names the item id or appears in its name. */
export function isLiked(likes: readonly string[], itemId: string, itemName: string): boolean {
  const name = itemName.toLowerCase();
  return likes.some((l) => {
    const k = l.toLowerCase().trim();
    return k.length > 0 && (k === itemId.toLowerCase() || name.includes(k));
  });
}

function cleanSaid(raw: unknown): { ok: true; value: string } | { ok: false; reason: string } {
  const res = cleanText(raw, SAY_MAX_LENGTH);
  if (res.ok) return { ok: true, value: res.text };
  return {
    ok: false,
    reason: res.reason === 'too_long' ? `Keep it under ${SAY_MAX_LENGTH} characters` : 'Say something first',
  };
}
