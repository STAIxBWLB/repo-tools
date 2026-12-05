import { readFileSync, writeFileSync } from "node:fs";

// Writes the GitHub release notes for GITHUB_REF_NAME from its `## <version>` section of CHANGELOG.md.
const [out] = process.argv.slice(2);
const tag = process.env.GITHUB_REF_NAME ?? "";
const version = tag.replace(/^v/, "");
if (!out || !version) throw new Error("Usage: GITHUB_REF_NAME=v<version> node scripts/release-notes.ts <output file>");

let fence: { char: string; length: number } | undefined;
let comment = false;
let section: string[] | undefined;
for (const line of readFileSync("CHANGELOG.md", "utf8").split(/\r?\n/)) {
  const body = line.replace(/^ {0,3}/, "");
  const marker = /^(`{3,}|~{3,})(.*)$/.exec(body);
  if (comment || (!fence && body.startsWith("<!--"))) {
    comment = !line.slice(comment ? 0 : line.indexOf("<!--") + 4).includes("-->");
  } else if (marker) {
    const [, run = "", rest = ""] = marker;
    if (!fence && !(run[0] === "`" && rest.includes("`"))) fence = { char: run[0] ?? "", length: run.length };
    else if (fence && run[0] === fence.char && run.length >= fence.length && !rest.trim()) fence = undefined;
  } else if (!fence && /^#{1,2}(\s|$)/.test(body)) {
    if (section) break;
    if (body.trim() === `## ${version}`) { section = []; continue; }
  }
  section?.push(line);
}
// ponytail: CommonMark fences, HTML comment blocks and ATX headings only; setext headings and indented code are not read as structure.

const changes = section?.join("\n").trim();
if (!changes) {
  throw new Error(`CHANGELOG.md has no '## ${version}' section with content; add it on main, then delete the tag ${tag} and tag again.`);
}
const run = `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`;
writeFileSync(out, `\`\`\`
npm install --save-dev --save-exact @staix/repo-tools@${version}
\`\`\`

## Changes

${changes}

Published by [this release run](${run}) through npm trusted publishing with an SLSA provenance attestation.
`);
console.log(`Release notes for ${tag} written to ${out}.`);
