# Release notes

## Influence API

A new, opt-in [influence API](influence-api.md) lets a program on your computer nudge the village
over HTTP. It is off by default.

- **Five influences:** `POST /api/influence/rumour`, `note`, `event`, `nudge` and `weather`
  (rain or clear). Each one only adds an in-world stimulus through a path the game already uses;
  nothing is changed or deleted.
- **Honest log:** villagers only see the in-world framing, but every accepted influence is in the
  town log (type `influence`, text ending in `[influence]`) and in `GET /api/influence/log`, with
  outcomes such as who heard the rumour, who accepted the event and how many plans the rain moved.
- **Safe by default:** loopback clients only, a bearer token of at least 32 characters
  (`INFLUENCE_TOKEN`), JSON bodies up to 4096 bytes, strict schemas, text cleaning, no CORS.
- **Day budget:** six accepted influences per game day by default (`influence.perGameDay`, `0`
  for no limit). Refused calls are free. The budget and the log are saved with the village.
- **Observer API:** `/api/stats` has an `influence` budget field, memories can carry
  `influence_id`, and door notes can carry `anonymous` and `signature`. The observer API stays
  read-only.
- **Config:** a new [`influence` section](setup/configuration.md#influence-nudge-the-town-from-another-program)
  and the `INFLUENCE_TOKEN` environment variable.
