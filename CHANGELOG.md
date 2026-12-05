# Changelog

## 0.1.3

- The package ships the shared check-docs fixtures `fixtures/check-docs/cases.json`, `repository.mjs` and `scenarios.mjs`, so a consumer can run them against its own checker from `node_modules/@staix/repo-tools/fixtures/check-docs/`. They are test material and are not exported from the package entry (#17).
- `allowSourceExport` matches wildcard covered paths like Git's default pathspecs for `*`, `?` and bracket sets or ranges (`*` and `?` cross `/`), without following symlinks and without `fs.globSync`. POSIX classes such as `[[:alpha:]]` and backslash escapes are not supported in a source export (#21).
- A malformed `verifiedAgainst` value reports the expected format instead of suggesting a history fetch (#21).
- The reusable `docs-freshness.yml` workflow runs in text mode, so each stale document appears as a warning annotation; it still only warns (#21).

## 0.1.2

- `check-docs` adds `excludeStampedDocumentsFromSources` (default `false`): when `true`, a commit that only edits documents listed in `docs/verified.json` does not count as source drift; other covered files still do (#10).
- `check-docs` adds `allowSourceExport` (default `false`): when `true`, a source export without Git metadata validates its local evidence and reports a skip with exit 0; `--json` reports `fresh: false` and `unverified` documents. `--require-fresh` and `--committed` still require a Git checkout (#12).
- The final `--require-fresh` refusal no longer prescribes a merge strategy: reread the documents against a default-branch commit, record it as the stamp and rerun the strict check (#11).
- Defaults are unchanged, so verdicts match 0.1.1 unless a key is set.

## 0.1.1

- `check-docs` diagnostics name the next step again: a stale report shows the stamp it was measured from, and an unresolved stamp, a stamp that is not an ancestor of HEAD, and a missing Git checkout each say how to fix them (#13).
- Under `GITHUB_ACTIONS=true`, `check-docs` prints stale reports as warning annotations. `--json` output, verdicts and exit codes are unchanged.
- The README states that the owner clears each first-party release for adoption; the 14-day wait applies only to third-party packages.

## 0.1.0

- Add the `check-docs` library and CLI for documentation freshness, with optional settings for consumer-specific requirements.
- Add the `check-closing-refs` library and CLI for unintended GitHub issue closures.
- Provide read-only reusable GitHub Actions workflows for both checks.
