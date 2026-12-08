import { type Infer, v } from "convex/values";

/** Platform of a device address. */
export const platform = v.union(
  v.literal("apns"),
  v.literal("fcm"),
  v.literal("webpush"),
  v.literal("custom"),
);

/**
 * Where one app install receives pushes. `apns` and `fcm` carry the native
 * token; `webpush` carries the browser subscription; `custom` carries one opaque
 * address string for a host-supplied provider.
 */
export const deviceAddress = v.union(
  v.object({ platform: v.literal("apns"), token: v.string() }),
  v.object({ platform: v.literal("fcm"), token: v.string() }),
  v.object({
    auth: v.string(),
    endpoint: v.string(),
    p256dh: v.string(),
    platform: v.literal("webpush"),
  }),
  v.object({
    address: v.string(),
    platform: v.literal("custom"),
    provider: v.string(),
  }),
);
/** A device address. */
export type DeviceAddress = Infer<typeof deviceAddress>;

/** Device lifecycle status. */
export const deviceStatus = v.union(
  v.literal("active"),
  v.literal("disabled"),
  v.literal("invalid"),
);
/** Delivery status; `queued` is the only non-final one. */
export const deliveryStatus = v.union(
  v.literal("queued"),
  v.literal("sent"),
  v.literal("failed"),
  v.literal("invalid"),
);
/** Statuses a delivery ends in. */
export const finalDeliveryStatus = v.union(
  v.literal("sent"),
  v.literal("failed"),
  v.literal("invalid"),
);

/** Which Apple host: production or sandbox. */
export const apnsEnvironment = v.union(
  v.literal("production"),
  v.literal("sandbox"),
);

/**
 * What one `appRef` means: which platform, and for APNs which bundle id and
 * which Apple host. For a custom platform, which provider sends.
 */
export const appConfig = v.union(
  v.object({
    environment: apnsEnvironment,
    platform: v.literal("apns"),
    topic: v.string(),
  }),
  v.object({ platform: v.literal("fcm") }),
  v.object({ platform: v.literal("webpush") }),
  v.object({ platform: v.literal("custom"), provider: v.string() }),
);
/** One app's configuration. */
export type AppConfig = Infer<typeof appConfig>;

/** A flat data value. */
export const dataValue = v.union(v.string(), v.number(), v.boolean());
/** Flat key/value data delivered beside the notification. */
export const data = v.record(v.string(), dataValue);
/** Flat data. */
export type PushData = Infer<typeof data>;

/** Delivery priority, mapped to each provider's own field. */
export const priority = v.union(v.literal("high"), v.literal("normal"));

/** Neutral options every provider maps to its own fields. */
export const messageOptions = v.object({
  badge: v.optional(v.number()),
  category: v.optional(v.string()),
  collapseKey: v.optional(v.string()),
  priority: priority,
  sound: v.optional(v.string()),
  ttlSeconds: v.optional(v.number()),
});
/** Stored message options. */
export type MessageOptions = Infer<typeof messageOptions>;

// eslint-disable-next-line write-good-comments/write-good-comments -- this TSDoc ships in the published .d.ts, so its wording stays
/**
 * Provider-only settings. Each slot has a few typed fields plus `rawJson`: a
 * JSON object string merged into the built payload last.
 */
export const overrides = v.object({
  apns: v.optional(
    v.object({
      interruptionLevel: v.optional(
        v.union(
          v.literal("passive"),
          v.literal("active"),
          v.literal("time-sensitive"),
          v.literal("critical"),
        ),
      ),
      mutableContent: v.optional(v.boolean()),
      rawJson: v.optional(v.string()),
      threadId: v.optional(v.string()),
    }),
  ),
  fcm: v.optional(
    v.object({
      channelId: v.optional(v.string()),
      rawJson: v.optional(v.string()),
    }),
  ),
  webpush: v.optional(
    v.object({
      icon: v.optional(v.string()),
      rawJson: v.optional(v.string()),
      url: v.optional(v.string()),
    }),
  ),
});
/** Provider overrides. */
export type Overrides = Infer<typeof overrides>;

/** Recipient: every active device of one subject, or named devices. */
export const recipient = v.union(
  v.object({ subjectRef: v.string() }),
  v.object({ deviceIds: v.array(v.string()) }),
);

/** One message as the client passes it to `send`. */
export const sendInput = v.object({
  badge: v.optional(v.number()),
  body: v.optional(v.string()),
  category: v.optional(v.string()),
  collapseKey: v.optional(v.string()),
  data: v.optional(data),
  idempotencyKey: v.optional(v.string()),
  overrides: v.optional(overrides),
  priority: v.optional(priority),
  sound: v.optional(v.string()),
  title: v.optional(v.string()),
  to: recipient,
  ttlSeconds: v.optional(v.number()),
});
/** One message to send. */
export type SendInput = Infer<typeof sendInput>;

