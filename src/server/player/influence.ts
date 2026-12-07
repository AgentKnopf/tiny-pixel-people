import { isOpenFor, type Hours } from '../cognition/sanitize.ts';
import type { LearnedFact } from '../cognition/types.ts';
import type { HandlerRefusal, InfluenceHandler, InfluenceService } from '../sim/influence.ts';
import { awakeWindow, isAwakeAt } from '../sim/plan.ts';
import { isAt } from '../sim/world.ts';
import {
  INFLUENCE_EVENT_BEDTIME_MARGIN,
  INFLUENCE_EVENT_LEAD_MINUTES,
  INFLUENCE_EVENT_MINUTES,
  INFLUENCE_RAIN_HOURS,
  INFLUENCE_TEXT_MAX,
  RUMOUR_SOURCE_LABELS,
  type EventOutcomes,
  type InfluenceId,
  type RumourOutcomes,
  type WeatherOutcomes,
} from '../../shared/influence.ts';
import { dayOf, formatClock, MINUTES_PER_DAY, parseClock } from '../../shared/time.ts';
import {
  PLAYER_ID,
  type EventId,
  type GameMinutes,
  type Location,
  type LocationId,
  type MemoryId,
  type VillageEvent,
  type VillageEventStatus,
  type VillagerId,
  type VillagerProfile,
  type VillagerState,
} from '../../shared/types.ts';
import type { RainWatcher, WeatherController } from './weather.ts';

/** The part of the engine's influence service the player world's endpoint handlers use. */
export type InfluenceRegistry = Pick<InfluenceService, 'register' | 'updateOutcomes'>;

type UpdateWeather = (id: InfluenceId, update: (o: WeatherOutcomes) => void) => void;

function rainWatcher(id: InfluenceId, update: UpdateWeather): RainWatcher {
  return {
    swapped: (blocks) => update(id, (o) => (o.swaps += blocks)),
    ended: (at) => update(id, (o) => (o.endedAt = at)),
  };
}

/** `POST /api/influence/weather` (spec §4.5): rain for 1-3 game hours, or clear, via the weather controller. */
export function weatherInfluence(
  weather: WeatherController,
  now: () => number,
  update: UpdateWeather,
): InfluenceHandler<'weather'> {
  return {
    check(body) {
      if (body.weather === 'clear') {
        if (!weather.raining) return { status: 409, error: 'not_raining' };
        const at = now();
        return {
          targets: [],
          text: 'The rain was cleared',
          outcomes: { endedAt: at, swaps: 0 },
          apply: () => {
            const rainId = weather.currentRainId();
            weather.stopRain();
            return { refs: rainId ? { worldEventId: rainId } : {} };
          },
        };
      }
      const { hours } = body;
      if (!Number.isInteger(hours) || hours < INFLUENCE_RAIN_HOURS.min || hours > INFLUENCE_RAIN_HOURS.max)
        return {
          status: 422,
          error: 'invalid',
          field: 'hours',
          message: `"hours" must be a whole number from ${INFLUENCE_RAIN_HOURS.min} to ${INFLUENCE_RAIN_HOURS.max}.`,
        };
      if (weather.raining) return { status: 409, error: 'already_raining' };
      return {
        targets: [],
        text: `It started raining for ${hours} ${hours === 1 ? 'hour' : 'hours'}`,
        outcomes: { startedAt: now(), swaps: 0 },
        apply: (id) => {
          const ev = weather.startRain(hours * 60, rainWatcher(id, update));
          return { refs: { worldEventId: ev.id } };
        },
      };
    },
    resume(entry) {
      // Only a rain that is still the current one is followed again; ended entries keep their outcomes.
      const rainId = entry.refs.worldEventId;
      if (entry.payload.weather !== 'rain' || entry.outcomes.endedAt !== undefined || !rainId) return;
      weather.watchRain(rainId, rainWatcher(entry.id, update));
    },
  };
}

type UpdateRumour = (id: InfluenceId, update: (o: RumourOutcomes) => void) => void;

/** What the rumour handler needs from the player world. */
export interface RumourDeps {
  now(): GameMinutes;
  villager(id: VillagerId): VillagerState | undefined;
  profile(id: VillagerId): VillagerProfile | undefined;
  nameOf(id: VillagerId): string;
  /**
   * Give `to` the rumour as heard from `label` and start tracking it; returns the origin id.
   * Never names the player in anything a villager can read.
   */
  tell(to: VillagerId, text: string, label: string, influenceId: InfluenceId): MemoryId;
  update: UpdateRumour;
}

export interface RumourInfluence {
  handler: InfluenceHandler<'rumour'>;
  /** A new hop of a tracked rumour (`Rumors.recordLearned` accepted it). */
  spread(fact: LearnedFact): void;
  /** The influence a tracked rumour came from, by its origin id. */
  influenceOf(originId: MemoryId): InfluenceId | undefined;
}

