import { equal } from "node:assert/strict";
import { ghFixture } from "../fixtures/closing-refs/gh.mjs";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const manifest = JSON.parse(readFileSync("package.json", "utf8"));
const fixtureFiles = [
  "fixtures/check-docs/cases.json",
  "fixtures/check-docs/repository.mjs",
  "fixtures/check-docs/scenarios.mjs",
];
const lifecycleScripts = [
  "preinstall", "install", "postinstall", "prepublish",
  "preprepare", "prepare", "postprepare", "prepack", "postpack",
];

function checkPack(): void {
  for (const field of ["dependencies", "optionalDependencies", "peerDependencies", "bundleDependencies", "bundledDependencies"]) {
    const value = manifest[field];
    if (value === true || Object.keys(value ?? {}).length > 0) {
      throw new Error(`package.json must not declare ${field}; remove that field or move development-only entries to devDependencies`);
    }
  }
  for (const script of lifecycleScripts) {
    if (Object.hasOwn(manifest.scripts ?? {}, script)) {
      throw new Error(`package.json must not declare the ${script} lifecycle script; remove it or give the command a non-lifecycle name`);
    }
  }

  const [pack] = JSON.parse(execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    encoding: "utf8",
  })) as { files: { path: string }[] }[];
  if (!pack) throw new Error("npm pack did not report a package; run npm pack --dry-run --json from the package root and check package.json");
  const packedPaths = new Set(pack.files.map(file => file.path));
  for (const path of fixtureFiles) {
    if (!packedPaths.has(path)) throw new Error(`missing package fixture: ${path}; include it in the package files list`);
  }
  for (const path of packedPaths) {
    if (
      ["package.json", "README.md", "LICENSE"].includes(path) ||
      fixtureFiles.includes(path) ||
      path.startsWith("src/") ||
      path.startsWith("bin/")
    ) continue;
    throw new Error(`unexpected package file: ${path}; remove it from the package files list or use an allowed directory`);
  }
}

function checkNodeInstall(): void {
  const directory = mkdtempSync(join(tmpdir(), "repo-tools-pack-"));
  try {
    const [pack] = JSON.parse(execFileSync("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", directory], {
      encoding: "utf8",
    })) as { filename: string }[];
    if (!pack) throw new Error("npm pack did not create a tarball; run npm pack --json from the package root and check package.json");
    execFileSync("npm", ["install", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", join(directory, pack.filename)], {
      cwd: directory, stdio: "inherit",
    });
    execFileSync("node", ["--input-type=module", "-e", `
      import { equal } from "node:assert/strict";
      import { spawnSync } from "node:child_process";
      import { readFileSync } from "node:fs";
      import { resolve } from "node:path";
      import { fixture } from "./node_modules/@staix/repo-tools/fixtures/check-docs/repository.mjs";
      import { applyScenario } from "./node_modules/@staix/repo-tools/fixtures/check-docs/scenarios.mjs";

      await import("@staix/repo-tools");
      const cases = JSON.parse(readFileSync("./node_modules/@staix/repo-tools/fixtures/check-docs/cases.json", "utf8"));
      const checker = resolve("node_modules", ".bin", "check-docs");
      for (const example of cases) {
        fixture((root, stamp, git) => {
          applyScenario(example.setup, root, stamp, git);
          const result = spawnSync(checker, ["--json", ...example.flags], { cwd: root, encoding: "utf8" });
          if (result.error) throw result.error;
          equal(result.status, example.status, example.name + ": " + result.stderr);
          const evidence = JSON.parse(result.stdout);
          equal(evidence.fresh, example.fresh, example.name);
          equal(evidence.documents.find(doc => doc.path === "README.md")?.state, example.state, example.name);
        });
      }
    `], { cwd: directory, stdio: "inherit" });
    const closing = execFileSync(join(directory, "node_modules", ".bin", "check-closing-refs"), {
      cwd: directory,
      encoding: "utf8",
      env: ghFixture(directory, "STAIxBWLB/repo-tools", { title: "Refs #1.", closingIssuesReferences: [] }),
    });
    equal(closing.trim(), "closing-refs: OK (0 closing reference(s) match the text)");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

checkPack();
if (process.argv.includes("--node-install")) checkNodeInstall();
