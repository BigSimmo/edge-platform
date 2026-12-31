# guard-review

`guard-review.config.json` is this repository's own list of protected files. The rules, the script and the full guide live once, in `BigSimmo/agent-estate` (`docs/guard-review.md`, `tools/guard-review/`), and `.github/workflows/pr-gate.yml` runs them here. Change a rule there and it applies to both repositories; change which files are protected here.

To try a change to this list, from an `agent-estate` checkout: `GUARD_REVIEW_CONFIG=<path to this config> node tools/guard-review/guard-review.mjs`.

Test: `node --test scripts/guard-review/*.test.mjs`.