/** Next game minute the villager may be told something: now if only the status lags, else the next wake time. */
export function wakesAt(profile: VillagerProfile, now: GameMinutes): GameMinutes {
  if (isAwakeAt(profile, now)) return Math.floor(now) + 1;
  const t = dayOf(now) * MINUTES_PER_DAY + awakeWindow(profile).wake;
  return t > now ? t : t + MINUTES_PER_DAY;
}

/** `POST /api/influence/rumour` (spec §4.1): a rumour from an in-world source, spread by normal gossip. */
export function rumourInfluence(deps: RumourDeps): RumourInfluence {
  const byOrigin = new Map<MemoryId, InfluenceId>();
  return {
    handler: {
      check({ to, text, source }) {
        const villager = deps.villager(to);
        const profile = deps.profile(to);
        if (!villager || !profile)
          return { status: 422, error: 'invalid', field: 'to', message: `Unknown villager "${to}".` };
        if (!Object.hasOwn(RUMOUR_SOURCE_LABELS, source))
          return {
            status: 422,
            error: 'invalid',
            field: 'source',
            message: `"source" must be one of: ${Object.keys(RUMOUR_SOURCE_LABELS).join(', ')}.`,
          };
        const now = deps.now();
        if (villager.status === 'sleeping' || !isAwakeAt(profile, now))
          return { status: 409, error: 'asleep', wakesAt: wakesAt(profile, now) };
        const label = RUMOUR_SOURCE_LABELS[source];
        return {
          targets: [to],
          ...(profile.transient ? { visitor: true } : {}),
          text: `${label} told ${deps.nameOf(to)} a rumour: ${text}`,
          outcomes: { spreadTo: [] },
          apply: (id) => {
            const originId = deps.tell(to, text, label, id);
            byOrigin.set(originId, id);
            return { refs: { originId } };
          },
        };
      },
      resume(entry) {
        if (entry.refs.originId) byOrigin.set(entry.refs.originId, entry.id);
      },
    },
    spread(fact) {
      const id = byOrigin.get(fact.originId);
      if (id) deps.update(id, (o) => o.spreadTo.push({ from: fact.from, to: fact.to, tick: fact.at }));
    },
    influenceOf: (originId) => byOrigin.get(originId),
  };
}

type UpdateEvent = (id: InfluenceId, update: (o: EventOutcomes) => void) => void;

/** The event fields the player world fills in (id, decisions and status are its own). */
export type EventDraft = Pick<
  VillageEvent,
  'title' | 'description' | 'hostId' | 'locationId' | 'start' | 'end' | 'invitees'
>;

/** What the event handler needs from the player world. */
export interface EventDeps {
  now(): GameMinutes;
  location(id: LocationId): Location | undefined;
  zoo(): Hours;
  /** Running villagers with their profiles, visitors included. */
  villagers(): readonly { state: VillagerState; profile: VillagerProfile }[];
  events(): readonly VillageEvent[];
  playerName(): string;
  /** Notices on the board and the board's size; null when the post office is off. */
  board(): { notices: number; max: number } | null;
  /** Free chat-job slots in the LLM queue before it starts dropping jobs; null when unknown. */
  queueRoom(): number | null;
  /**
   * Add the event through the normal `event.decide` flow and put its notice up; returns its id.
   * `influenceId` is known before the notice goes up, so the notice's Keep copy can carry it.
   */
  host(draft: EventDraft, influenceId: InfluenceId): EventId;
  /** An influence event from the saved log, whatever its status (internal provenance). */
  restored(eventId: EventId, influenceId: InfluenceId): void;
  update: UpdateEvent;
}

export interface EventInfluence {
  handler: InfluenceHandler<'event'>;
  /**
   * Copy decisions, status and attendance of tracked events into their outcomes (every sim step):
   * `attended` is who is at the event while it runs, and the event's `attendees` once it is done.
   */
  sync(): void;
}

/** Never hosts an influence event: houses are private, the hotel is for guests, the butcher is off-screen. */
const NO_EVENT_PLACES: readonly LocationId[] = ['hotel', 'butcher'];
const HHMM = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const OPEN_STATUSES: readonly VillageEventStatus[] = ['proposed', 'scheduled', 'happening'];

function invalid(field: string, message: string): HandlerRefusal {
  return { status: 422, error: 'invalid', field, message };
}

/** Bedtime as minutes after today's 00:00; one after midnight counts as late tonight. */
function bedtime(p: VillagerProfile): number {
  const { wake, sleep } = awakeWindow(p);
  return sleep <= wake ? sleep + MINUTES_PER_DAY : sleep;
}

/**
 * `POST /api/influence/event` (spec §4.3): a real, attendable event hosted by the player, built
 * like the toolbar party. Invitations, decisions and attendance run through the engine unchanged.
 */
