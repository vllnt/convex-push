import { defineApp } from "convex/server";
import { v } from "convex/values";

import push from "../../src/component/convex.config.js";

const app = defineApp({
  env: {
    // eslint-disable-next-line @typescript-eslint/naming-convention -- Convex environment variable name, set on the deployment
    APNS_KEY_ID: v.optional(v.string()),
    // eslint-disable-next-line @typescript-eslint/naming-convention -- Convex environment variable name, set on the deployment
    APNS_KEY_P8: v.optional(v.string()),
    // eslint-disable-next-line @typescript-eslint/naming-convention -- Convex environment variable name, set on the deployment
    APNS_TEAM_ID: v.optional(v.string()),
    // eslint-disable-next-line @typescript-eslint/naming-convention -- Convex environment variable name, set on the deployment
    FCM_SERVICE_ACCOUNT_JSON: v.optional(v.string()),
    // eslint-disable-next-line @typescript-eslint/naming-convention -- Convex environment variable name, set on the deployment
    VAPID_PRIVATE_KEY: v.optional(v.string()),
    // eslint-disable-next-line @typescript-eslint/naming-convention -- Convex environment variable name, set on the deployment
    VAPID_PUBLIC_KEY: v.optional(v.string()),
    // eslint-disable-next-line @typescript-eslint/naming-convention -- Convex environment variable name, set on the deployment
    VAPID_SUBJECT: v.optional(v.string()),
  },
});

app.use(push, {
  env: {
    // eslint-disable-next-line @typescript-eslint/naming-convention -- the push component reads this environment variable by this name
    APNS_KEY_ID: app.env.APNS_KEY_ID,
    // eslint-disable-next-line @typescript-eslint/naming-convention -- the push component reads this environment variable by this name
    APNS_KEY_P8: app.env.APNS_KEY_P8,
    // eslint-disable-next-line @typescript-eslint/naming-convention -- the push component reads this environment variable by this name
    APNS_TEAM_ID: app.env.APNS_TEAM_ID,
    // eslint-disable-next-line @typescript-eslint/naming-convention -- the push component reads this environment variable by this name
    FCM_SERVICE_ACCOUNT_JSON: app.env.FCM_SERVICE_ACCOUNT_JSON,
    // eslint-disable-next-line @typescript-eslint/naming-convention -- the push component reads this environment variable by this name
    VAPID_PRIVATE_KEY: app.env.VAPID_PRIVATE_KEY,
    // eslint-disable-next-line @typescript-eslint/naming-convention -- the push component reads this environment variable by this name
    VAPID_PUBLIC_KEY: app.env.VAPID_PUBLIC_KEY,
    // eslint-disable-next-line @typescript-eslint/naming-convention -- the push component reads this environment variable by this name
    VAPID_SUBJECT: app.env.VAPID_SUBJECT,
  },
});

/** A second mount: its own registry and queue, for a second Apple team or Firebase project. */
app.use(push, { env: {}, name: "pushPartner" });

export default app;