/** Mount-wide settings the client passes with every send. */
export const sendConfig = v.object({
  apps: v.array(v.object({ app: appConfig, appRef: v.string() })),
  maxAttempts: v.number(),
  maxParallelism: v.number(),
  onDeliveryHandle: v.optional(v.string()),
  providers: v.array(v.object({ handle: v.string(), provider: v.string() })),
  scrub: v.boolean(),
});
/** Send settings. */
export type SendConfig = Infer<typeof sendConfig>;

/** What `send` returns for one message. */
export const sendResultView = v.object({
  deduplicated: v.boolean(),
  deliveries: v.number(),
  messageId: v.string(),
});

/**
 * What a sender returns for one delivery. A custom provider's action must
 * return one of these; a throw or timeout counts as `retry`.
 */
export const sendResult = v.union(
  v.object({
    httpStatus: v.optional(v.number()),
    providerMessageId: v.optional(v.string()),
    status: v.literal("sent"),
  }),
  v.object({
    code: v.optional(v.string()),
    delayMs: v.optional(v.number()),
    httpStatus: v.optional(v.number()),
    status: v.literal("retry"),
  }),
  v.object({
    code: v.optional(v.string()),
    httpStatus: v.optional(v.number()),
    invalidSince: v.optional(v.number()),
    status: v.literal("invalid"),
  }),
  v.object({
    code: v.optional(v.string()),
    httpStatus: v.optional(v.number()),
    status: v.literal("failed"),
  }),
);
/** One sender result. */
export type SendResult = Infer<typeof sendResult>;

/**
 * What the internal send action returns: a sender result, or `skip` when the
 * delivery is no longer queued. An `invalid` answer also carries the
 * `addressHash` the job sent to, so a device whose address changed since is
 * not invalidated.
 */
export const deliverOutcome = v.union(
  sendResult,
  v.object({
    addressHash: v.string(),
    code: v.optional(v.string()),
    httpStatus: v.optional(v.number()),
    invalidSince: v.optional(v.number()),
    status: v.literal("invalid"),
  }),
  v.object({ status: v.literal("skip") }),
);
/** Send action outcome. */
export type DeliverOutcome = Infer<typeof deliverOutcome>;

/** Arguments a custom provider's action receives: one notification to one address. */
export const customSendArgs = v.object({
  address: v.string(),
  attempt: v.number(),
  body: v.optional(v.string()),
  data: data,
  deliveryId: v.string(),
  messageId: v.string(),
  options: messageOptions,
  provider: v.string(),
  title: v.optional(v.string()),
});
/** Custom sender arguments. */
export type CustomSendArgs = Infer<typeof customSendArgs>;

/** The event the `onDelivery` hook receives once per finished delivery. Carries no content. */
export const deliveryEvent = v.object({
  at: v.number(),
  deliveryId: v.string(),
  deviceId: v.string(),
  errorCode: v.optional(v.string()),
  messageId: v.string(),
  platform: platform,
  provider: v.optional(v.string()),
  status: finalDeliveryStatus,
});
/** Delivery hook event. */
export type DeliveryEvent = Infer<typeof deliveryEvent>;

/** A device as queries return it. The address is never returned. */
export const deviceView = v.object({
  appRef: v.string(),
  deviceId: v.string(),
  installRef: v.optional(v.string()),
  invalidCode: v.optional(v.string()),
  lastSeenAt: v.number(),
  locale: v.optional(v.string()),
  platform: platform,
  provider: v.optional(v.string()),
  status: deviceStatus,
  subjectRef: v.string(),
});
/** Device view. */
export type DeviceView = Infer<typeof deviceView>;

/** A delivery as queries return it. */
export const deliveryView = v.object({
  attempts: v.number(),
  deliveryId: v.string(),
  deviceId: v.string(),
  errorCode: v.optional(v.string()),
  httpStatus: v.optional(v.number()),
  nextAttemptAt: v.optional(v.number()),
  platform: platform,
  provider: v.optional(v.string()),
  providerMessageId: v.optional(v.string()),
  sentAt: v.optional(v.number()),
  status: deliveryStatus,
  updatedAt: v.number(),
});
/** Delivery view. */
export type DeliveryView = Infer<typeof deliveryView>;

/** A message and its deliveries. Title, body and data are never returned. */
export const messageStatus = v.object({
  createdAt: v.number(),
  deliveries: v.array(deliveryView),
  expiresAt: v.number(),
  messageId: v.string(),
  scrubbedAt: v.optional(v.number()),
});
/** Message status. */
export type MessageStatus = Infer<typeof messageStatus>;

/** A message summary for subject listings. */
export const messageSummary = v.object({
  createdAt: v.number(),
  expiresAt: v.number(),
  failed: v.number(),
  invalid: v.number(),
  messageId: v.string(),
  queued: v.number(),
  scrubbedAt: v.optional(v.number()),
  sent: v.number(),
});
/** Message summary. */
export type MessageSummary = Infer<typeof messageSummary>;

/** APNs target for one delivery, copied from the app config at fan-out. */
export const apnsTarget = v.object({
  environment: apnsEnvironment,
  topic: v.string(),
});
