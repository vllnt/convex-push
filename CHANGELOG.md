# Changelog

## [0.1.0] - 2026-11-28

First release. Senders are tested against recorded provider responses;
delivery to real devices is not verified yet.

### Added

- Sandboxed component `push` with `devices`, `messages`, `deliveries` and
  `providerTokens` tables.
- Keys bound at mount through component environment variables (`APNS_*`,
  `FCM_SERVICE_ACCOUNT_JSON`, `VAPID_*`). A provider without keys is off.
- Device registry: `register` (dedupe by address hash, reassignment, token
  rotation by `installRef` within one app, restore of invalid devices; a
  device that moves to another subject is not sent that subject's queued
  messages), `unregister`,
  `setDeviceStatus`, `listDevices`.
- Send queue: `send` and `sendBatch` (fan-out to up to 100 devices, up to
  100 deliveries per batch, idempotency key, TTL, payload size check after
  `rawJson`), `status`, `listBySubject`, `cancel`, `prune` (row-budgeted, keeps
  a message until a day after it expires) and a daily prune cron.
- Senders for APNs (ES256 provider token, HTTP/2), FCM HTTP v1 (RS256 assertion,
  OAuth token exchange) and Web Push (RFC 8291 aes128gcm, RFC 8292 VAPID), all
  on Web Crypto in the default runtime.
- One `@convex-dev/workpool` per provider; retries with `Retry-After` and
  exponential backoff, stopped at the attempt limit or the message's expiry.
- Dead-device handling with Apple's 410 timestamp guard, and a per-app
  `BadDeviceToken`/`DeviceTokenNotForTopic` burst breaker plus a per-device
  rate fuse (`@convex-dev/rate-limiter`).
- Outbound safety: provider requests never follow redirects; Web Push
  endpoints must be https to a public host name; the Google token exchange
  always goes to `oauth2.googleapis.com` (a key file's `token_uri` is ignored).
- Encrypted provider-token cache (AES-256-GCM, HKDF key from the private key),
  shared by concurrent senders.
- Extension points: custom providers (`customSendArgs` → `sendResult`), the
  `onDelivery` hook (`deliveryEvent`) and `rawJson` overrides.
- Content scrubbed from messages once every delivery has finished (on by
  default).
- `@vllnt/convex-push/test` `register()` helper for `convex-test`.
- Runtime dependencies: `@convex-dev/workpool` ^0.5.0, `@convex-dev/rate-limiter`
  ^0.4.3, `convex-helpers` 0.1.136 and `@vllnt/logger` ^0.2.0; peer `convex`
  ^1.47.0.
- Docs shipped in the package for people and coding agents: `README.md` (quick
  start, errors and fixes, limits), `docs/API.md` (full reference), `llms.txt`
  and this changelog.

### Changed

Compared with the first canary (`0.1.0-canary.8208055`):

- `engines.node` is now `>=20` (was `>=18`): `convex@1.47.0`, the lowest
  supported peer, needs Node 20. Use Node 20 or newer.
- `convex-helpers` is now pinned to `0.1.136` (was `^0.1.127`). `0.1.137`
  needs `convex` ^1.49.0, so with `convex` 1.47 or 1.48 it failed to
  type-check (`VFunction` missing from `convex/values`). The `convex` peer
  range stays `^1.47.0`.
- `@vllnt/logger` is now `^0.2.0` (was `^0.1.2`). The component logs only ids,
  platforms, counts and codes, so its log lines do not change.
- Internal: a canary is published on every push to `main`; CI runs the package
  test and the release check, cancels only superseded pull-request runs (never
  `main`), and runs the tarball-check self-test beside the build.

### Fixed

- `sendBatch` refuses the message that would take the batch past 100
  deliveries before writing it, so it throws `INVALID_ARGUMENT` as documented.
  On a real backend it ran out of system operations and timed out instead.
  Split batches that fan out to more than 100 deliveries.
- `push.send` and `push.sendBatch` throw `INVALID_DATA` for a `data` key that
  Convex cannot store (not printable ASCII, or starting with `$`). Before,
  Convex threw an error without a code. Use printable-ASCII `data` keys that do
  not start with `$`.
- A dead-token answer for a send that was in flight while the app rotated its
  token (same `installRef`) no longer marks the device invalid; the new token
  stays `active`.
- A Web Push key whose `=` padding has the wrong length no longer makes
  `register` throw a raw `InvalidCharacterError`: the key is decoded, and one of
  the wrong size is refused with `INVALID_ADDRESS`.
- A delivery that the per-device fuse fails at once with `TTL_EXPIRED` no
  longer uses up one of that device's 60 sends per minute. Before, sending
  short-TTL messages to one device faster than that delayed later messages to
  it for every message that was never sent.
- `register` throws `UNKNOWN_APP` for an `appRef` such as `toString`,
  `constructor` or `__proto__` that is not a key of `apps`. Before, it threw
  `PLATFORM_MISMATCH`.
- A `__proto__` key in a `rawJson` override no longer changes how its other
  keys merge. Before, keys inside it could be merged into a later key of the
  same name. The `__proto__` key itself is still dropped from the payload.
