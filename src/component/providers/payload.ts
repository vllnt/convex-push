import {
  APNS_MAX_PAYLOAD_BYTES,
  FCM_MAX_PAYLOAD_BYTES,
  MAX_RAW_JSON_LENGTH,
  WEBPUSH_MAX_PLAINTEXT_BYTES,
} from "../../shared.js";
import { byteLength } from "../crypto/codec.js";
import type { MessageOptions, Overrides, PushData } from "../validators.js";

/** The provider-neutral content of one message. */
export type PushContent = {
  body?: string;
  data: PushData;
  options: MessageOptions;
  overrides?: Overrides;
  title?: string;
};

/** A JSON object. */
export type JsonObject = Record<string, unknown>;

/**
 * Narrow an unknown value to a plain JSON object.
 * @param value - Any value.
 * @returns Whether the value is a non-array object.
 */
export function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The TTL to send: 0 stays 0 (deliver now or never), anything else is the time
 * left before the message expires, in whole seconds.
 * @param job - The delivery content and expiry.
 * @param now - Current time.
 * @returns Seconds, never negative.
 */
export function remainingTtlSeconds(
  job: { content: PushContent; expiresAt: number },
  now: number,
): number {
  return job.content.options.ttlSeconds === 0
    ? 0
    : Math.max(Math.floor((job.expiresAt - now) / 1000), 0);
}

/**
 * A message with neither title nor body is silent: a background push on APNs,
 * a data-only message on FCM, and refused on Web Push.
 * @param content - The message.
 * @returns Whether the message is silent.
 */
export function isSilent(
  content: Pick<PushContent, "body" | "title">,
): boolean {
  return !content.title && !content.body;
}

/**
 * Parse a `rawJson` override.
 * @param raw - The string, or undefined.
 * @returns The object, `undefined` when absent, or `null` when the string is too long, not JSON, or not an object.
 */
