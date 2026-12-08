// Package test. Run after `pnpm build`.
// 1. The tarball file list: docs consumers and coding agents read from
//    node_modules ship, contributor-only files do not, and llms.txt links
//    resolve inside the tarball.
// 2. The packed tarball installs in a throwaway consumer (low end of the convex
//    peer range) under the repo's release-age gate, every entry point imports
//    or type-checks under strict settings, and the `./test` helper mounts the
//    component in convex-test beside a host table of its own.
// 3. The installed docs pass the documentation contract
//    (check-documentation.mjs), and every `ts` example in README.md and
//    docs/API.md type-checks in a stub Convex host; the README's test example
//    runs under vitest.
import { execFileSync, spawn } from "node:child_process";
import console from "node:console";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { clearTimeout, setTimeout } from "node:timers";

import {
  checkDocumentation,
  convexHost,
  writeHost,
} from "./check-documentation.mjs";

const root = process.cwd();
const metadata = JSON.parse(readFileSync("package.json", "utf8"));
const { name, packageManager, version } = metadata;
if (typeof name !== "string" || typeof version !== "string")
  throw new Error("invalid package metadata");
if (
  !existsSync("dist/client/index.js") ||
  !existsSync("dist/component/convex.config.js")
) {
  throw new Error("dist/ is missing: run `pnpm build` first");
}
const releaseAge = readFileSync("pnpm-workspace.yaml", "utf8");
if (
  !/^minimumReleaseAge: \d+$/mu.test(releaseAge) ||
  !releaseAge.includes("minimumReleaseAgeExclude:")
) {
  throw new Error("pnpm-workspace.yaml lacks the release-age gate");
}

// --- 1. Tarball file list -------------------------------------------------
const REQUIRED = [
  "package.json",
  "README.md",
  "LICENSE",
  "CHANGELOG.md",
  "llms.txt",
  "docs/API.md",
  "src/client/index.ts",
  "src/test.ts",
  "dist/client/index.js",
  "dist/client/index.d.ts",
  "dist/component/convex.config.js",
  "dist/component/convex.config.d.ts",
  "dist/component/_generated/component.d.ts",
];
const FORBIDDEN = [
  /^AGENTS\.md$/,
  /^CLAUDE\.md$/,
  /^pnpm-workspace\.yaml$/,
  /^docs\/(?!API\.md$)/,
  /^specs\//,
  /^scripts\//,
  /^example\//,
  /\.(test|spec)\.[cm]?[jt]sx?$/,
  /(^|\/)testing\//,
];
const REPO_BLOB =
  /^https:\/\/github\.com\/vllnt\/convex-push\/blob\/[^/]+\/(.+)$/;

const MINUTE = 60_000;
const output = execFileSync("pnpm", ["pack", "--dry-run", "--json"], {
  encoding: "utf8",
  timeout: 3 * MINUTE,
});
/**
 * The file paths `pnpm pack --json` lists.
 * @param {string} json - The command's output.
 * @returns {string[]} The paths.
 */
const packedPaths = (json) => {
  /** @type {unknown} */
  const parsed = JSON.parse(json);
  /** @type {unknown[]} */
  const files =
    typeof parsed === "object" &&
    parsed !== null &&
    "files" in parsed &&
    Array.isArray(parsed.files)
      ? parsed.files
      : [];
  return files.map((file) =>
    typeof file === "object" && file !== null && "path" in file
      ? String(file.path)
      : "",
  );
};
const packed = new Set(packedPaths(output));

/** @type {string[]} */
const errors = [];
REQUIRED.filter((path) => !packed.has(path)).forEach((path) => {
  errors.push(`missing from tarball: ${path}`);
});
[...packed]
  .filter((path) => FORBIDDEN.some((pattern) => pattern.test(path)))
  .forEach((path) => {
    errors.push(`must not ship: ${path}`);
  });
