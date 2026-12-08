import {
  createFunctionHandle,
  type FunctionReference,
  type FunctionVisibility,
  type GenericActionCtx,
  type GenericDataModel,
  type GenericMutationCtx,
  type GenericQueryCtx,
} from "convex/server";
import { ConvexError } from "convex/values";

import type { ComponentApi } from "../component/_generated/component.js";
import type {
  AppConfig,
  CustomSendArgs,
  DeliveryEvent,
  DeviceAddress,
  DeviceView,
  MessageStatus,
  MessageSummary,
  SendConfig,
  SendInput,
} from "../component/validators.js";
import {
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_MAX_PARALLELISM,
  DEFAULT_PRUNE_BATCH,
  DEFAULT_RETENTION_MS,
  type DeviceStatus,
} from "../shared.js";

export type {
  AppConfig,
  CustomSendArgs,
  DeliveryEvent,
  DeliveryView,
  DeviceAddress,
  DeviceView,
  MessageStatus,
  MessageSummary,
  Overrides,
  PushData,
  SendInput,
  SendResult,
} from "../component/validators.js";
export {
  appConfig,
  customSendArgs,
  data,
  deliveryEvent,
  deliveryView,
  deviceAddress,
  deviceView,
  messageStatus,
  messageSummary,
  overrides,
  sendResult,
} from "../component/validators.js";
export * from "../shared.js";

/** A context that can run component mutations. */
export type RunMutationCtx = Pick<
  GenericMutationCtx<GenericDataModel>,
  "runMutation"
>;
/** A context that can run component queries. */
export type RunQueryCtx = Pick<GenericQueryCtx<GenericDataModel>, "runQuery">;
/** Any context that can run component queries (query, mutation or action). */
export type AnyQueryCtx =
  Pick<GenericActionCtx<GenericDataModel>, "runQuery"> | RunQueryCtx;

/** A host action that sends one notification for a custom provider. */
export type CustomSender = FunctionReference<
  "action",
  FunctionVisibility,
  CustomSendArgs
>;
/** A host mutation told once per finished delivery. */
export type DeliveryHook = FunctionReference<
  "mutation",
  FunctionVisibility,
  DeliveryEvent
>;

/** Settings of one mount. Only `apps` is required. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- published interface (dist/client/index.d.ts); a type alias would drop declaration merging for consumers
export interface PushOptions {
  /** What each `appRef` means: platform, and for APNs the bundle id and Apple host. */
  apps: Readonly<Record<string, AppConfig>>;
  /** Time to live when a send gives none. Default one day. */
  defaultTtlSeconds?: number;
  /** Attempts per delivery. Default 5. */
  maxAttempts?: number;
  /** Sends in flight per provider queue. Default 10. */
  maxParallelism?: number;
  /** Host mutation run once per delivery when it reaches sent, failed or invalid. */
  onDelivery?: DeliveryHook;
  /** Custom providers by name, each with the host action that sends. */
  providers?: Readonly<Record<string, { send: CustomSender }>>;
  /** Retention used by {@link Push.prune}. Default 30 days. */
  retentionMs?: number;
  /** Erase title, body and data once every delivery has finished. Default true. */
  scrubContent?: boolean;
}

/** One message to send. */
export type SendMessage = SendInput;

/** Arguments of {@link Push.register}. */
// eslint-disable-next-line @typescript-eslint/consistent-type-definitions -- published interface (dist/client/index.d.ts); a type alias would drop declaration merging for consumers
export interface RegisterArgs {
  address: DeviceAddress;
  appRef: string;
  installRef?: string;
  locale?: string;
  subjectRef: string;
}

function clientError(
  code: "INVALID_DATA" | "PLATFORM_MISMATCH" | "UNKNOWN_APP",
  message: string,
): never {
  throw new ConvexError({ code, message });
}

/** Convex field names are printable ASCII and must not start with `$`. */
const PRINTABLE_ASCII = /^[\u0020-\u007E]*$/;

/**
 * Refuse `data` keys Convex cannot store. Convex rejects them while passing
 * the arguments, before the component can answer with a coded error.
 */
