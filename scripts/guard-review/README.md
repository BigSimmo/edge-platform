# guard-review

Posts the `guard-review` commit status on every PR head. The rules are the same as in `BigSimmo/agent-estate`, whose `docs/guard-review.md` is the full guide. Keep the two scripts in step; only the config differs.

- **No outside review needed** for documents, named test files (`x.test.ts`), comment-only edits at the top of a protected JavaScript, TypeScript or Python file, and any PR that touches no path in `guard-review.config.json`.
- **Review needed** when a listed path changes, or the PR body or a trusted comment has a `RISK: high` or `RISK: top` line. Another agent comments `REVIEW: APPROVE <full head sha>` and `REVIEWER: <name>`; the PR body names the author with `AUTHOR-AGENT: <name>`.
- **Two rounds at most.** A round is one of the PR's own commits that got an outside verdict; `REVIEW: CHANGES` must name its full sha to count. If round two still asks for changes, the author fixes them and posts one comment, with each line at the first column:

  ```
  MUST-FIX-CLOSED: <full head sha>
  TEST: <the check that proves the fix>
  REVIEWER: <the AUTHOR-AGENT name>
  ```

  The reviewed code must have changed since it was sent back. An open must-fix is never treated as approved.
- **An approval survives** a clean update from the base branch and edits only to documents, named tests or top-of-file comments. A changed file mode (for example, a file made executable) on a reviewed file ends it, and a comment-only edit with a changed mode needs a review. Git itself proves a clean update: no conflict, no hand edit, and every owner-words file byte-for-byte the same.
- **Josh's override** needs, in one comment, `OWNER-OVERRIDE: <full head sha>` and `JOSH-WORDS: "<his words>" (22 Dec 2026 23:56 AWST)`, plus the author's `SELF-REVIEW: PASS <full head sha>` with `REVIEWER: <the AUTHOR-AGENT name>`. His words must be an affirmative grant naming this PR, such as "Yes, override and merge PR 7", "approve PR 7", "yes, merge PR 7", or "I give explicit permission to merge PR 7"; a question, a refusal, a condition, or quoted/relayed wording doesn't count. The time he said them and the time the comment was first posted must both be after the last verdict, so editing an old comment doesn't work. If changes were asked for, two rounds must have been used.

- **Owner-words paths** (ESTOP, patient filter, secret scanner, approval rules, the notary; `ownerWords*` in the config): every changed file counts, tests and comment-only edits included (Josh, 23 Dec 2026), so `test/estopState.test.ts` and `test/notary.test.ts` count. They need an independent approval of the exact head plus a human OWNER's `JOSH-WORDS` with a real date and no refusal or question in it. Carry-over ends when any owner-words file differs between the approved head and the current one. **Changed by Josh, 31 Dec 2026, 20:23 and 20:24 AWST:** (1) the agents' App may record his yes too, with a column-0 `JOSH-MESSAGE: <link to his message>` (claude.ai, chatgpt.com or t.me) in the same unedited comment; it counts for 24 hours from when he said it, and never on a PR touching the emergency stop or the patient filter. (2) A PR that changes only named test files needs the independent review but not his words (documents alone already needed neither); the reviewer adds the column-0 line `TESTS-CHECKED: no test is easier to pass`. A document, agent rule, clinical text, test helper or test data file beside the tests brings his words back. The App may do this only for the protected files listed in `appYesPaths`. A closing polite sentence after an approval, such as "No need to ask me again.", is no longer read as a refusal.
- **Never wait for one named reviewer.** No answer in 30 minutes, or the agent is paused, offline or out of usage: ask the next one. Steps, and how to keep a review from going stale: `docs/guard-review.md` in `BigSimmo/agent-estate`.
- **`bigsimmo-agents[bot]` verdicts** (and the reviews-only `bigsimmo-reviewer[bot]`, known by its fixed account number) count as rounds when they declare a `REVIEWER` other than `AUTHOR-AGENT`; `RISK:` lines in formal review bodies count too.

This replaces the earlier review cap, so `FOLLOW-UP:` and `SAFETY:` lines no longer do anything. A reviewer who finds a safety fault writes `REVIEW: CHANGES <full head sha>`, which holds the PR.

Agents share one GitHub login, so names are declared, not verified: this guards against accidents, not forgery.

Tests: `node --test scripts/guard-review/guard-review.test.mjs`.
