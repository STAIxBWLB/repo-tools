import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const script = resolve(import.meta.dir, "../scripts/release-notes.ts");

function notes(changelog: string, tag: string) {
  const root = mkdtempSync(join(tmpdir(), "release-notes-"));
  try {
    writeFileSync(join(root, "CHANGELOG.md"), changelog);
    const result = spawnSync("node", [script, "notes.md"], {
      cwd: root, encoding: "utf8",
      env: { ...process.env, GITHUB_REF_NAME: tag, GITHUB_SERVER_URL: "https://github.com", GITHUB_REPOSITORY: "o/r", GITHUB_RUN_ID: "7" },
    });
    return { ...result, notes: result.status === 0 ? readFileSync(join(root, "notes.md"), "utf8") : "" };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const changelog = [
  "# Changelog", "",
  "## 0.2.0", "", "Example:", "", "~~~", "```", "## 0.1.9", "fake", "~~~", "",
  "## 0.1.9", "", "- real", "", "````", "## 0.1.8", "```", "still code", "````", "",
  "## 0.1.8", "", "```", "only fenced", "```", "",
].join("\n");

test("release notes take the version section and skip headings inside fences", () => {
  const result = notes(changelog, "v0.1.9");
  expect(result.status, result.stderr).toBe(0);
  expect(result.notes).toContain("npm install --save-dev --save-exact @staix/repo-tools@0.1.9");
  expect(result.notes).toContain("## Changes\n\n- real\n\n````\n## 0.1.8\n```\nstill code\n````\n\nPublished by [this release run](https://github.com/o/r/actions/runs/7)");
  expect(result.notes).not.toContain("fake");
});

test("release notes refuse a version that has no section outside a fence", () => {
  const fencedOnly = notes("# Changelog\n\n~~~\n```\n## 0.3.0\n- fake\n~~~\n", "v0.3.0");
  expect(fencedOnly.status).toBe(1);
  expect(fencedOnly.stderr).toContain("CHANGELOG.md has no '## 0.3.0' section with content");
  expect(notes(changelog, "v0.1.7").status).toBe(1);
  expect(notes("# Changelog\n\n## 0.1.7\n\n## 0.1.6\n- x\n", "v0.1.7").status).toBe(1);
  expect(notes("# Changelog\n\n## 0.1.7\n\n##\n- x\n", "v0.1.7").status).toBe(1);
  expect(notes("# Changelog\n\n<!--\n## 0.3.0\n- draft\n-->\n", "v0.3.0").status).toBe(1);
  expect(notes("# Changelog\n\n## 0.3.0\n\n<!-- note -->\n- real\n", "v0.3.0").notes).toContain("<!-- note -->\n- real");
  expect(notes("# Changelog\r\n\r\n```\r\n## 0.3.0\r\n- fake\r\n```\r\n", "v0.3.0").status).toBe(1);
});