export function eventInfluence(deps: EventDeps): EventInfluence {
  /** Influence events still scheduled or running: event id -> influence id. */
  const tracked = new Map<EventId, InfluenceId>();
  const pending = () =>
    deps.events().some((e) => tracked.has(e.id) && OPEN_STATUSES.includes(e.status) && e.end > deps.now());

  return {
    handler: {
      check(body) {
        const title = typeof body.title === 'string' ? body.title.trim() : '';
        if (!title || title.length > INFLUENCE_TEXT_MAX.eventTitle)
          return invalid('title', `"title" must be 1 to ${INFLUENCE_TEXT_MAX.eventTitle} characters.`);
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        if (text.length > INFLUENCE_TEXT_MAX.eventText)
          return invalid('text', `"text" must be at most ${INFLUENCE_TEXT_MAX.eventText} characters.`);
        const minutes = body.minutes ?? INFLUENCE_EVENT_MINUTES.default;
        if (
          !Number.isInteger(minutes) ||
          minutes < INFLUENCE_EVENT_MINUTES.min ||
          minutes > INFLUENCE_EVENT_MINUTES.max
        )
          return invalid(
            'minutes',
            `"minutes" must be a whole number from ${INFLUENCE_EVENT_MINUTES.min} to ${INFLUENCE_EVENT_MINUTES.max}.`,
          );
        const loc = deps.location(body.location);
        if (!loc) return invalid('location', `Unknown location "${body.location}".`);
        if (loc.kind === 'house' || NO_EVENT_PLACES.includes(loc.id))
          return invalid('location', `${loc.name} can't host an event.`);
        if (typeof body.time !== 'string' || !HHMM.test(body.time))
          return invalid('time', '"time" must be HH:MM today.');

        const now = deps.now();
        const startMod = parseClock(body.time);
        const start = dayOf(now) * MINUTES_PER_DAY + startMod;
        if (start < now + INFLUENCE_EVENT_LEAD_MINUTES)
          return invalid(
            'time',
            `The event must start at least ${INFLUENCE_EVENT_LEAD_MINUTES} game minutes from now (it is ${formatClock(now)}).`,
          );
        if (!isOpenFor(loc, startMod, startMod + minutes, deps.zoo()))
          return invalid('location', `${loc.name} is not open for the whole event.`);
        const residents = deps.villagers().filter((v) => !v.profile.transient);
        const latest = Math.min(...residents.map((v) => bedtime(v.profile))) - INFLUENCE_EVENT_BEDTIME_MARGIN;
        if (startMod + minutes > latest)
          return invalid(
            'time',
            `The event must end by ${formatClock(latest)}, ${INFLUENCE_EVENT_BEDTIME_MARGIN} minutes before the earliest bedtime.`,
          );

        if (pending()) return { status: 409, error: 'event_pending' };
        const board = deps.board();
        if (board && board.notices >= board.max) return { status: 409, error: 'board_full' };
        const invitees = residents.map((v) => v.state.id);
        // Every invitee queues an event.decide job at once; past the cap the queue would drop others.
        const room = deps.queueRoom();
        if (room !== null && invitees.length > room) return { status: 503, error: 'busy' };

        return {
          targets: invitees,
          text: `${deps.playerName()} announced "${title}" at ${loc.name}, ${body.time}`,
          outcomes: { accepted: [], declined: [], attended: [], status: 'scheduled' },
          apply: (id) => {
            const eventId = deps.host(
              {
                title,
                description: text,
                hostId: PLAYER_ID,
                locationId: loc.id,
                start,
                end: start + minutes,
                invitees,
              },
              id,
            );
            tracked.set(eventId, id);
            return { refs: { eventId } };
          },
        };
      },
      resume(entry) {
        const { eventId } = entry.refs;
        if (eventId) deps.restored(eventId, entry.id);
        if (eventId && OPEN_STATUSES.includes(entry.outcomes.status)) tracked.set(eventId, entry.id);
      },
    },
    sync() {
      if (tracked.size === 0) return;
      for (const ev of deps.events()) {
        const id = tracked.get(ev.id);
        if (!id) continue;
        const loc = ev.status === 'happening' ? deps.location(ev.locationId) : undefined;
        deps.update(id, (o) => {
          o.accepted = [...ev.accepted];
          o.declined = [...ev.declined];
          o.status = ev.status;
          // Live presence while it runs; once done, the engine's record (present for half the event).
          if (loc)
            o.attended = deps
              .villagers()
              .filter((v) => v.state.status !== 'sleeping' && isAt(loc, v.state.pos))
              .map((v) => v.state.id);
          else if (ev.status === 'done') o.attended = ev.attendees.filter((v) => v !== PLAYER_ID);
        });
        if (!OPEN_STATUSES.includes(ev.status)) tracked.delete(ev.id);
      }
    },
  };
}
