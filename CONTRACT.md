# Contract with hosts

What a host that runs these providers may rely on. Seanime ignores all of it and keeps working as before.

## Ids

- Series and episode ids name the content. They hold no site address and nothing that expires, so a host may store them until a call answers `not_found`.
- An update keeps reading every older id form. `getSettings()` may return `idVersion`, a whole number; absent means 1. It goes up only when old ids stop working, and only then must stored matches be dropped.
- No extension setting changes which ids are valid. A setting can change whether a dub is offered.
- Some series ids carry the episode count known at search time and cut the list at it (anikoto always; FlixCloud and Hentai City for finished shows). Search again when that count changes.

## Errors

A call throws a plain string. Just before that, it logs one line to the console:

    SEHERRv1 {"t":0,"ext":"aq-flixcloud","scope":"server","msg":"...","lvl":"info","code":"not_ready","retryAfter":60}

`msg` is the thrown text with dashes and quotes turned to ASCII and whitespace collapsed. `lvl`, `code` and `retryAfter` (seconds) are optional. Read the last line of the same call whose `msg` matches the thrown text; lines from a call that succeeds mean nothing. No code means the cause is not known for sure.

| code | meaning |
| --- | --- |
| `not_found` | the id itself is dead: the show in `findEpisodes`, the episode in `findEpisodeServer` |
| `not_offered` | the id is fine, but this server or audio does not exist for it |
| `not_ready` | it exists, but cannot be played yet |
| `rate_limited` | the whole source asks to slow down |
| `blocked` | a captcha, a 401 or 403, or a refused key |
| `changed` | the site's answer could not be read; the extension needs an update |
| `unavailable` | the site is down or answered 5xx |

`findEpisodes` may answer an empty list instead of `not_offered`. Timeouts and connection errors carry no code.

AniZone, AnimePahe and hanime log no codes yet.

## Cancellation

Seanime gives a provider no working request timeout, so limits on time and shared identical requests belong to the host.
