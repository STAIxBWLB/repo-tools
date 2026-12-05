import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync, existsSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";

import { fixture } from "../fixtures/check-docs/repository.mjs";
import { alter, applyScenario } from "../fixtures/check-docs/scenarios.mjs";
import cases from "../fixtures/check-docs/cases.json";
import vaultMemConfig from "../fixtures/check-docs/copies/vault-mem.repo-tools.json";
import { checkDocs } from "../src/index.mjs";

const checker = resolve(import.meta.dir, "../bin/check-docs.mjs");

const check = (root: string, githubActions = "false", ...flags: string[]) => spawnSync("node", [checker, root, ...flags], {
  encoding: "utf8",
  env: { ...process.env, GITHUB_ACTIONS: githubActions },
});

const exportStamp = "a".repeat(40);

function writeSourceExport(root: string) {
  mkdirSync(join(root, "docs/reference"), { recursive: true });
  mkdirSync(join(root, "src"));
  for (const doc of vaultMemConfig.requiredDocuments) writeFileSync(join(root, doc), "Documentation\n");
  writeFileSync(join(root, "src/source.ts"), "Source\n");
  writeFileSync(join(root, "repo-tools.json"), JSON.stringify(vaultMemConfig));
  writeFileSync(join(root, "docs/verified.json"), JSON.stringify({
    schemaVersion: 1,
    documents: Object.fromEntries(vaultMemConfig.requiredDocuments.map(doc => [
      doc, { verifiedAgainst: exportStamp, paths: ["src/source.ts"] },
    ])),
  }));
}

