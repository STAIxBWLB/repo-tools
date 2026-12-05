# Changelog

## 0.1.1

- `check-docs` diagnostics name the next step again: a stale report shows the stamp it was measured from, and an unresolved stamp, a stamp that is not an ancestor of HEAD, and a missing Git checkout each say how to fix them (#13).
- Under `GITHUB_ACTIONS=true`, `check-docs` prints stale reports as warning annotations. `--json` output, verdicts and exit codes are unchanged.
- The README states that the owner clears each first-party release for adoption; the 14-day wait applies only to third-party packages.

## 0.1.0

- Add the `check-docs` library and CLI for documentation freshness, with optional settings for consumer-specific requirements.
- Add the `check-closing-refs` library and CLI for unintended GitHub issue closures.
- Provide read-only reusable GitHub Actions workflows for both checks.