function checkDataKeys(message: SendMessage): void {
  const bad = Object.keys(message.data ?? {}).find(
    (key) => key.startsWith("$") || !PRINTABLE_ASCII.test(key),
  );
  if (bad !== undefined)
    clientError(
      "INVALID_DATA",
      `data key ${JSON.stringify(bad)} must be printable ASCII and must not start with "$"`,
    );
}

/**
 * Typed entry point to a mounted push component.
 *
 * @example
 * const push = new Push(components.push, {
 *   apps: { ios: { platform: "apns", topic: "com.example.app", environment: "production" } },
 * });
 * await push.send(ctx, { to: { subjectRef: userId }, title: "Support replied", body: preview });
 * @see https://oss.vllnt.com/packages/convex-push
 */
export class Push {
  /**
   * @param component - `components.push` from the host's `_generated/api`.
   * @param options - Apps, providers, hook and defaults.
   */
  constructor(
    public readonly component: ComponentApi,
    private readonly options: PushOptions,
  ) {}

  private async config(): Promise<SendConfig> {
    const providers = await Promise.all(
      Object.entries(this.options.providers ?? {}).map(
        async ([provider, { send }]) => ({
          handle: await createFunctionHandle(send),
          provider,
        }),
      ),
    );
    return {
      apps: Object.entries(this.options.apps).map(([appRef, app]) => ({
        app,
        appRef,
      })),
      providers,
      ...(this.options.onDelivery
        ? {
            onDeliveryHandle: await createFunctionHandle(
              this.options.onDelivery,
            ),
          }
        : {}),
      maxAttempts: this.options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS,
      maxParallelism: this.options.maxParallelism ?? DEFAULT_MAX_PARALLELISM,
      scrub: this.options.scrubContent ?? true,
    };
  }

  private withDefaults(message: SendMessage): SendMessage {
    checkDataKeys(message);
    const ttlSeconds = message.ttlSeconds ?? this.options.defaultTtlSeconds;
    return ttlSeconds === undefined ? message : { ...message, ttlSeconds };
  }

  /**
   * Register or refresh a device. The host resolves `subjectRef` from its own auth.
   * @param ctx - A mutation context.
   * @param args - Owner, app, address and optional install id and locale.
   * @returns The device id and whether a new row was created.
   * @throws `UNKNOWN_APP` when `appRef` is not in `apps`; `PLATFORM_MISMATCH` when the address does not fit the app.
   */
  async register(
    ctx: RunMutationCtx,
    args: RegisterArgs,
  ): Promise<{ created: boolean; deviceId: string }> {
    const app = Object.hasOwn(this.options.apps, args.appRef)
      ? this.options.apps[args.appRef]
      : undefined;
    if (!app)
      return clientError(
        "UNKNOWN_APP",
        `appRef "${args.appRef}" is not configured`,
      );
    const fits =
      app.platform === args.address.platform &&
      (app.platform !== "custom" ||
        (args.address.platform === "custom" &&
          args.address.provider === app.provider));
    if (!fits)
      return clientError(
        "PLATFORM_MISMATCH",
        `the address does not fit appRef "${args.appRef}"`,
      );
    return ctx.runMutation(this.component.mutations.register, { ...args });
  }

  /**
   * Remove a device, for example on logout.
   * @param ctx - A mutation context.
   * @param args - `deviceId` or `address`, and optionally the owner to check.
   * @returns Whether a device was removed.
   */
  async unregister(
    ctx: RunMutationCtx,
    args:
      | { address: DeviceAddress; subjectRef?: string }
      | { deviceId: string; subjectRef?: string },
  ): Promise<{ removed: boolean }> {
    return ctx.runMutation(this.component.mutations.unregister, args);
  }

  /**
   * Pause or resume one device.
   * @param ctx - A mutation context.
   * @param args - Device, new status, and optionally the owner to check.
   * @returns Whether the device was updated.
   */
  async setDeviceStatus(
    ctx: RunMutationCtx,
    args: {
      deviceId: string;
      status: Exclude<DeviceStatus, "invalid">;
      subjectRef?: string;
    },
  ): Promise<{ updated: boolean }> {
    return ctx.runMutation(this.component.mutations.setDeviceStatus, args);
  }