test("an opted-in source export validates locally and reports unverified evidence", () => {
  const root = mkdtempSync(join(tmpdir(), "repo-tools-export-"));
  try {
    writeSourceExport(root);
    alter(root, manifest => { manifest.documents["README.md"].paths = ["src/source.*"]; });
    const text = check(root);
    expect(text.status).toBe(0);
    expect(text.stdout).toBe("docs: skipped: no Git checkout; run in a Git checkout with full history to verify source freshness\n");
    expect(text.stderr).toBe("");
    const noGit = spawnSync(process.execPath, [checker, root], {
      encoding: "utf8",
      env: { ...process.env, PATH: root },
    });
    expect(noGit.status).toBe(0);
    expect(noGit.stdout).toBe(text.stdout);

    const machine = check(root, "true", "--json");
    expect(machine.status).toBe(0);
    expect(machine.stderr).toBe("");
    expect(JSON.parse(machine.stdout)).toEqual({
      schemaVersion: 1,
      errors: 0,
      fresh: false,
      documents: [...vaultMemConfig.requiredDocuments].sort().map(path => ({
        path, state: "unverified", verifiedAgainst: exportStamp,
      })),
    });

    for (const flags of [["--require-fresh"], ["--committed"]]) {
      const strict = check(root, "false", ...flags);
      expect(strict.status).toBe(1);
      expect(strict.stderr).toContain("HEAD does not resolve; run from a Git checkout with full history (fetch-depth: 0)");
      expect(strict.stdout).toBe("");
    }
    const { allowSourceExport, ...config } = vaultMemConfig;
    expect(allowSourceExport).toBe(true);
    writeFileSync(join(root, "repo-tools.json"), JSON.stringify(config));
    const baseline = check(root);
    expect(baseline.status).toBe(1);
    expect(baseline.stderr).toContain("HEAD does not resolve");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("source export validation rejects invalid metadata and missing local evidence", () => {
  const root = mkdtempSync(join(tmpdir(), "repo-tools-export-invalid-"));
  try {
    writeSourceExport(root);
    const verifyError = (message: string) => {
      const result = check(root);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain(message);
    };

    alter(root, manifest => { manifest.schemaVersion = 2; });
    verifyError("invalid docs/verified.json schema");
    alter(root, manifest => {
      manifest.schemaVersion = 1;
      manifest.documents["README.md"].verifiedAgainst = "invalid";
    });
    verifyError("README.md: invalid verifiedAgainst stamp");
    alter(root, manifest => {
      manifest.documents["README.md"] = { verifiedAgainst: exportStamp, paths: ["src/missing*.ts"] };
    });
    verifyError("README.md: covered path no longer exists: src/missing*.ts");
    rmSync(join(root, "README.md"));
    verifyError("missing or invalid document: README.md");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an export matches Git pathspecs across directories without walking symlinks", () => fixture((root, _stamp, git) => {
  git("rm", "src/covered.ts", "src/unrelated.ts");
  mkdirSync(join(root, "src/a"), { recursive: true });
  writeFileSync(join(root, "src/a/b.ts"), "Nested source\n");
  git("add", "src");
  const coveredPaths = ["src/*.ts", "src/?[/][b-d].ts", "src/[!z]/*", "src/a"];
  const missingPaths = ["src/[z]/*", "src/a/b.ts*missing", "src/[a]"];
  for (const path of coveredPaths) expect(git("ls-files", "--", path), path).toBe("src/a/b.ts");
  for (const path of missingPaths) expect(git("ls-files", "--", path), path).toBe("");

  rmSync(join(root, ".git"), { recursive: true });
  writeFileSync(join(root, "repo-tools.json"), '{"allowSourceExport":true}\n');
  mkdirSync(join(root, "outside"));
  writeFileSync(join(root, "outside/escape.ts"), "Outside the covered directory\n");
  symlinkSync(join(root, "outside"), join(root, "src/link"), "dir");
  mkdirSync(join(root, "src/.git"));
  writeFileSync(join(root, "src/.git/internal.ts"), "Git metadata\n");
  const cover = (paths: string[]) => alter(root, manifest => {
    for (const entry of Object.values(manifest.documents)) entry.paths = paths;
  });
  cover(coveredPaths);
  expect(check(root).status).toBe(0);

  const invalid = [...missingPaths, "src/link/*.ts", "src/link/escape.ts", "src/*internal.ts"];
  cover(invalid);
  const result = check(root);
  expect(result.status).toBe(1);
  for (const path of invalid) expect(result.stderr).toContain("README.md: covered path no longer exists: " + path);
}));

test("a nested export never borrows a parent's history, and an unborn checkout still fails", () => fixture((parent, _stamp, git) => {
  const root = join(parent, "export");
  writeSourceExport(root);
  expect(check(root).stdout).toContain("docs: skipped: no Git checkout");
  for (const flags of [["--committed"], ["--require-fresh"]]) {
    const result = check(root, "false", ...flags);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("HEAD does not resolve");
  }

  git("-C", root, "init", "-q");
  const unborn = check(root);
  expect(unborn.status).toBe(1);
  expect(unborn.stdout).toBe("");
  expect(unborn.stderr).toContain("HEAD does not resolve");
}));

describe("documentation source verification gate", () => {
  test("release requires fresh stamps and preserves release-branch ancestry", () => fixture((root, _stamp, git) => {
    const base = git("rev-parse", "HEAD");
    git("checkout", "-qb", "release-fixture");
    writeFileSync(join(root, "src/covered.ts"), "release source\n");
    git("add", "."); git("commit", "-qm", "Release source");
    const reviewed = git("rev-parse", "HEAD");
    const strict = () => spawnSync("node", [checker, root, "--require-fresh"], { encoding: "utf8" });
    expect(strict().status).toBe(1);
    expect(strict().stderr).toContain("release requires fresh documentation stamps");
    alter(root, m => { for (const entry of Object.values(m.documents) as any[]) entry.verifiedAgainst = reviewed; });
    git("add", "."); git("commit", "-qm", "Review release source");
    const release = git("rev-parse", "HEAD");
    git("checkout", "-qb", "merge-fixture", base);
    git("merge", "--no-ff", "-m", "Merge release", release);
    const tree = git("rev-parse", "HEAD^{tree}");
    expect(strict().status).toBe(0);
    git("checkout", "-qb", "squash-fixture", base);
    git("merge", "--squash", release); git("commit", "-qm", "Squash release");
    expect(git("rev-parse", "HEAD^{tree}")).toBe(tree);
    const rejected = strict();
    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toContain("verified commit is not an ancestor of HEAD");
    expect(rejected.stderr.trimEnd().split("\n").at(-1)).toBe("docs: ERROR release refused: reread the documents against a commit on the default branch, record that commit as the stamp in docs/verified.json, and rerun check-docs --require-fresh before tagging");
  }));
  test("ancestor stamps and unrelated commits stay fresh; source drift is sorted and counted once per commit", () => fixture((root, stamp, git) => {
    writeFileSync(join(root, "src/unrelated.ts"), "unrelated\n"); git("add", "."); git("commit", "-qm", "Unrelated edit");
    expect(check(root).stdout).toBe("docs: OK (0 stale documents)\n");
    writeFileSync(join(root, "src/covered.ts"), "changed\n"); git("add", "."); git("commit", "-qm", "Covered edit");
    const result = check(root);
    expect(result.status).toBe(0);
    const reports = [
      "README.md", "docs/agent-notes/example.md", "docs/operations.md", "docs/quickstart.md", "docs/security.md",
    ].map(doc => `${doc}: stale (1 source commit since ${stamp.slice(0, 12)}); reread it against the source and refresh its stamp in docs/verified.json`);
    const summary = "docs: OK (5 stale documents)";
    expect(result.stdout).toBe([...reports.map(report => `docs: ${report}`), summary, ""].join("\n"));
    const annotated = check(root, "true");
    expect(annotated.status).toBe(0);
    expect(annotated.stdout).toBe([...reports.map(report => `::warning title=docs stale::${report}`), summary, ""].join("\n"));
    const json = check(root, "true", "--json");
    expect(json.status).toBe(0);
    expect(json.stderr).toBe("");
    expect(json.stdout).toBe(check(root, "false", "--json").stdout);
    expect(check(root).stdout).toBe(result.stdout);
    writeFileSync(join(root, "src/covered.ts"), "dirty\n");
    expect(check(root).stdout).toContain("1 source commit; uncommitted source changes");
  }));
  test("opt-in ignores stamped source changes while other covered files still drift", () => fixture((root, stamp, git) => {
    writeFileSync(join(root, "src/playbook.ts"), "Initial playbook\n");
    git("add", "src/playbook.ts");
    git("commit", "-qm", "Add playbook");
    applyScenario("stamped-source-edited", root, stamp, git);
    const sourceEvidence = () => checkDocs(root, { requireFresh: true }).evidence.documents
      .filter(doc => doc.path === "README.md" || doc.path === "src/playbook.ts");
    const configure = (excludeStampedDocumentsFromSources: boolean) => {
      writeFileSync(join(root, "repo-tools.json"), JSON.stringify({ excludeStampedDocumentsFromSources }));
    };
    const strict = () => check(root, "false", "--require-fresh");

    expect(strict().status).toBe(1);
    const baseline = sourceEvidence();
    expect(baseline).toHaveLength(2);
    expect(baseline.map(doc => doc.commits)).toEqual([1, 1]);
    configure(false);
    expect(sourceEvidence()).toEqual(baseline);
    configure(true);
    expect(strict().status).toBe(0);

    writeFileSync(join(root, "src/playbook.ts"), "Uncommitted documentation\n");
    expect(sourceEvidence().map(doc => [doc.commits, doc.dirty])).toEqual([[0, false], [0, false]]);
    git("add", "src/playbook.ts");
    expect(sourceEvidence().map(doc => doc.dirty)).toEqual([false, false]);
    writeFileSync(join(root, "src/covered.ts"), "Uncommitted source\n");
    expect(sourceEvidence().map(doc => doc.dirty)).toEqual([true, true]);
    git("add", "src/covered.ts");
    expect(sourceEvidence().map(doc => doc.dirty)).toEqual([true, true]);
    git("commit", "-qm", "Change covered source");
    expect(sourceEvidence().map(doc => [doc.commits, doc.dirty])).toEqual([[1, false], [1, false]]);
    expect(strict().status).toBe(1);
    configure(false);
    expect(strict().status).toBe(1);
  }), 15_000);
  test("source exclusion treats stamped filenames literally and allows a document-only scope", () => fixture((root, _stamp, git) => {
    const doc = "src/guide[1].ts";
    writeFileSync(join(root, doc), "Guide\n");
    writeFileSync(join(root, "src/guide1.ts"), "Source\n");
    git("add", "src");
    git("commit", "-qm", "Add stamped guide and similarly named source");
    const stamp = git("rev-parse", "HEAD");
    alter(root, manifest => {
      manifest.documents[doc] = { verifiedAgainst: stamp, paths: ["src/"] };
      manifest.documents["README.md"] = { verifiedAgainst: stamp, paths: ["README.md"] };
    });
    writeFileSync(join(root, "repo-tools.json"), '{"excludeStampedDocumentsFromSources":true}\n');
    writeFileSync(join(root, doc), "Updated guide\n");
    writeFileSync(join(root, "README.md"), readFileSync(join(root, "README.md"), "utf8") + "\nUpdated documentation\n");
    git("add", "src", "README.md", "repo-tools.json", "docs/verified.json");
    git("commit", "-qm", "Edit and stamp guide");
    const committed = () => checkDocs(root, { committed: true, requireFresh: true });
    expect(committed().evidence.fresh).toBe(true);

    writeFileSync(join(root, "src/guide1.ts"), "Updated source\n");
    const evidence = committed().evidence;
    expect(evidence.documents.find(item => item.path === doc)).toMatchObject({ state: "stale", dirty: true });
    expect(evidence.documents.find(item => item.path === "README.md")).toMatchObject({ state: "fresh" });
  }));
  test("rejects README version drift", () => fixture((root) => {
    writeFileSync(join(root, "README.md"), "Status: 1.2.2, control protocol 13.\n");
    const result = check(root); expect(result.status).toBe(1);
    expect(result.stderr).toContain("README status version 1.2.2 differs from package.json 1.2.3");
  }));
  test("malformed stamps explain the format without suggesting a history fetch", () => fixture(root => {
    for (const verifiedAgainst of [42, "bad-stamp"]) {
      alter(root, manifest => {
        Object.assign(manifest.documents["README.md"], { verifiedAgainst });
      });
      const result = check(root);
      expect(result.status).toBe(1);
      expect(result.stderr).toBe("docs: ERROR README.md: invalid verifiedAgainst stamp; use a 40-character hexadecimal commit ID\n");
    }
  }));
  test("rejects nonexistent and nonancestor commit stamps", () => fixture((root, stamp, git) => {
    alter(root, (m) => { m.documents["README.md"].verifiedAgainst = "0".repeat(40); });
    expect(check(root).stderr).toContain(`README.md: verified commit does not resolve: ${"0".repeat(40)} (shallow clone? fetch full history)`);
    const sibling = git("commit-tree", `${stamp}^{tree}`, "-m", "Detached review");
    alter(root, (m) => { m.documents["README.md"].verifiedAgainst = sibling; });
    const result = check(root); expect(result.status).toBe(1);
    expect(result.stderr).toContain(`README.md: verified commit is not an ancestor of HEAD: ${sibling}; stamp a commit on origin/main`);
  }));
  test("explains the checkout requirement when HEAD does not resolve", () => fixture((root) => {
    rmSync(join(root, ".git"), { recursive: true });
    for (const flags of [[], ["--committed"]]) {
      const result = check(root, "false", ...flags);
      expect(result.status).toBe(1);
      expect(result.stderr).toBe("docs: ERROR HEAD does not resolve; run from a Git checkout with full history (fetch-depth: 0)\n");
    }
  }));
  test("#1268 every page directly under docs/ and docs/addons/ needs a stamp, in the working tree and at HEAD; the smoke ledger does not", () => fixture((root, _stamp, git) => {
    mkdirSync(join(root, "docs/addons"));
    for (const page of ["docs/guide.md", "docs/addons/tool.md", "docs/smoke.md"]) writeFileSync(join(root, page), "Fixture\n");
    const strayed = check(root);
    expect(strayed.status).toBe(1);
    expect(strayed.stderr).toContain("missing manifest entry: docs/guide.md");
    expect(strayed.stderr).toContain("missing manifest entry: docs/addons/tool.md");
    expect(strayed.stderr).not.toContain("docs/smoke.md");
    git("add", "."); git("commit", "-qm", "Unstamped pages");
    const committed = spawnSync("node", [checker, root, "--json", "--committed"], { encoding: "utf8" });
    expect(committed.status).toBe(1);
    const stamp = git("rev-parse", "HEAD");
    alter(root, m => { for (const page of ["docs/guide.md", "docs/addons/tool.md"]) m.documents[page] = { verifiedAgainst: stamp, paths: ["src/covered.ts"] }; });
    expect(check(root).status).toBe(0);
  }));
  test("rejects missing coverage and removed sources", () => fixture((root) => {
    alter(root, (m) => { delete m.documents["docs/agent-notes/example.md"]; });
    expect(check(root).stderr).toContain("missing manifest entry: docs/agent-notes/example.md");
    rmSync(join(root, "src/covered.ts"));
    const result = check(root); expect(result.status).toBe(1);
    expect(result.stderr).toContain("covered path no longer exists: src/covered.ts");
  }));
});


test("structured docs evidence reports fresh stale and dirty states without changing release refusal (#257)", () => fixture((root, stamp, git) => {
  const machine = (strict = false) => spawnSync("node", [checker, "--json", root, ...(strict ? ["--require-fresh"] : [])], { encoding: "utf8" });
  const fresh = machine(); expect(fresh.status).toBe(0); expect(fresh.stderr).toBe("");
  const data = JSON.parse(fresh.stdout); expect(data).toMatchObject({ schemaVersion: 1, head: git("rev-parse", "HEAD"), version: "1.2.3", fresh: true, errors: 0 });
  expect(data.documents).toHaveLength(5); expect(data.documents.every((d: any) => d.state === "fresh" && d.verifiedAgainst === stamp && d.commits === 0 && d.dirty === false)).toBe(true);
  writeFileSync(join(root, "src/covered.ts"), "changed\n"); git("add", "."); git("commit", "-qm", "Covered edit");
  const stale = JSON.parse(machine().stdout); expect(stale.fresh).toBe(false); expect(stale.documents.every((d: any) => d.state === "stale" && d.commits === 1)).toBe(true);
  writeFileSync(join(root, "src/covered.ts"), "dirty\n"); expect(JSON.parse(machine().stdout).documents.every((d: any) => d.dirty)).toBe(true);
  const strict = machine(true); expect(strict.status).toBe(1); expect(JSON.parse(strict.stdout).fresh).toBe(false);
}));
test("release doc evidence rejects working-tree restamps and reads committed metadata (#257)", () => fixture((root, _stamp, git) => {
  writeFileSync(join(root, "src/covered.ts"), "new source\n");
  git("add", "."); git("commit", "-qm", "Change covered source");
  const head = git("rev-parse", "HEAD");
  alter(root, manifest => { for (const entry of Object.values(manifest.documents) as any[]) entry.verifiedAgainst = head; });
  const ordinary = spawnSync("node", [checker, root, "--json"], { encoding: "utf8" });
  expect(JSON.parse(ordinary.stdout).fresh).toBe(true);
  const committed = () => {
    const result = spawnSync("node", [checker, root, "--json", "--committed"], { encoding: "utf8" });
    return JSON.parse(result.stdout);
  };
  expect(committed().fresh).toBe(false);
  git("add", "docs/verified.json"); expect(committed().fresh).toBe(false);
  git("commit", "-qm", "Commit reviewed stamps"); expect(committed().fresh).toBe(true);
  writeFileSync(join(root, "package.json"), '{"version":"9.9.9"}\n');
  const dirty = committed(); expect(dirty.version).toBe("1.2.3"); expect(dirty.fresh).toBe(false);
}));
test("structured invalid stamp evidence preserves uncertainty and excludes raw error payloads (#257)", () => fixture((root, stamp, git) => {
  alter(root, m => { m.documents["README.md"].verifiedAgainst = "PRIVATE_INVALID_STAMP_MARKER"; });
  const invalid = spawnSync("node", [checker, root, "--json"], { encoding: "utf8" }); expect(invalid.status).toBe(1); expect(invalid.stdout + invalid.stderr).not.toContain("PRIVATE_INVALID_STAMP_MARKER");
  expect(JSON.parse(invalid.stdout).documents.find((d: any) => d.path === "README.md").state).toBe("unknown");
  const sibling = git("commit-tree", `${stamp}^{tree}`, "-m", "Detached review"); alter(root, m => { m.documents["README.md"].verifiedAgainst = sibling; });
  const rejected = spawnSync("node", [checker, root, "--json"], { encoding: "utf8" }); expect(rejected.status).toBe(1); expect(JSON.parse(rejected.stdout).documents.find((d: any) => d.path === "README.md").state).toBe("nonancestor");
}));
test("documentation readbacks never execute the repository fsmonitor helper (#257)", () => fixture((root, _stamp, git) => {
  const marker = join(root, "monitor-ran"), script = join(root, "monitor.sh"); writeFileSync(script, '#!/bin/sh\nprintf marker > "' + marker + '"\n'); chmodSync(script, 0o755); git("config", "core.fsmonitor", script);
  const result = spawnSync("node", [checker, root, "--json"], { encoding: "utf8" }); expect(result.status).toBe(0); expect(JSON.parse(result.stdout).fresh).toBe(true); expect(existsSync(marker)).toBe(false);
}));
test("documentation fixture commits suppress detached maintenance while the fsmonitor trap remains effective (#369)", () => {
  const dir = mkdtempSync(join(tmpdir(), "ahub-docs-maintenance-")), trace = join(dir, "git.jsonl"), previous = process.env.GIT_TRACE2_EVENT;
  try {
    process.env.GIT_TRACE2_EVENT = trace;
    fixture((root, _stamp, git) => {
      git("config", "gc.auto", "1");
      writeFileSync(join(root, "src/covered.ts"), "force fixture commit\n"); git("add", "."); git("commit", "-qm", "Exercise fixture maintenance isolation");
      const events = readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line));
      expect(events.some(event => event.event === "child_start" && event.argv?.includes("maintenance"))).toBe(false);
      const marker = join(root, "control-monitor-ran"), script = join(root, "control-monitor.sh");
      writeFileSync(script, '#!/bin/sh\nprintf marker > "' + marker + '"\n'); chmodSync(script, 0o755);
      for (const enabled of [false, true]) {
        const result = spawnSync("git", ["--no-pager", "-c", `core.fsmonitor=${enabled ? script : "false"}`, "-c", "maintenance.auto=false", "-c", "gc.auto=0", "pack-objects", "--stdout", "--all", "--indexed-objects"], { cwd: root, stdio: ["ignore", "ignore", "pipe"] });
        expect(result.status).toBe(0); expect(existsSync(marker)).toBe(enabled);
      }
    });
  } finally {
    if (previous === undefined) delete process.env.GIT_TRACE2_EVENT; else process.env.GIT_TRACE2_EVENT = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
test("documentation drift checks never execute configured clean or process filters (#257)", () => fixture((root, _stamp, git) => {
  writeFileSync(join(root, ".gitattributes"), "src/covered.ts filter=metadata-trap\n");
  git("add", ".gitattributes"); git("commit", "-qm", "Declare fixture filter attribute");
  const marker = join(root, "filter-ran"), script = join(root, "filter.sh");
  writeFileSync(script, '#!/bin/sh\nprintf marker > "' + marker + '"\ncat\n'); chmodSync(script, 0o755);
  for (const helper of ["clean", "process"]) {
    git("config", `filter.metadata-trap.${helper}`, script);
    // Match the indexed byte length so legacy git status must hash through its configured filter.
    writeFileSync(join(root, "src/covered.ts"), helper === "clean" ? "changed\n" : "altered\n");
    if (helper === "clean") {
      git("status", "--porcelain", "--", "src/covered.ts");
      expect(existsSync(marker)).toBe(true);
      rmSync(marker);
    }
    const result = spawnSync("node", [checker, root, "--json"], { encoding: "utf8", timeout: 15_000 });
    expect(result.status).toBe(0); expect(JSON.parse(result.stdout).fresh).toBe(false);
    expect(existsSync(marker)).toBe(false);
  }
}));

test("committed docs reject ignored document and coverage ghosts absent from HEAD (#257)", () => {
  for (const kind of ["document", "coverage"] as const) fixture((root, stamp, git) => {
    const path = kind === "document" ? "docs/ghost.md" : "src/ghost.ts";
    writeFileSync(join(root, ".gitignore"), path + "\n");
    alter(root, m => {
      if (kind === "document") m.documents[path] = { verifiedAgainst: stamp, paths: ["src/covered.ts"] };
      else m.documents["README.md"].paths = [path];
    });
    git("add", "."); git("commit", "-qm", "Record missing ignored evidence");
    writeFileSync(join(root, path), "ignored local copy\n");
    expect(git("ls-files", "--", path)).toBe("");
    const result = spawnSync("node", [checker, root, "--json", "--committed"], { encoding: "utf8" });
    expect(result.status).toBe(1); expect(JSON.parse(result.stdout).fresh).toBe(false);
    expect(JSON.parse(result.stdout).errors).toBeGreaterThan(0);
  });
});

test("committed coverage preserves tracked wildcards and ignores local note-name additions (#257)", () => fixture((root, _stamp, git) => {
  alter(root, m => { for (const entry of Object.values(m.documents) as any[]) entry.paths = ["src/covered*.ts"]; });
  writeFileSync(join(root, ".gitignore"), "docs/agent-notes/ignored.md\n");
  git("add", "."); git("commit", "-qm", "Use wildcard source coverage");
  writeFileSync(join(root, "docs/agent-notes/ignored.md"), "local only\n");
  const result = spawnSync("node", [checker, root, "--json", "--committed"], { encoding: "utf8" });
  expect(result.status).toBe(0); expect(JSON.parse(result.stdout).fresh).toBe(true);
}));

for (const example of cases) {
  test(`fixture: ${example.name}`, () => fixture((root, stamp, git) => {
    applyScenario(example.setup, root, stamp, git);
    const flags: readonly string[] = example.flags;
    const result = spawnSync("node", [checker, "--json", ...flags], { cwd: root, encoding: "utf8" });
    expect(result.status).toBe(example.status);
    const evidence = JSON.parse(result.stdout);
    expect(evidence.fresh).toBe(example.fresh);
    expect(evidence.documents.find((doc: { path: string }) => doc.path === "README.md")?.state).toBe(example.state);
    expect(checkDocs(root, {
      committed: flags.includes("--committed"),
      requireFresh: flags.includes("--require-fresh"),
    }).evidence).toEqual(evidence);
  }));
}
