// Release readiness: package.json holds a stable version, CHANGELOG.md has a
// dated `## [X.Y.Z] - YYYY-MM-DD` section for it, no heading says Unreleased,
// and the "Verify release tag" step of publish.yml would accept tag vX.Y.Z.
import console from "node:console";
import { readFileSync } from "node:fs";
import process from "node:process";

const STABLE = /^\d+\.\d+\.\d+$/u;
/** @type {string[]} */
const errors = [];
/** @type {unknown} */
const packageJson = JSON.parse(readFileSync("package.json", "utf8"));
const version =
  typeof packageJson === "object" &&
  packageJson !== null &&
  "version" in packageJson
    ? String(packageJson.version)
    : "undefined";
const changelog = readFileSync("CHANGELOG.md", "utf8");
const workflow = readFileSync(".github/workflows/publish.yml", "utf8");

if (!STABLE.test(version)) {
  errors.push(`package.json version ${version} is not a stable X.Y.Z`);
}
const headings = changelog.split("\n").filter((line) => line.startsWith("## "));
headings
  .filter((heading) => /unreleased/iu.test(heading))
  .forEach((heading) => {
    errors.push(`CHANGELOG.md heading says Unreleased: ${heading}`);
  });
const escaped = version.replaceAll(".", "\\.");
const dated = new RegExp(
  `^## \\[${escaped}\\] - (\\d{4})-(\\d{2})-(\\d{2})$`,
  "u",
);
const entry = headings.map((heading) => dated.exec(heading)).find(Boolean);
if (entry) {
  const [, year = "", month = "", day = ""] = entry;
  const ymd = `${year}-${month}-${day}`;
  const date = new Date(`${ymd}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== ymd) {
    errors.push(`CHANGELOG.md date ${ymd} is not a real date`);
  }
} else {
  errors.push(`CHANGELOG.md has no "## [${version}] - YYYY-MM-DD" heading`);
}
const firstVersion = headings
  .map((heading) => /^## \[([^\]]+)\]/u.exec(heading)?.[1])
  .find(Boolean);
if (firstVersion !== version)
  errors.push(
    `the newest CHANGELOG.md section is ${String(firstVersion)}, not ${version}`,
  );

// Each link reference `[X.Y.Z]: url` at the bottom, if the file uses them, names a heading.
[...changelog.matchAll(/^\[([^\]]+)\]: \S+$/gmu)]
  .map(([, reference = ""]) => reference)
  .filter(
    (reference) =>
      !headings.some((heading) => heading.startsWith(`## [${reference}]`)),
  )
  .forEach((reference) => {
    errors.push(`CHANGELOG.md link reference [${reference}] has no heading`);
  });

// The release guard: its checks must still be the ones mirrored here.
const step = workflow
  .split(/\n\s+- name: /u)
  .find((block) => block.startsWith("Verify release tag"));
if (step) {
  const guard = {
    "changelog entry check": 'grep -qF "## [$VERSION]" CHANGELOG.md',
    "stable semver check": String.raw`[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]`,
    "tag check": '[ "$TAG" = "v$VERSION" ]',
  };
  Object.entries(guard)
    .filter(([, text]) => !step.includes(text))
    .forEach(([name, text]) => {
      errors.push(
        `publish.yml "Verify release tag" lost its ${name} (${text}); update scripts/check-release.mjs with it`,
      );
    });
  // What the guard extracts as release notes must not be empty: the lines
  // after this version's heading, up to the next version heading.
  const lines = changelog.split("\n");
  const start = lines.findIndex((line) => line.startsWith(`## [${version}]`));
  const rest = start === -1 ? [] : lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith("## ["));
  const notes = end === -1 ? rest : rest.slice(0, end);
  if (notes.join("").trim() === "")
    errors.push(
      `the CHANGELOG.md section for ${version} is empty, so the release notes would be`,
    );
} else {
  errors.push('publish.yml has no "Verify release tag" step');
}

if (errors.length > 0) {
  errors.forEach((error) => {
    console.error(`FAIL ${error}`);
  });
  process.exitCode = 1;
} else {
  console.info(
    `OK    release: ${version} is stable, CHANGELOG.md "${entry?.[0] ?? ""}" matches, the release guard accepts v${version}`,
  );
}