  /**
   * List a subject's devices. Addresses are never returned.
   * @param ctx - Any context that can run queries.
   * @param args - Owner, optional status filter and limit (default 20, max 100).
   * @returns Device views.
   */
  async listDevices(
    ctx: AnyQueryCtx,
    args: { limit?: number; status?: DeviceStatus; subjectRef: string },
  ): Promise<DeviceView[]> {
    return ctx.runQuery(this.component.queries.listDevices, args);
  }

  // eslint-disable-next-line write-good-comments/write-good-comments -- this TSDoc ships in the published .d.ts, so its wording stays
  /**
   * Enqueue one message. Call it from a mutation: if the mutation fails, nothing is queued.
   * @param ctx - A mutation context.
   * @param message - Recipient, content, options, overrides and idempotency key.
   * @returns The message id, how many deliveries were created, and whether the idempotency key matched an earlier send.
   */
  async send(
    ctx: RunMutationCtx,
    message: SendMessage,
  ): Promise<{ deduplicated: boolean; deliveries: number; messageId: string }> {
    return ctx.runMutation(this.component.mutations.send, {
      config: await this.config(),
      message: this.withDefaults(message),
    });
  }

  /**
   * Enqueue up to 100 messages and 100 deliveries in one transaction. Over
   * that it throws `INVALID_ARGUMENT` and queues nothing.
   * @param ctx - A mutation context.
   * @param messages - The messages.
   * @returns One result per message, in order.
   */
  async sendBatch(
    ctx: RunMutationCtx,
    messages: SendMessage[],
  ): Promise<
    { deduplicated: boolean; deliveries: number; messageId: string }[]
  > {
    return ctx.runMutation(this.component.mutations.sendBatch, {
      config: await this.config(),
      messages: messages.map((m) => this.withDefaults(m)),
    });
  }

  /**
   * A message's delivery state. Reactive in a query. Never returns content.
   * @param ctx - Any context that can run queries.
   * @param messageId - The id `send` returned.
   * @returns The status, or `null` for an unknown id.
   */
  async status(
    ctx: AnyQueryCtx,
    messageId: string,
  ): Promise<MessageStatus | null> {
    return ctx.runQuery(this.component.queries.status, { messageId });
  }

  /**
   * A subject's recent messages, newest first, with delivery counts.
   * @param ctx - Any context that can run queries.
   * @param args - Subject and optional limit (default 20, max 100).
   * @returns Message summaries.
   */
  async listBySubject(
    ctx: AnyQueryCtx,
    args: { limit?: number; subjectRef: string },
  ): Promise<MessageSummary[]> {
    return ctx.runQuery(this.component.queries.listBySubject, args);
  }

  // eslint-disable-next-line write-good-comments/write-good-comments -- this TSDoc ships in the published .d.ts, so its wording stays
  /**
   * Cancel a message's queued deliveries.
   * @param ctx - A mutation context.
   * @param messageId - The message.
   * @returns How many deliveries were cancelled.
   */
  async cancel(
    ctx: RunMutationCtx,
    messageId: string,
  ): Promise<{ cancelled: number }> {
    return ctx.runMutation(this.component.mutations.cancel, { messageId });
  }

  /**
   * Delete data older than the retention window. The component also runs this daily with the default window.
   * @param ctx - A mutation context.
   * @param args - Optional batch size.
   * @returns Rows deleted, and whether another pass was scheduled.
   */
  async prune(
    ctx: RunMutationCtx,
    args: { batch?: number } = {},
  ): Promise<{ deleted: number; more: boolean }> {
    return ctx.runMutation(this.component.mutations.prune, {
      batch: args.batch ?? DEFAULT_PRUNE_BATCH,
      retentionMs: this.options.retentionMs ?? DEFAULT_RETENTION_MS,
    });
  }
}
