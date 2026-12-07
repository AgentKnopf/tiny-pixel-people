# Influence API

The influence API lets a program on your computer nudge the village: start a rumour, leave an
anonymous note, announce an event, put a thought in a villager's head, or start and stop rain. It is
separate from the read-only [observer API](observer-api.md), off by default, needs a token, and
only answers clients on the same machine.

Every influence only **adds** something to the world, through the same path a player action or a
world event already uses. It never changes or deletes a memory, plan, relationship, note, notice or
event. Villagers react as they normally would: they gossip, re-plan, reply to notes, accept or
decline events and move plans indoors when it rains.

**In-world on the inside, honest on the outside.** Villagers only ever see an in-world framing ("A
passerby told me…", a note signed "the crow", a notice on the board). The town log, the influence
log and the observer API always show that you caused it.

## Turning it on

The API is off until `influence.enabled` is `true` and a token is set. Put the token in the
`INFLUENCE_TOKEN` environment variable rather than in the config file. It must be at least 32
printable ASCII characters with no spaces; otherwise the server refuses to start:

```text
influence.token: must be at least 32 printable ASCII characters without spaces when influence.enabled is true (set INFLUENCE_TOKEN)
```

The repo has a ready-made config for trying the API with the mock model (no model server needed),
on port 3123, saving to `saves/influence-demo/`:
[`test/fixtures/influence/influence-demo.json`](../test/fixtures/influence/influence-demo.json). The
acceptance tests start the server with this file, so this setup is what they check:

```json
{
  "llm": { "provider": "mock", "model": "mock" },
  "embeddings": { "provider": "none" },
  "server": { "host": "127.0.0.1", "port": 3123 },
  "persistence": { "dir": "./saves/influence-demo", "loadOnStart": false, "autosaveGameMinutes": 0 },
  "influence": { "enabled": true }
}
```

Start the server from the repo root:

```sh
export INFLUENCE_TOKEN=docs-example-token-0123456789abcdef
npx tsx src/server/main.ts --config test/fixtures/influence/influence-demo.json
```

With `loadOnStart: false` every start is a new village. With a normal config, add `--new` to start
a new village instead of loading the last save. The log confirms the API:

```text
influence API at http://127.0.0.1:3123/api/influence/ (local clients, bearer token required; 6 per game day)
```

Use your own long random token for anything but a test, for example from `openssl rand -hex 32`.
The token is never logged, echoed or sent to the browser.

| Key                    | Default | Meaning                                                                          |
| ---------------------- | ------- | -------------------------------------------------------------------------------- |
| `influence.enabled`    | `false` | Serve the influence API.                                                         |
| `influence.token`      | `""`    | Bearer token; `INFLUENCE_TOKEN` overrides it. Required when enabled.             |
| `influence.perGameDay` | `6`     | Accepted influences per game day, all endpoints together, 0–1000. `0`: no limit. |
| `influence.logMax`     | `500`   | Influence log entries kept in the save, 50–5000; the oldest are dropped.         |

The influence API is served on the game server port only, never on the separate observer listener
(`observer.port`). There is no `allowRemote`: it only accepts loopback clients (`127.0.0.0/8`,
`::1`), whatever address the server listens on. The influence token is separate from the observer
token.

## Requests

- **Base URL:** the game server, for example `http://127.0.0.1:3123`.
- **Auth:** every request, including `GET /api/influence/log`, needs
  `Authorization: Bearer <token>`.
- **Body:** JSON with `Content-Type: application/json`, at most 4096 bytes. Unknown fields are
  rejected.
- **Ids:** villagers and locations by id, as in the observer API (`mia`, `laude`, `park`,
  `square`). `GET /api/state` lists them.
- **Times:** `tick` is game time in minutes since day 1, 00:00. It is fractional while the clock
  runs (for example `409.2385877280002`). `time` fields in requests are `HH:MM` game time.
- **No CORS:** the API never sends CORS headers, and `OPTIONS` gets `405`, so a web page in your
  browser can't call it.

A successful call returns `200`:

```json
{ "id": "inf_1", "tick": 409.2385877280002, "refs": { "originId": "fact_409_21" } }
```

`id` is unique within the save. `refs` holds the ids of what the influence created, so you can find
it in the observer API: `originId` (rumour), `noteId` (note), `eventId` (event), `worldEventId`
(weather). A nudge has empty `refs`.

## Endpoints

The server keeps the terminal busy, so run the examples in a second one. Set these shell variables
there first; `INFLUENCE_TOKEN` must be the same token the server was started with:

```sh
export INFLUENCE_TOKEN=docs-example-token-0123456789abcdef
B=http://127.0.0.1:3123
AUTH="Authorization: Bearer $INFLUENCE_TOKEN"
J="Content-Type: application/json"
```

### `POST /api/influence/rumour`

Someone in town tells a villager a rumour. It spreads by normal gossip.

```sh
curl -s -X POST $B/api/influence/rumour -H "$AUTH" -H "$J" \
  -d '{"to":"laude","text":"Franzi asked whether the post office is open late.","source":"passerby"}'
```

| Field    | Meaning                                                               |
| -------- | --------------------------------------------------------------------- |
| `to`     | An awake villager. Visitors in town count too.                        |
| `text`   | At most 300 characters after cleaning.                                |
| `source` | Who tells it: `passerby`, `traveller`, `crow` or `child` (see below). |

A villager who is asleep, or outside their waking hours, gets `409 asleep` with `wakesAt`. A new
village starts at 06:00, when some villagers are still in bed: Laude wakes at 06:30, so this exact
call returns `{"error":"asleep","wakesAt":390}` until then. Mia and Tom are up by 05:30.

The villager remembers "A passerby told me: …" as important gossip (importance 7), so it is likely
to be passed on and can make them re-plan. The sources read as "A passerby", "A traveller from the
train", "The crow" and "A child in the square". No text a villager can read names you; the rumour
tracker and the town log do. `refs.originId` is the rumour's id; `gossip_spread` events in the town
log carry the same `data.originId`.

### `POST /api/influence/note`

An anonymous note on a villager's door.

```sh
curl -s -X POST $B/api/influence/note -H "$AUTH" -H "$J" \
  -d '{"to":"franzi","text":"Someone thinks your bread is the best in town.","signed":"the crow"}'
```

| Field    | Meaning                                                                                       |
| -------- | --------------------------------------------------------------------------------------------- |
| `to`     | A resident with a house. Visitors can't get notes. A sleeping owner reads it after waking up. |
| `text`   | At most 500 characters after cleaning.                                                        |
| `signed` | Optional signature, at most 24 characters. Without it the note is anonymous.                  |

The signature can't be a villager's id or name, your name or "Laude's Keep" (any case): that would
forge who wrote it, and gets `422` with `"field": "signed"`. There is no `from` field. Villagers see
the author as "someone signing as 'the crow'" or "someone anonymous". The owner reads the note and
may reply as with any door note.

### `POST /api/influence/event`

Announce a real event that villagers can attend. A notice for it goes on the board and comes down
when the event ends.

```sh
curl -s -X POST $B/api/influence/event -H "$AUTH" -H "$J" \
  -d '{"title":"Lantern walk","text":"Bring a lantern, we walk around the park.","location":"park","time":"17:00","minutes":90}'
```

| Field      | Meaning                                                                             |
| ---------- | ----------------------------------------------------------------------------------- |
| `title`    | At most 40 characters after cleaning.                                               |
| `text`     | The description, at most 200 characters after cleaning.                             |
| `location` | A place that is not a house, `hotel` or `butcher`, and is open for the whole event. |
| `time`     | `HH:MM` **today**, at least 30 game minutes from now.                               |
| `minutes`  | Length, a whole number from 30 to 180. Default 120.                                 |

The event must end at least 60 game minutes before the earliest resident bedtime, so everyone can
get home; in the default village that is 20:00. All residents (not visitors) are invited, and each one accepts or declines as for any
event. Only one influence event can be scheduled or running at a time (`409 event_pending`), and an
event is refused when the notice board is full (`409 board_full`) rather than pushing off a
villager's notice. You are shown as the host.

### `POST /api/influence/nudge`

Put a passing thought in a villager's head.

```sh
curl -s -X POST $B/api/influence/nudge -H "$AUTH" -H "$J" \
  -d '{"agent":"mia","thought":"I keep thinking about the pink house next door."}'
```

| Field     | Meaning                                        |
| --------- | ---------------------------------------------- |
| `agent`   | An awake villager. Visitors in town count too. |
| `thought` | At most 300 characters after cleaning.         |

The thought becomes a quiet memory (kind `observation`, importance 3). That is too low to be
gossiped or to trigger a re-plan on its own. It can only shape a plan made **after** it, when the
villager recalls it. Tomorrow's plan is asked for from 240 game minutes (4 game hours) before the
villager's bedtime, or overnight when the village was too busy in the evening. A nudge sent after
that plan is made usually only shapes the plan for the day after.

### `POST /api/influence/weather`

Start or stop rain.

```sh
curl -s -X POST $B/api/influence/weather -H "$AUTH" -H "$J" -d '{"weather":"rain","hours":2}'
curl -s -X POST $B/api/influence/weather -H "$AUTH" -H "$J" -d '{"weather":"clear"}'
```

| Field     | Meaning                                                              |
| --------- | -------------------------------------------------------------------- |
| `weather` | `rain` or `clear`.                                                   |
| `hours`   | Game hours of rain, a whole number from 1 to 3. Required for `rain`. |

Rain moves outdoor plans indoors, as normal rain does; `clear` ends it and undoes those moves. Rain
while it is raining gets `409 already_raining`, `clear` while it is dry gets `409 not_raining`.
Both start and stop return the rain's id in `refs.worldEventId`.

### `GET /api/influence/log?since=&limit=100`

Every accepted influence, oldest first, with what has come of it so far.

```sh
curl -s -i "$B/api/influence/log?limit=2" -H "$AUTH"
```

```text
HTTP/1.1 200 OK
x-influence-budget: {"limit":6,"usedToday":6,"resetsAtTick":1440}
x-next-since: 2026-12-04T19:40:26.588Z

[{"id":"inf_5","tick":409.2385877280002,"ts":"2026-12-04T19:40:26.564Z","day":1,"time":"06:49",
  "endpoint":"weather","payload":{"weather":"rain","hours":2},"targets":[],
  "refs":{"worldEventId":"world_rain_409_26"},
  "outcomes":{"startedAt":409.2385877280002,"swaps":19,"endedAt":409.2385877280002}}, …]
```

- `since` and `limit` work as in the observer API: `since` is a tick (number) or an ISO-8601
  timestamp, `limit` defaults to 100 and is at most 200. Pass `X-Next-Since` as the next `since`.
- Each entry: `id`, `tick`, `ts` (real time it was accepted), `day`, `time`, `endpoint`, `payload`
  (the body **after** cleaning), `targets` (villager ids), `refs`, `outcomes`, and `visitor: true`
  when a rumour or nudge went to a visitor.
- `X-Influence-Budget` is the day budget (see [Limits](#limits)).

The log is saved with the village and survives restarts. It keeps the newest `influence.logMax`
entries.

## Outcomes

`outcomes` only records facts that can be traced by id. They are filled in as things happen:

| Endpoint | Outcomes                                                                                      |
| -------- | --------------------------------------------------------------------------------------------- |
| rumour   | `spreadTo`: `[{ from, to, tick }]`, each time the rumour was passed on.                       |
| note     | `readAt`, `repliedAt`, `replySource` (`llm` or `fallback`).                                   |
| event    | `accepted`, `declined`, `attended` (villager ids) and `status`.                               |
| nudge    | `planAfter`: `{ tick, revision, source }` of the first plan made for the villager afterwards. |
| weather  | `startedAt`, `endedAt`, `swaps` (plan blocks moved indoors).                                  |

`planAfter` means "a plan was made after the nudge", not "the nudge changed the plan". The game
can't tell why a plan changed.

## Limits

- **Day budget:** `influence.perGameDay` (default 6) accepted influences per game day, all
  endpoints together, weather included. The day runs 00:00–24:00 game time.
- Only `200` responses count. Refused calls are free and are not logged as influences.
- Over the budget you get `429 { "error": "limit", "resetsAtTick": 1440 }`; `resetsAtTick` is the
  next 00:00.
- `perGameDay: 0` turns the budget off. Influences are still counted and logged, and the other
  rules still apply.
- The count is saved with the village, so restarting doesn't reset it. At a faster game speed more
  game days pass per real hour, so more influences fit in an hour.
- Check the budget without spending it: the `X-Influence-Budget` header of the log, or `influence`
  in the observer's `/api/stats`:

```json
{ "limit": 6, "usedToday": 6, "resetsAtTick": 1440 }
```

Influences add no model calls of their own; they feed the normal ones. A villager's reply to an
influence note runs at a lower priority than tomorrow's plans, so a burst of notes can't delay
planning. When the village is overloaded, influences are refused with `503 busy` instead of
queued.

## Text cleaning

Every free-text field (`text`, `signed`, `title`, `thought`) is cleaned before it is checked,
stored, logged or returned:

1. It must be a string.
2. Unicode NFC normalization.
3. Control characters, invisible characters (zero-width, bidi controls, tag characters and other
   invisible formatting) and chat-template tokens such as `<|im_start|>` are removed.
4. Line breaks, tabs and runs of spaces become one space; the text is trimmed.
5. `"` becomes `'`.
6. Empty text, or text longer than the field's limit **after** cleaning (in UTF-16 code units), is
   refused with `400`.

Text that comes from an influence is never sent to the model that rates how important a memory is
(`importance.rate`), so a caller can't write text that rates itself up. This covers:

- the memory the influence adds;
- what villagers derive from it: retellings of a rumour at any hop, the note owner's memory of the
  note and of the reply, the notice and the decision and attendance memories of an influence event,
  and Laude's Keep copies of all of these;
- the summary a villager keeps of any talk where that news came up.

These memories get a fixed or rule-based importance instead. A nudged thought is never rated either. Rain takes no
text from you; the "It started raining" memory has a fixed importance, and ordinary talk about the
weather is rated as usual. Influence ids are never written into a prompt.

## Status codes

Requests are checked in this order; the first failing check answers. Error bodies are JSON with an
`error` field.

| Status | When                                                                                | Example body or header                                                             |
| ------ | ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `403`  | The `Host` header doesn't name this server                                          | `{ "error": "Unknown Host header." }`                                              |
| `404`  | API disabled (every `/api/influence/*` path and method), or unknown path            | `{ "error": "Not found" }`                                                         |
| `405`  | Wrong method (`GET` on a `POST` path, `OPTIONS`, …)                                 | `Allow: POST`, `{ "error": "Use POST." }`                                          |
| `403`  | Client is not on this machine                                                       | `{ "error": "The influence API only accepts local clients." }`                     |
| `401`  | Missing or wrong token (checked before the body is read)                            | `WWW-Authenticate: Bearer`, `{ "error": "Missing or wrong bearer token." }`        |
| `415`  | `Content-Type` is not `application/json`                                            | `{ "error": "Content-Type must be application/json." }`                            |
| `413`  | Body over 4096 bytes                                                                | `{ "error": "Body over 4096 bytes." }`                                             |
| `408`  | Body not received within 5 seconds                                                  | `{ "error": "Body not received in time." }`                                        |
| `400`  | Not JSON, unknown field, wrong type or range, text empty or too long after cleaning | `{ "error": "body: Unrecognized key: \"from\"" }`                                  |
| `422`  | Unknown villager or place, no door, closed place, bad time, forged signature        | `{ "error": "invalid", "field": "agent", "message": "Unknown villager \"zed\"." }` |
| `409`  | Target asleep                                                                       | `{ "error": "asleep", "wakesAt": <tick> }`                                         |
| `409`  | State conflict                                                                      | `already_raining`, `not_raining`, `event_pending`, `board_full`                    |
| `503`  | Village overloaded                                                                  | `{ "error": "busy" }`                                                              |
| `429`  | Day budget used up                                                                  | `{ "error": "limit", "resetsAtTick": 1440 }`                                       |
| `200`  | Accepted                                                                            | `{ "id": "inf_1", "tick": …, "refs": { … } }`                                      |

`422` names the field at fault in `field`: `to`, `agent`, `location`, `time` or `signed`. Type, range and
text problems (for example `source`, `minutes`, `hours`, `weather`, a `time` that is not `HH:MM`, an
empty `title` or a `text` that is too long) are `400`, with the field named in the message, such as
`{ "error": "\"text\" is longer than 300 characters after cleaning" }`. `wakesAt` is the tick when
the villager next wakes up.

Refused requests are written to the server log at info level, without the body or the token.
Refusals by the HTTP checks log method, path and status
(`POST /api/influence/rumour: refused 401`); refusals decided by the game log the endpoint, status
and error id (`rumour: refused 409 asleep`).

## In the observer API and the game

- **Town log:** each accepted influence adds one `influence` entry to `/api/events`, with
  `data: { influenceId, endpoint }` and text ending in `[influence]`, for example
  `A passerby told Laude a rumour: Franzi asked whether the post office is open late. [influence]`.
- **Memories:** memories added by a rumour (kind `chat`, `raw_kind` `heard`) or a nudge (kind
  `observation`) have `influence_id` in `/api/agents/{id}/memories`.
- **Notes:** an influence note has `anonymous: true` and, when signed, `signature` in `/api/notes`.
  Its `from` is `player`.
- **Stats:** `/api/stats` has `influence` (the day budget), or `null` when the API is off.

The observer API itself stays read-only; see the [observer API](observer-api.md).

## Example session

```sh
export INFLUENCE_TOKEN=docs-example-token-0123456789abcdef
B=http://127.0.0.1:3123
AUTH="Authorization: Bearer $INFLUENCE_TOKEN"
J="Content-Type: application/json"

# who is where, and what time it is
curl -s $B/api/state

# a rumour, then watch it spread
curl -s -X POST $B/api/influence/rumour -H "$AUTH" -H "$J" \
  -d '{"to":"mia","text":"Franzi asked whether the post office is open late.","source":"passerby"}'
curl -s "$B/api/events?type=influence,gossip_spread&limit=20"

# two hours of rain, then the budget
curl -s -X POST $B/api/influence/weather -H "$AUTH" -H "$J" -d '{"weather":"rain","hours":2}'
curl -s -D - -o /dev/null "$B/api/influence/log?limit=1" -H "$AUTH" | grep -i x-influence-budget
```