[...readFileSync("llms.txt", "utf8").matchAll(/\]\(([^)\s]+)\)/g)]
  .map(([, target = ""]) => target)
  .forEach((target) => {
    const blob = REPO_BLOB.exec(target)?.[1];
    if (blob !== undefined && packed.has(blob)) {
      errors.push(`llms.txt: ${target} ships in the tarball; link ./${blob}`);
    }
    if (/^[a-z]+:/i.test(target) || target.startsWith("#")) return;
    const path = (target.split("#")[0] ?? "").replace(/^\.\//, "");
    if (!packed.has(path))
      errors.push(`llms.txt: ${target} is not in the tarball`);
  });

if (errors.length > 0) {
  errors.forEach((error) => {
    console.error(`FAIL ${error}`);
  });
  process.exitCode = 1;
} else {
  console.info(
    `OK    package: ${packed.size} files, required files present, llms.txt links resolve`,
  );

  // --- 2. Install and use the packed tarball --------------------------------
  const tarball = `${name.replace("@", "").replace("/", "-")}-${version}.tgz`;
  const temporary = mkdtempSync(join(tmpdir(), "push-consumer-"));
  const cleanup = () => {
    rmSync(temporary, { force: true, maxRetries: 3, recursive: true });
  };
  const GRACE_MS = 5000;
  /** @param {number} pid @param {NodeJS.Signals} signal */
  const killGroup = (pid, signal) => {
    try {
      process.kill(-pid, signal);
    } catch (error) {
      // ESRCH: the group is already gone.
      if (error?.code !== "ESRCH")
        console.warn(`could not signal process group ${pid}: ${String(error)}`);
    }
  };
  /** The running child: `stop` signals its process group and settles once the group exits. */
  /** @type {{ stop: (reason: string, signal: NodeJS.Signals) => void } | undefined} */
  let active;
  /** Exit code once SIGINT or SIGTERM arrived. */
  /** @type {number | undefined} */
  let interrupted;
  // Children run in their own process group (they do not get the terminal's
  // Ctrl-C), so these handlers forward the signal to the whole group.
  /** @type {[NodeJS.Signals, number][]} */
  const signals = [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ];
  signals.forEach(([signal, code]) => {
    process.on(signal, () => {
      if (interrupted !== undefined) return;
      interrupted = code;
      if (active) active.stop(`stopped by ${signal}`, signal);
      else {
        cleanup();
        process.exit(code);
      }
    });
  });
  /**
   * Time limit and signal forwarding for one child. `stop` signals the child's
   * process group, then sends SIGKILL after GRACE_MS.
   * @param {import("node:child_process").ChildProcess} child
   * @param {number} minutes
   */
  const guardChild = (child, minutes) => {
    /** @type {string | undefined} */
    let stopped;
    /** @type {NodeJS.Timeout | undefined} */
    let force;
    /** @param {string} reason @param {NodeJS.Signals} signal */
    const stop = (reason, signal) => {
      if (stopped !== undefined || child.pid === undefined) return;
      stopped = reason;
      const pid = child.pid;
      killGroup(pid, signal);
      force = setTimeout(() => {
        killGroup(pid, "SIGKILL");
      }, GRACE_MS);
    };
    const limit = setTimeout(() => {
      stop(`timed out after ${minutes} min`, "SIGTERM");
    }, minutes * MINUTE);
    active = { stop };
    return {
      settle: () => {
        clearTimeout(limit);
        clearTimeout(force);
        active = undefined;
      },
      stopped: () => stopped,
    };
  };
  /**
   * Run a command in its own process group. On its time limit or a signal the
   * whole group gets SIGTERM (or the signal), then SIGKILL after GRACE_MS.
   * Whatever is left in the group is killed once the leader exits, whatever its
   * exit, so a hang cannot block and a leftover process cannot leak.
   * @param {string} command
   * @param {string[]} commandArguments
   * @param {{ cwd?: string, minutes: number }} limits
   * @returns {Promise<void>}
   */
  const run = (command, commandArguments, { cwd = temporary, minutes }) =>
    new Promise((resolve, reject) => {
      const child = spawn(command, commandArguments, {
        cwd,
        detached: true,
        stdio: "inherit",
      });
      const guard = guardChild(child, minutes);
      child.once("error", (error) => {
        guard.settle();
        reject(error);
      });
      child.once("exit", (code, signal) => {
        guard.settle();
        if (child.pid !== undefined) killGroup(child.pid, "SIGKILL");
        const stopped = guard.stopped();
        if (stopped === undefined && code === 0) resolve();
        else
          reject(
            new Error(
              `${command} ${commandArguments.join(" ")} failed (${stopped ?? signal ?? `exit ${String(code)}`})`,
            ),
          );
      });
    });
  /** @param {Record<string, string>} files */
  const write = (files) => {
    Object.entries(files).forEach(([path, text]) => {
      mkdirSync(dirname(join(temporary, path)), { recursive: true });
      writeFileSync(join(temporary, path), text);
    });
  };
  /** @param {"ESNext" | "NodeNext"} module @param {string[]} files */
  const typecheck = (module, files) =>
    run(
      "pnpm",
      [
        "exec",
        "tsc",
        "--noEmit",
        "--strict",
        "--module",
        module,
        "--moduleResolution",
        module === "NodeNext" ? "NodeNext" : "Bundler",
        "--target",
        "ES2022",
        "--lib",
        "ES2023,DOM",
        "--types",
        "vite/client,node",
        ...files,
      ],
      { minutes: 3 },
    );

  try {
    await run("pnpm", ["pack", "--pack-destination", temporary], {
      cwd: root,
      minutes: 3,
    });
    write({
      "package.json": JSON.stringify({
        packageManager,
        pnpm: { ignoredBuiltDependencies: ["esbuild"] },
        private: true,
        type: "module",
      }),
      // No lockfile here, so pnpm picks versions itself: the repo's release-age gate
      // (pnpm 10 reads it from this file, not from package.json) applies as is.
      "pnpm-workspace.yaml": releaseAge,
    });
    // Low end of the convex peer range; the test toolchain a consumer would use.
    await run(
      "pnpm",
      [
        "add",
        join(temporary, tarball),
        "convex@1.47.0",
        "convex-test@0.0.73",
        "typescript@5.9.3",
        "vite@8.3.8",
        "vitest@5.1.1",
        "@edge-runtime/vm@5.0.0",
        "@types/node@22.20.2",
      ],
      { minutes: 5 },
    );

    // Agents read the bundled docs from node_modules, so they must install.
    const installed = join(temporary, "node_modules", name);
    const documents = [
      "README.md",
      "CHANGELOG.md",
      "LICENSE",
      "llms.txt",
      "docs/API.md",
    ];
    const missing = documents.filter(
      (file) => !existsSync(join(installed, file)),
    );
    if (missing.length > 0)
      throw new Error(`installed package is missing ${missing.join(", ")}`);

    // Docs contract on what consumers receive, then the doc examples in a stub host.
    const examples = checkDocumentation(installed, temporary);
    const documentationHost = "docs-host";
    const documentationFiles = writeHost(
      join(temporary, documentationHost),
      convexHost(installed, examples),
      examples,
    ).map((file) => join(documentationHost, file));
    console.log(`OK    docs contract: ${examples.length} examples to compile`);

    // Runtime entry points in plain Node. `./test` needs Vite and runs under vitest
    // below. `./convex.config` calls `use()`, which throws outside the Convex runtime
    // (also under vitest), so its runtime path is only resolved here, not executed,
    // and the consumer type-checks it with `app.use(config)`. `./_generated/component`
    // is types-only: when it gains a runtime path, that path must exist too.
    await run(
      "node",
      [
        "--input-type=module",
        "-e",
        `
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
const runtime = { "${name}/convex.config": true, "${name}/convex.config.js": true, "${name}/_generated/component": false, "${name}/_generated/component.js": false };
for (const [entry, required] of Object.entries(runtime)) {
  let url;
  try {
    url = import.meta.resolve(entry);
  } catch (error) {
    if (!required && error.code === "ERR_PACKAGE_PATH_NOT_EXPORTED") continue;
    throw error;
  }
  if (!existsSync(fileURLToPath(url))) throw new Error(entry + " resolves to a missing file: " + url);
}
const client = await import("${name}");
const meta = (await import("${name}/package.json", { with: { type: "json" } })).default;
if (typeof client.Push !== "function" || typeof client.deviceAddress !== "object" || meta.name !== "${name}")
  throw new Error("missing export");
`,
      ],
      { minutes: 1 },
    );

    write({
      // Strict consumer: the client surface, both component type paths, the config.
      "consumer.ts": `
import { Push, deliveryEvent, type DeliveryEvent, type DeviceAddress, type PushOptions } from "${name}";
import type { ComponentApi } from "${name}/_generated/component";
import type { ComponentApi as ComponentApiJs } from "${name}/_generated/component.js";
import config from "${name}/convex.config";
import configJs from "${name}/convex.config.js";
import { defineApp } from "convex/server";
declare const component: ComponentApi;
const sameApi: ComponentApiJs = component;
const options: PushOptions = { apps: { ios: { platform: "apns", topic: "com.example.app", environment: "production" } } };
const push = new Push(sameApi, options);
const address: DeviceAddress = { platform: "apns", token: "t" };
const app = defineApp();
app.use(config);
app.use(configJs, { name: "pushPartner" });
export const describe = (event: DeliveryEvent): string => event.status;
void push; void address; void deliveryEvent;
`,
      // The part of `convex codegen` output the test needs: one mount of the component.
      "convex/_generated/api.ts": `
import type { ComponentApi } from "${name}/_generated/component";
import { componentsGeneric } from "convex/server";
export const components = componentsGeneric() as unknown as { push: ComponentApi };
`,
      // register(t) at runtime beside a host table, then a real call through the client.
      "convex/host.test.ts": `
/// <reference types="vite/client" />
import { Push } from "${name}";
import { register } from "${name}/test";
import { convexTest } from "convex-test";
import { expect, test } from "vitest";
import { components } from "./_generated/api";
import schema from "./schema";

test("the installed package mounts beside a host table and registers a device", async () => {
  const t = convexTest(schema, import.meta.glob("./**/*.ts"));
  register(t);
  const push = new Push(components.push, { apps: { android: { platform: "fcm" } } });
  await t.run(async (ctx) => {
    await ctx.db.insert("notes", { body: "host row" });
  });
  const result = await t.run(async (ctx) =>
    push.register(ctx, { subjectRef: "user_1", appRef: "android", address: { platform: "fcm", token: "t1" } }),
  );
  expect(result.created).toBe(true);
  const devices = await t.run(async (ctx) => push.listDevices(ctx, { subjectRef: "user_1" }));
  expect(devices.map((device) => device.deviceId)).toEqual([result.deviceId]);
  const notes = await t.run(async (ctx) => ctx.db.query("notes").collect());
  expect(notes.map((note) => note.body)).toEqual(["host row"]);
});
`,
      "convex/schema.ts": `
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
export default defineSchema({ notes: defineTable({ body: v.string() }) });
`,
      // register accepts a host schema with its own tables and a custom mount name.
      "registration.ts": `
import { register } from "${name}/test";
import { convexTest } from "convex-test";
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
const host = defineSchema({ notes: defineTable({ body: v.string() }) });
register(convexTest(host, {}), "custom");
`,
      "vitest.config.mts": `
import { defineConfig } from "vitest/config";
export default defineConfig({
  test: { environment: "edge-runtime", server: { deps: { inline: ["convex-test", "${name}"] } } },
});
`,
    });
    await typecheck("ESNext", [
      "consumer.ts",
      "registration.ts",
      "convex/host.test.ts",
    ]);
    // Doc examples, compiled on their own: each stub host has its own `_generated`.
    await typecheck("ESNext", documentationFiles);
    // `./test` ships TypeScript source, so it must also compile for NodeNext consumers.
    await typecheck("NodeNext", ["consumer.ts", "registration.ts"]);
    // Runs convex/host.test.ts and the README's test example under docs-host/.
    await run("pnpm", ["exec", "vitest", "run"], { minutes: 3 });
    console.log(
      `OK    package test: ${name}@${version} installs, imports, type-checks and mounts`,
    );
  } catch (error) {
    if (interrupted === undefined) throw error;
  } finally {
    cleanup();
  }
  if (interrupted !== undefined) process.exitCode = interrupted;
}
