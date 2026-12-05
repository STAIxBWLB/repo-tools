import { existsSync, readFileSync, readdirSync, statSync, lstatSync, readlinkSync } from "node:fs";
import { join, resolve, dirname, relative } from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { parseConfig } from "../config/index.mjs";

const wildcardCharacter = /[?*\[]/;

/** @param {string} pattern */
function defaultPathspecMatcher(pattern) {
  /** @type {Array<"*" | ((character: string) => boolean)>} */
  const tokens = [];
  // Git wildmatch operates on bytes, including when ? or a bracket class matches a name.
  const bytes = Buffer.from(pattern).toString("latin1");
  for (let offset = 0; offset < bytes.length; offset++) {
    const character = bytes.charAt(offset);
    if (character === "*") {
      if (tokens.at(-1) !== "*") tokens.push("*");
    } else if (character === "?") {
      tokens.push(() => true);
    } else if (character === "[") {
      const group = /^\[([!^]?)(\][^\]]*|[^\]]+)\]/.exec(bytes.slice(offset));
      const members = group?.[2];
      if (!group || !members) return () => false;
      const negated = group[1] !== "";
      /** @type {Array<(character: string) => boolean>} */
      const alternatives = [];
      for (let index = 0; index < members.length; index++) {
        const first = members.charAt(index);
        if (members[index + 1] === "-" && index + 2 < members.length) {
          const last = members.charAt(index + 2);
          alternatives.push(value => value >= first && value <= last);
          index += 2;
        } else {
          alternatives.push(value => value === first);
        }
      }
      tokens.push(value => alternatives.some(match => match(value)) !== negated);
      offset += group[0].length - 1;
    } else {
      tokens.push(value => value === character);
    }
  }

  /** @param {string} path */
  return path => {
    const bytes = Buffer.from(path).toString("latin1");
    let offset = 0, tokenIndex = 0, starIndex = -1, starEnd = 0;
    // Retry only the most recent star, so repeated stars cannot multiply the search.
    while (offset < bytes.length) {
      const token = tokens[tokenIndex];
      if (token === "*") {
        starIndex = tokenIndex++;
        starEnd = offset;
      } else if (token?.(bytes.charAt(offset))) {
        offset++;
        tokenIndex++;
      } else if (starIndex >= 0) {
        tokenIndex = starIndex + 1;
        offset = ++starEnd;
      } else {
        return false;
      }
    }
    return tokenIndex === tokens.length || (tokenIndex === tokens.length - 1 && tokens[tokenIndex] === "*");
  };
}

/** @param {string} root @param {string} path */
function exportPathExists(root, path) {
  const parts = path.split("/").filter(part => part && part !== ".");
  if (parts.includes(".git")) return false;
  if (!parts.length) return true;
  const firstWildcard = parts.findIndex(part => wildcardCharacter.test(part));

  // Check the literal path and identify the search directory without following symlinks.
  let directory = root;
  let searchRoot = root;
  for (const [index, part] of parts.entries()) {
    if (index === firstWildcard) searchRoot = directory;
    const candidate = join(directory, part);
    const entry = lstatSync(candidate, { throwIfNoEntry: false });
    if (entry && index === parts.length - 1 && (!path.endsWith("/") || entry.isDirectory())) return true;
    if (!entry?.isDirectory()) {
      if (firstWildcard === -1 || index < firstWildcard) return false;
      break;
    }
    directory = candidate;
  }
  if (firstWildcard < 0) return false;

  const matches = defaultPathspecMatcher(parts.slice(firstWildcard).join("/") + (path.endsWith("/") ? "/" : ""));
  const pending = [{ directory: searchRoot, path: "" }];
  while (pending.length) {
    const current = pending.pop();
    if (!current) break;
    for (const entry of readdirSync(current.directory, { withFileTypes: true })) {
      if (entry.name === ".git") continue;
      const candidate = current.path + entry.name;
      if (entry.isDirectory()) {
        pending.push({ directory: join(current.directory, entry.name), path: candidate + "/" });
      } else if (matches(candidate)) {
        return true;
      }
    }
  }
  return false;
}

/** @typedef {{path?: string, state: string, verifiedAgainst?: string, commits?: number, dirty?: boolean}} DocumentEvidence */

/**
 * Stamps record a human source review.
 * @param {string} root
 * @param {{requireFresh?: boolean, committed?: boolean}} [options]
 */
