// Release readiness: package.json holds a stable version, CHANGELOG.md has a
// dated `## [X.Y.Z] - YYYY-MM-DD` section for it, no heading says Unreleased,
// and the "Verify release tag" step of publish.yml would accept tag vX.Y.Z.
import { readFileSync } from "node:fs";
import process from "node:process";

const STABLE = /^\d+\.\d+\.\d+$/u;
const errors = [];
const { version } = JSON.parse(readFileSync("package.json", "utf8"));
const changelog = readFileSync("CHANGELOG.md", "utf8");
const workflow = readFileSync(".github/workflows/publish.yml", "utf8");

if (typeof version !== "string" || !STABLE.test(version)) {
  errors.push(`package.json version ${String(version)} is not a stable X.Y.Z`);
}
const headings = changelog.split("\n").filter((line) => line.startsWith("## "));
for (const heading of headings) {
  if (/unreleased/iu.test(heading)) errors.push(`CHANGELOG.md heading says Unreleased: ${heading}`);
}
const escaped = String(version).replaceAll(".", "\\.");
const dated = new RegExp(`^## \\[${escaped}\\] - (\\d{4})-(\\d{2})-(\\d{2})$`, "u");
const entry = headings.map((heading) => dated.exec(heading)).find(Boolean);
if (!entry) {
  errors.push(`CHANGELOG.md has no "## [${version}] - YYYY-MM-DD" heading`);
} else {
  const [, y, m, d] = entry;
  const date = new Date(`${y}-${m}-${d}T00:00:00Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== `${y}-${m}-${d}`) {
    errors.push(`CHANGELOG.md date ${y}-${m}-${d} is not a real date`);
  }
}
const firstVersion = headings.map((heading) => /^## \[([^\]]+)\]/u.exec(heading)?.[1]).find(Boolean);
if (firstVersion !== version) errors.push(`the newest CHANGELOG.md section is ${String(firstVersion)}, not ${version}`);

// Each link reference `[X.Y.Z]: url` at the bottom, if the file uses them, names a heading.
for (const [, ref] of changelog.matchAll(/^\[([^\]]+)\]: \S+$/gmu)) {
  if (!headings.some((heading) => heading.startsWith(`## [${ref}]`))) errors.push(`CHANGELOG.md link reference [${ref}] has no heading`);
}

// The release guard: its checks must still be the ones mirrored here.
const step = workflow.split(/\n\s+- name: /u).find((block) => block.startsWith("Verify release tag"));
if (!step) {
  errors.push('publish.yml has no "Verify release tag" step');
} else {
  const guard = {
    "stable semver check": String.raw`[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]`,
    "tag check": '[ "$TAG" = "v$VERSION" ]',
    "changelog entry check": 'grep -qF "## [$VERSION]" CHANGELOG.md',
  };
  for (const [name, text] of Object.entries(guard)) {
    if (!step.includes(text)) errors.push(`publish.yml "Verify release tag" lost its ${name} (${text}); update scripts/check-release.mjs with it`);
  }
  // What the guard extracts as release notes must not be empty.
  const notes = [];
  let inside = false;
  for (const line of changelog.split("\n")) {
    if (line.startsWith(`## [${version}]`)) inside = true;
    else if (line.startsWith("## [")) inside = false;
    else if (inside) notes.push(line);
  }
  if (notes.join("").trim() === "") errors.push(`the CHANGELOG.md section for ${version} is empty, so the release notes would be`);
}

if (errors.length > 0) {
  for (const error of errors) console.error(`FAIL ${error}`);
  process.exit(1);
}
console.log(`OK    release: ${version} is stable, CHANGELOG.md "${entry?.[0] ?? ""}" matches, the release guard accepts v${version}`);