export function parseRawJson(raw?: string): JsonObject | null | undefined {
  if (raw === undefined) return undefined;
  if (raw.length > MAX_RAW_JSON_LENGTH) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isJsonObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Merge `source` into `target`: objects merge key by key, anything else replaces.
 * @param target - The built payload.
 * @param source - The override.
 * @returns A new merged object.
 */
export function deepMerge(target: JsonObject, source: JsonObject): JsonObject {
  const out: JsonObject = { ...target };
  for (const [key, value] of Object.entries(source)) {
    // A `__proto__` key is dropped, as before: assigning it would replace the
    // prototype. Other keys merge only with an own key, never an inherited one.
    if (key === "__proto__") continue;
    const current = Object.hasOwn(out, key) ? out[key] : undefined;
    out[key] =
      isJsonObject(current) && isJsonObject(value)
        ? deepMerge(current, value)
        : value;
  }
  return out;
}

function withRaw(built: JsonObject, raw: string | undefined): JsonObject {
  const parsed = parseRawJson(raw);
  return parsed ? deepMerge(built, parsed) : built;
}

/** A JSON field as a `[name, value]` pair; an `undefined` value leaves the field out. */
type Field = readonly [string, unknown];

/**
 * Build a JSON object from fields in the order given, which is the order the
 * provider receives, leaving out the `undefined` ones.
 * @param fields - The fields in wire order.
 * @returns The object.
 */
function compact(fields: readonly Field[]): JsonObject {
  return Object.fromEntries(fields.filter(([, value]) => value !== undefined));
}

/**
 * Build the APNs JSON payload: `aps` plus the data keys beside it.
 * @param content - The message.
 * @returns The payload object, with `rawJson` merged last.
 */
export function buildApnsPayload(content: PushContent): JsonObject {
  const apns = content.overrides?.apns;
  const silent = isSilent(content);
  const aps = compact([
    [
      "alert",
      silent
        ? undefined
        : compact([
            ["title", content.title],
            ["body", content.body],
          ]),
    ],
    ["badge", content.options.badge],
    ["sound", content.options.sound],
    ["category", content.options.category],
    ["thread-id", apns?.threadId],
    ["interruption-level", apns?.interruptionLevel],
    ["mutable-content", apns?.mutableContent ? 1 : undefined],
    ["content-available", silent ? 1 : undefined],
  ]);
  return withRaw({ ...content.data, aps }, apns?.rawJson);
}

/**
 * Build the FCM HTTP v1 `message` object without its target. Data values become
 * strings, as FCM requires. Topic and condition targets set by `rawJson` are
 * removed and the token is added afterwards, so an override can never change
 * who receives the message.
 * @param content - The message.
 * @param ttlSeconds - Remaining time to live.
 * @returns The `message` object minus `token`.
 */
export function buildFcmBody(
  content: PushContent,
  ttlSeconds: number,
): JsonObject {
  const silent = isSilent(content);
  const built = compact([
    [
      "notification",
      silent
        ? undefined
        : compact([
            ["title", content.title],
            ["body", content.body],
          ]),
    ],
    ["data", stringData(content.data)],
    ["android", buildFcmAndroid(content, ttlSeconds, silent)],
  ]);
  const {
    condition: _condition,
    topic: _topic,
    ...merged
  } = withRaw(built, content.overrides?.fcm?.rawJson);
  return merged;
}

/**
 * FCM data values, each as a string, as FCM requires.
 * @param data - The message data.
 * @returns The string map, or undefined when there is no data.
 */
function stringData(data: PushContent["data"]): JsonObject | undefined {
  const entries = Object.entries(data);
  return entries.length > 0
    ? Object.fromEntries(entries.map(([k, v]) => [k, String(v)]))
    : undefined;
}

/**
 * The `android` part of an FCM message.
 * @param content - The message.
 * @param ttlSeconds - Remaining time to live.
 * @param silent - Whether the message shows nothing.
 * @returns The `android` object.
 */
function buildFcmAndroid(
  content: PushContent,
  ttlSeconds: number,
  silent: boolean,
): JsonObject {
  const channelId =
    content.overrides?.fcm?.channelId ?? content.options.category;
  const notification = silent
    ? undefined
    : compact([
        ["sound", content.options.sound],
        ["channel_id", channelId],
      ]);
  return compact([
    ["priority", content.options.priority === "high" ? "HIGH" : "NORMAL"],
    ["ttl", `${String(ttlSeconds)}s`],
    ["collapse_key", content.options.collapseKey],
    [
      "notification",
      notification && Object.keys(notification).length > 0
        ? notification
        : undefined,
    ],
  ]);
}

/**
 * The FCM `message` for one token: {@link buildFcmBody} plus the token.
 * @param content - The message.
 * @param token - The device's FCM registration token.
 * @param ttlSeconds - Remaining time to live.
 * @returns The `message` object.
 */
export function buildFcmMessage(
  content: PushContent,
  token: string,
  ttlSeconds: number,
): JsonObject {
  return { ...buildFcmBody(content, ttlSeconds), token };
}

/**
 * Build the JSON the service worker receives for a Web Push message.
 * @param content - The message.
 * @returns The payload object, with `rawJson` merged last.
 */
export function buildWebPushPayload(content: PushContent): JsonObject {
  const webpush = content.overrides?.webpush;
  return withRaw(
    compact([
      ["title", content.title],
      ["body", content.body],
      ["data", content.data],
      ["icon", webpush?.icon],
      ["url", webpush?.url],
      ["badge", content.options.badge],
      ["tag", content.options.collapseKey],
    ]),
    webpush?.rawJson,
  );
}

/** A platform whose payload is over its limit, with the measured size. */
export type Oversize = {
  bytes: number;
  limit: number;
  platform: "apns" | "fcm" | "webpush";
};

/**
 * Check each built-in provider's payload against its limit, after `rawJson` is merged.
 * @param content - The message.
 * @param platforms - The platforms this message fans out to.
 * @returns The first platform over its limit, or `null`.
 */
export function findOversize(
  content: PushContent,
  platforms: ReadonlySet<string>,
): null | Oversize {
  const ttl = content.options.ttlSeconds ?? 0;
  const checks: Oversize[] = [];
  if (platforms.has("apns")) {
    checks.push({
      bytes: byteLength(JSON.stringify(buildApnsPayload(content))),
      limit: APNS_MAX_PAYLOAD_BYTES,
      platform: "apns",
    });
  }
  if (platforms.has("fcm")) {
    checks.push({
      bytes: byteLength(JSON.stringify(buildFcmBody(content, ttl))),
      limit: FCM_MAX_PAYLOAD_BYTES,
      platform: "fcm",
    });
  }
  if (platforms.has("webpush")) {
    checks.push({
      bytes: byteLength(JSON.stringify(buildWebPushPayload(content))),
      limit: WEBPUSH_MAX_PLAINTEXT_BYTES,
      platform: "webpush",
    });
  }
  return checks.find((check) => check.bytes > check.limit) ?? null;
}