export function checkDocs(root, { requireFresh = false, committed = false } = {}) {
  root = resolve(root);
  const headDiagnostic = "HEAD does not resolve; run from a Git checkout with full history (fetch-depth: 0)";
  const errors = [];
  const reports = [];
  /** @type {DocumentEvidence[]} */
  const documents = [];
  /** @type {string | undefined} */
  let headId;
  let packageVersion;
  let sourceExport = false;
  const configPath = "repo-tools.json";
  // Node-side equivalent of hub/git.ts: a readback must not execute repository-configured helpers.
  const safeGitConfig = ["core.fsmonitor=false", "core.hooksPath=/dev/null", "diff.external=", "core.pager=cat", "credential.helper=", "core.askpass="];
  /** @param {...string} args */
  const git = (...args) => spawnSync("git", ["--no-pager", ...safeGitConfig.flatMap(value => ["-c", value]), ...args], { cwd: root, encoding: "utf8", env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" }, timeout: 2000, maxBuffer: 256 * 1024 });
  const hasGitMarker = () => !!lstatSync(join(root, ".git"), { throwIfNoEntry: false });
  const isSourceExport = () => {
    if (hasGitMarker()) return false;
    // A nested export can resolve its parent repository's HEAD.
    const location = git("rev-parse", "--show-prefix");
    if (location.error) return /** @type {NodeJS.ErrnoException} */ (location.error).code === "ENOENT";
    return location.status === 0
      ? location.stdout.trimEnd() !== ""
      : location.status === 128 && location.stderr.startsWith("fatal: not a git repository");
  };
  const diskOptsIntoSourceExport = () => {
    try {
      return parseConfig(readFileSync(join(root, configPath), "utf8")).allowSourceExport;
    } catch {
      // Committed checks take their configuration from HEAD.
      return false;
    }
  };
  /** @param {string} path */
  const read = (path) => {
    if (!committed) return readFileSync(join(root, path), "utf8");
    const result = git("show", "--no-ext-diff", "--no-textconv", `${headId}:${path}`);
    if (result.status !== 0) throw new Error("committed documentation evidence unavailable");
    return result.stdout;
  };
  /** @param {unknown} path */
  const safePath = (path) => typeof path === "string" && path.length > 0 && !path.startsWith("/") && !path.startsWith("-") && !path.split("/").includes("..") && !path.includes("\\") && !path.includes(":");
  /** @param {string} path */
  const evidenceExists = (path) => committed ? git("cat-file", "-e", `${headId}:${path}`).status === 0 : existsSync(join(root, path));
  /** @param {string} path */
  const documentExists = (path) => {
    if (!committed) return existsSync(join(root, path)) && statSync(join(root, path)).isFile();
    const type = git("cat-file", "-t", `${headId}:${path}`);
    return type.status === 0 && type.stdout.trim() === "blob";
  };
  /** Never refresh the index through git status: it can run configured clean/process filters. */
  /** @param {string[]} paths */
  const dirtiness = (paths) => {
    const unknown = { status: 1, stdout: "" }, dirty = { status: 0, stdout: "dirty" };
    const staged = git("diff-index", "--cached", "--quiet", "--no-ext-diff", "--no-textconv", "HEAD", "--", ...paths);
    if (staged.status === 1) return dirty;
    if (staged.status !== 0) return unknown;
    const untracked = git("ls-files", "--others", "--exclude-standard", "-z", "--", ...paths);
    if (untracked.status !== 0) return unknown;
    if (untracked.stdout) return dirty;
    const tracked = git("ls-files", "--stage", "-z", "--", ...paths);
    if (tracked.status !== 0) return unknown;
    const entries = tracked.stdout.split("\0").filter(Boolean);
    if (entries.length > 4096) return unknown;
    try {
      for (const entry of entries) {
        const match = /^([0-7]{6}) ([0-9a-f]{40}) ([0-3])\t([\s\S]+)$/.exec(entry);
        if (!match || !match[1] || !match[4]) return unknown;
        const [, mode, oid, stage, path] = match;
        if (stage !== "0") return dirty;
        // ponytail: gitlinks/large or transformed files stay unverified; never invoke a filter to establish equivalence.
        if (!["100644", "100755", "120000"].includes(mode)) return unknown;
        const file = resolve(root, path), within = relative(root, file);
        if (!within || within.startsWith("../") || within === "..") return unknown;
        for (let parent = dirname(file); parent !== root; parent = dirname(parent)) if (!lstatSync(parent).isDirectory() || lstatSync(parent).isSymbolicLink()) return unknown;
        if (!existsSync(file) && mode !== "120000") return dirty;
        const info = lstatSync(file);
        let bytes;
        if (mode === "120000") { if (!info.isSymbolicLink()) return dirty; bytes = readlinkSync(file, { encoding: "buffer" }); }
        else { if (!info.isFile() || info.isSymbolicLink()) return dirty; if (info.size > 4 * 1024 * 1024) return unknown; bytes = readFileSync(file); }
        const hash = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
        if (hash !== oid || mode !== "120000" && !!(info.mode & 0o111) !== (mode === "100755")) return dirty;
      }
      return { status: 0, stdout: "" };
    } catch { return unknown; }
  };

  try {
    if (committed) {
      const head = git("rev-parse", "--verify", "HEAD");
      if (head.status !== 0 || !/^[0-9a-f]{40}$/.test(head.stdout.trim())) throw new Error(headDiagnostic);
      if (!hasGitMarker() && diskOptsIntoSourceExport() && isSourceExport()) throw new Error(headDiagnostic);
      headId = head.stdout.trim();
    }
    const config = parseConfig(evidenceExists(configPath) ? read(configPath) : undefined);
    sourceExport = !committed && config.allowSourceExport && isSourceExport();
    if (sourceExport && requireFresh) throw new Error(headDiagnostic);
    const dirtinessPaths = [...new Set([...config.committedDirtinessPaths, ...config.extraCommittedDirtinessPaths])];
    if (committed && dirtinessPaths.length) {
      const dirty = dirtiness(dirtinessPaths);
      if (dirty.status !== 0 || dirty.stdout) errors.push("documentation evidence files are dirty or unavailable");
    }
    const manifest = JSON.parse(read("docs/verified.json"));
    if (manifest.schemaVersion !== 1 || !manifest.documents || typeof manifest.documents !== "object" || Array.isArray(manifest.documents)) throw new Error("invalid docs/verified.json schema");
    /** @param {{path: string, required?: boolean}} directory */
    const pages = ({ path, required }) => {
      if (!committed) return required || existsSync(join(root, path)) ? readdirSync(join(root, path)) : [];
      const listed = git("ls-tree", "-z", "--name-only", `${headId}:${path}`);
      if (listed.status === 0) return listed.stdout.split("\0").filter(Boolean);
      if (required && path === "docs/agent-notes") throw new Error("committed agent notes unavailable");
      if (required || evidenceExists(path)) throw new Error(`committed ${path} unavailable`);
      return [];
    };
    // Check required directories first to preserve the agent-hub diagnostic order.
    const directories = [...config.stampDirectories].sort((a, b) => Number(!!b.required) - Number(!!a.required));
    const records = new Set(config.stampExcludedDocuments);
    const userDocs = directories.flatMap(directory => pages(directory)
      .filter(name => name.endsWith(".md"))
      .map(name => `${directory.path}/${name}`))
      .filter(path => !records.has(path));
    const required = [...new Set([...config.requiredDocuments, ...userDocs])];
    for (const path of required.sort()) if (!Object.hasOwn(manifest.documents, path)) errors.push(`missing manifest entry: ${path}`);
    if (config.readmeStatusVersion || evidenceExists("package.json")) {
      const pkg = JSON.parse(read("package.json"));
      if (typeof pkg.version === "string" && /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:[+][0-9A-Za-z.-]+)?$/.test(pkg.version)) packageVersion = pkg.version;
      if (config.readmeStatusVersion) {
        const version = read("README.md").match(/^Status: ([^,\s]+),/m)?.[1];
        if (version !== pkg.version) errors.push(`README status version ${version ?? "missing"} differs from package.json ${pkg.version}`);
      }
    }
    if (!sourceExport) {
      const head = git("rev-parse", "--verify", "HEAD");
      if (head.status !== 0 || !/^[0-9a-f]{40}$/.test(head.stdout.trim())) throw new Error(headDiagnostic);
      if (committed && headId !== head.stdout.trim()) throw new Error("HEAD changed during documentation readback");
      headId = head.stdout.trim();
    }
    const sourceExclusions = !sourceExport && config.excludeStampedDocumentsFromSources
      ? Object.keys(manifest.documents).filter(safePath).map(path => `:(exclude,literal)${path}`)
      : [];
    for (const [doc, entry] of Object.entries(manifest.documents).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
      /** @type {DocumentEvidence} */
      const record = { ...(safePath(doc) ? { path: doc } : {}), state: "unknown" }; documents.push(record);
      if (!safePath(doc) || !documentExists(doc)) { errors.push(`missing or invalid document: ${doc}`); continue; }
      const stamp = entry?.verifiedAgainst;
      if (typeof stamp !== "string" || !/^[0-9a-f]{40}$/.test(stamp)) {
        errors.push(`${doc}: invalid verifiedAgainst stamp; use a 40-character hexadecimal commit ID`);
        continue;
      }
      if (!sourceExport && git("cat-file", "-e", `${stamp}^{commit}`).status !== 0) {
        errors.push(`${doc}: verified commit does not resolve: ${stamp} (shallow clone? fetch full history)`);
        continue;
      }
      record.verifiedAgainst = stamp;
      if (!sourceExport && git("merge-base", "--is-ancestor", stamp, "HEAD").status !== 0) { record.state = "nonancestor"; errors.push(`${doc}: verified commit is not an ancestor of HEAD: ${stamp}; stamp a commit on origin/main`); continue; }
      if (!Array.isArray(entry.paths) || entry.paths.length === 0 || entry.paths.some((/** @type {unknown} */ path) => !safePath(path))) { errors.push(`${doc}: invalid covered paths`); continue; }
      let valid = true;
      for (const path of entry.paths) {
        const wildcard = wildcardCharacter.test(path);
        if (sourceExport) {
          if (exportPathExists(root, path)) continue;
          errors.push(`${doc}: covered path no longer exists: ${path}`);
          valid = false;
          continue;
        }
        // Git pathspecs let a scope cover a directory or an explicit wildcard (upgrade*.ts).
        if (!wildcard && evidenceExists(path)) continue;
        // Preserve Git pathspec matching; every selected entry must exist in the captured committed tree.
        const files = git("ls-files", ...(committed ? [`--with-tree=${headId}`] : []), "-z", "--", path);
        const matches = files.stdout.split("\0").filter(Boolean);
        if (files.status !== 0 || matches.length === 0 || matches.some((file) => !evidenceExists(file))) { errors.push(`${doc}: covered path no longer exists: ${path}`); valid = false; }
      }
      if (!valid) continue;
      if (sourceExport) { record.state = "unverified"; continue; }
      const sourcePaths = [...entry.paths, ...sourceExclusions];
      const count = git("rev-list", "--count", `${stamp}..HEAD`, "--", ...sourcePaths);
      const dirty = dirtiness(sourcePaths);
      if (count.status !== 0 || dirty.status !== 0) { errors.push(`${doc}: cannot compute source drift`); continue; }
      const commits = Number(count.stdout.trim());
      if (!Number.isSafeInteger(commits) || commits < 0) { errors.push(`${doc}: invalid source commit count`); continue; }
      record.commits = commits; record.dirty = !!dirty.stdout; record.state = commits || dirty.stdout ? "stale" : "fresh";
      if (commits || dirty.stdout) reports.push(`${doc}: stale (${commits} source commit${commits === 1 ? "" : "s"}${dirty.stdout ? "; uncommitted source changes" : ""} since ${stamp.slice(0, 12)}); reread it against the source and refresh its stamp in docs/verified.json`);
    }
  } catch (error) { errors.push(error instanceof Error ? error.message : String(error)); }
  if (requireFresh && reports.length) errors.push("release requires fresh documentation stamps");
  if (requireFresh && errors.length) errors.push("release refused: reread the documents against a commit on the default branch, record that commit as the stamp in docs/verified.json, and rerun check-docs --require-fresh before tagging");
  return {
    evidence: { schemaVersion: 1, ...(headId ? { head: headId } : {}), ...(packageVersion ? { version: packageVersion } : {}), documents, errors: errors.length, fresh: !sourceExport && !errors.length && !reports.length },
    errors,
    reports,
    ...(sourceExport && !errors.length ? { skipped: "no Git checkout" } : {}),
  };
}
