import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { evaluate, hasOwnerWords, loadConfig, ownerOverride, processPr, validateConfig } from './guard-review.mjs';

const config = loadConfig();
const HEAD = 'a'.repeat(40);
const OLD = 'b'.repeat(40);
const pr = (body = 'AUTHOR-AGENT: agent-one\nsummary', number = 7) => ({
  number,
  head: { sha: HEAD },
  user: { login: 'shared-login' },
  body,
});
const comment = (body, over = {}) => ({
  body,
  author_association: 'OWNER',
  user: { login: 'BigSimmo', type: 'User' },
  ...over,
});
const mkWords = (text, when = '27 Dec 2026 20:00 AWST', over = {}) =>
  comment(
    `OWNER-APPROVAL: ${HEAD}\nJOSH-WORDS: "${text}" (${when})`,
    { created_at: '2026-12-27T12:05:00Z', ...over },
  );

test('ADV-GOV-01: hasOwnerWords rejects conditionals and deferrals', () => {
  const cutoff = '2026-12-27T11:00:00Z';
  for (const text of [
    'Yes, if tests pass',
    'Yes, merge PR 7 if tests pass',
    'Yes, merge PR 7 unless CI fails',
    'Yes, merge PR 7 except backups',
    'Yes, merge PR 7 only if green',
    'Maybe merge PR 7',
    'Merge PR 7 later',
    'Merge PR 7 pending review',
    'Merge PR 7 after deploy',
    'Merge PR 7 when ready',
    'Merge PR 7 once green',
    'Merge PR 7 assuming tests pass',
    'Merge PR 7 provided checks pass',
    'Merge PR 7 before tomorrow',
    'Merge PR 7 until Friday',
    'Yes, merge PR 7 but check first',
    'Unsure, merge PR 7',
  ]) {
    assert.equal(hasOwnerWords([mkWords(text)], [], HEAD, cutoff, 7), false, text);
  }
});

test('ADV-GOV-01: hasOwnerWords requires PR/grant binding and accepts Josh typed explicit permission', () => {
  const cutoff = '2026-12-27T11:00:00Z';
  for (const text of [
    'Yes, go ahead',
    'approved, merge it',
    'Yes, merge PR 9',
    'Yes, merge PR 17',
    'I checked PR 7 earlier',
    'override review on PR 9',
    'I give explicit permission to merge PR 9, skip PR 7',
    'I approve merge of PR 9, close PR 7',
    'I give explicit permission to merge PR 9 instead of PR 7',
    'Josh said: I give explicit permission to merge PR 7',
    '> I give explicit permission to merge PR 7',
    'I give explicit permission to force-push PR 7',
    'I give explicit permission to admin merge PR 7',
    'I give explicit permission to push PR 7 to main',
    'Merge PR 9, revert PR 7',
    'merge PR 7 as soon as CI is green',
    'Approve PR 9; PR 7 is broken',
    'Approve PR 9, fixes #7',
  ]) {
    assert.equal(hasOwnerWords([mkWords(text)], [], HEAD, cutoff, 7), false, text);
  }
  for (const text of [
    'Yes, merge PR 7',
    'Yes, merge 7',
    'merge PRs 5, 6, and 7',
    'Yes, merge PR 7 only',
    'override review on PR 7',
    'I give explicit permission to merge PR 7',
    'I give you explicit permission to merge #7',
    'you have my explicit permission to merge PR 7',
    'override the blocker and merge PR 7',
    'I give explicit permission to merge PRs 6 and 7',
    'I approve PR 7',
    `Approve edge-platform PR #7 at ${HEAD}`,
  ]) {
    assert.equal(hasOwnerWords([mkWords(text)], [], HEAD, cutoff, 7), true, text);
  }
  assert.equal(hasOwnerWords([mkWords('Yes, merge PR 7')], [], HEAD, cutoff, 0), false);
  assert.equal(hasOwnerWords([mkWords('Yes, merge PR 7')], [], HEAD), false);
});

test('ADV-GOV-01: hasOwnerWords requires created_at/submitted_at > cutoff and spoken > cutoff', () => {
  const cutoff = '2026-12-27T11:00:00Z';
  // Edited 20 Dec comment whose updated_at is after cutoff must still fail closed.
  const edited = mkWords('Yes, merge PR 7', '27 Dec 2026 20:00 AWST', {
    created_at: '2026-12-20T01:00:00Z',
    updated_at: '2026-12-27T12:05:00Z',
  });
  assert.equal(hasOwnerWords([edited], [], HEAD, cutoff, 7), false, 'edited old comment');
  // Comment posted after cutoff quoting words spoken before cutoff must fail closed.
  const oldSpoken = mkWords('Yes, merge PR 7', '27 Dec 2026 18:00 AWST', {
    created_at: '2026-12-27T12:05:00Z',
  });
  assert.equal(hasOwnerWords([oldSpoken], [], HEAD, cutoff, 7), false, 'spoken before cutoff');
  // Missing created_at with active cutoff must fail closed.
  const noCreatedAt = comment(`OWNER-APPROVAL: ${HEAD}\nJOSH-WORDS: "Yes, merge PR 7" (27 Dec 2026 20:00 AWST)`, {
    updated_at: '2026-12-27T12:05:00Z',
  });
  assert.equal(hasOwnerWords([noCreatedAt], [], HEAD, cutoff, 7), false, 'missing created_at');
  // Formal review submitted before cutoff fails closed; after cutoff with fresh spoken time passes.
  const oldRev = {
    state: 'APPROVED',
    commit_id: HEAD,
    author_association: 'OWNER',
    user: { login: 'BigSimmo', type: 'User' },
    submitted_at: '2026-12-27T10:30:00Z',
    body: 'JOSH-WORDS: "Yes, merge PR 7" (27 Dec 2026 18:00 AWST)',
  };
  const freshRev = {
    ...oldRev,
    submitted_at: '2026-12-27T12:05:00Z',
    body: 'JOSH-WORDS: "Yes, merge PR 7" (27 Dec 2026 20:00 AWST)',
  };
  assert.equal(hasOwnerWords([], [oldRev], HEAD, cutoff, 7), false, 'review before cutoff');
  assert.equal(hasOwnerWords([], [freshRev], HEAD, cutoff, 7), true, 'fresh review');
  // evaluate() rejects edited old comment after REVIEW: CHANGES on owner-words path.
  const changes = comment(`REVIEW: CHANGES ${OLD}\nREVIEWER: agent-two`, {
    created_at: cutoff,
    updated_at: cutoff,
  });
  const approve = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`, {
    created_at: '2026-12-27T12:00:00Z',
    updated_at: '2026-12-27T12:00:00Z',
  });
  assert.equal(
    evaluate({ pr: pr(), files: ['src/estop.ts'], comments: [changes, approve, edited], reviews: [], config }).state,
    'failure',
  );
  assert.equal(
    evaluate({ pr: pr(), files: ['src/estop.ts'], comments: [changes, approve, mkWords('Yes, merge PR 7')], reviews: [], config }).state,
    'success',
  );
});

test('ADV-GOV-01 + AUT-GOV-11d: undated claude.ai links always fail closed; plain override grants accepted; NOT_REVIEWER_NAMES rejected', () => {
  const cutoff = '2026-12-27T11:00:00Z';
  const linked = mkWords('Yes, merge PR 7', 'https://claude.ai/chat/abc-123');
  assert.equal(hasOwnerWords([linked], [], HEAD, '', 7), false, 'claude.ai link rejected without cutoff');
  assert.equal(hasOwnerWords([linked], [], HEAD, cutoff, 7), false, 'claude.ai link rejected with cutoff');
  const linkedOverride = comment(
    `OWNER-OVERRIDE: ${HEAD}\nJOSH-WORDS: "Yes, merge PR 7" (https://claude.ai/chat/abc-123)`,
    { created_at: '2026-12-27T12:05:00Z', user: { login: 'shared-login', type: 'User' } },
  );
  const selfReview = comment(`SELF-REVIEW: PASS ${HEAD}\nREVIEWER: agent-one`, {
    user: { login: 'shared-login', type: 'User' },
  });
  assert.equal(
    evaluate({ pr: pr(), files: ['src/security.ts'], comments: [linkedOverride, selfReview], reviews: [], config }).state,
    'failure',
    'claude.ai link rejected on OWNER-OVERRIDE',
  );
  for (const plain of ['Yes, merge 7', 'merge PRs 5, 6, and 7']) {
    const ov = comment(
      `OWNER-OVERRIDE: ${HEAD}\nJOSH-WORDS: "${plain}" (27 Dec 2026 20:00 AWST)`,
      { created_at: '2026-12-27T12:05:00Z', user: { login: 'shared-login', type: 'User' } },
    );
    assert.equal(
      evaluate({ pr: pr(), files: ['src/security.ts'], comments: [ov, selfReview], reviews: [], config }).state,
      'success',
      `OWNER-OVERRIDE accepts ${plain}`,
    );
  }
  for (const badName of ['approved', 'none', 'lgtm', 'verified', 'na', 'request-changes', 'Approve']) {
    assert.equal(
      evaluate({
        pr: pr(),
        files: ['src/security.ts'],
        comments: [comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: ${badName}`, { user: { login: 'shared-login', type: 'User' } })],
        reviews: [],
        config,
      }).state,
      'failure',
      badName,
    );
  }
});

test('ADV-GOV-02: hasOwnerWords rejects non-merge/opposite-intent phrases, wrong quoted SHA, and bare-word repo fillers while accepting owner/repo and comma-please', () => {
  const cutoff = '2026-12-27T11:00:00Z';
  const selfReview = comment(`SELF-REVIEW: PASS ${HEAD}\nREVIEWER: agent-one`, {
    user: { login: 'shared-login', type: 'User' },
  });

  // All 14 non-merge & opposite-intent phrases must fail closed on both hasOwnerWords and OWNER-OVERRIDE.
  for (const rejected of [
    'Approve review of PR 7',
    'Go ahead with review of PR 7',
    'Proceed with the review of PR 7',
    'Go ahead with testing PR 7',
    'Approve reviewing PR 7',
    'Go ahead with reverting PR 7',
    'Approve reverting PR 7',
    'Go ahead with blocking PR 7',
    'Go ahead with pausing PR 7',
    'Go ahead with dropping PR 7',
    'Proceed with deleting PR 7',
    'Proceed with auditing PR 7',
    'Approve deferring PR 7',
    'Approve drafting PR 7',
    // Bare English single-word token before PR is not a valid repo identifier.
    'Approve scrutinizing PR 7',
    // Mismatched quoted SHA fails closed even when OWNER-APPROVAL carries current HEAD.
    `Approve edge-platform PR #7 at ${OLD.slice(0, 7)}`,
    `Approve BigSimmo/edge-platform PR #7 at ${OLD}`,
    `Yes, merge PR 7 at ${OLD.slice(0, 12)}`,
  ]) {
    assert.equal(hasOwnerWords([mkWords(rejected)], [], HEAD, cutoff, 7), false, `ownerWords rejected: ${rejected}`);
    const ov = comment(
      `OWNER-OVERRIDE: ${HEAD}\nJOSH-WORDS: "${rejected}" (27 Dec 2026 20:00 AWST)`,
      { created_at: '2026-12-27T12:05:00Z', user: { login: 'shared-login', type: 'User' } },
    );
    assert.equal(
      evaluate({ pr: pr(), files: ['src/security.ts'], comments: [ov, selfReview], reviews: [], config }).state,
      'failure',
      `override rejected: ${rejected}`,
    );
  }

  // Zero-friction legitimate phrasings: comma before please/now/only, owner/repo identifier, matching SHA.
  for (const accepted of [
    'Yes, merge PR 7, please',
    'Yes, merge PR 7, now',
    'Yes, merge PR 7, only',
    'Approve BigSimmo/edge-platform PR #7',
    `Approve BigSimmo/edge-platform PR #7 at ${HEAD.slice(0, 7)}`,
    `Approve BigSimmo/edge-platform PR #7 at ${HEAD}`,
    `Approve edge-platform PR #7 at ${HEAD.slice(0, 7)}`,
    'Yes, merge edge-platform PR #7, please',
  ]) {
    assert.equal(hasOwnerWords([mkWords(accepted)], [], HEAD, cutoff, 7), true, `ownerWords accepted: ${accepted}`);
  }

  // Comma before please also works on OWNER-OVERRIDE.
  const commaOverride = comment(
    `OWNER-OVERRIDE: ${HEAD}\nJOSH-WORDS: "Yes, merge PR 7, please" (27 Dec 2026 20:00 AWST)`,
    { created_at: '2026-12-27T12:05:00Z', user: { login: 'shared-login', type: 'User' } },
  );
  assert.equal(
    evaluate({ pr: pr(), files: ['src/security.ts'], comments: [commaOverride, selfReview], reviews: [], config }).state,
    'success',
    'override accepts comma-please',
  );
});

test('ADV-GOV-03 Section A: evaluate() Array-head OWNER-OVERRIDE SHA binding, sameDiff carry-over, degenerate heads, and hard-safety exact-head', () => {
  const SAME = 'c'.repeat(40);
  const cutoff = '2026-12-27T11:00:00Z';
  const selfReview = (sha = HEAD) => comment(`SELF-REVIEW: PASS ${sha}\nREVIEWER: agent-one`, {
    user: { login: 'shared-login', type: 'User' },
  });
  const mkOverride = (text, sha = HEAD) => comment(
    `OWNER-OVERRIDE: ${sha}\nJOSH-WORDS: "${text}" (27 Dec 2026 20:00 AWST)`,
    { created_at: '2026-12-27T12:05:00Z', user: { login: 'shared-login', type: 'User' } },
  );
  const approveHead = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`, {
    created_at: '2026-12-27T12:00:00Z',
    updated_at: '2026-12-27T12:00:00Z',
  });

  // 1. evaluate() passes head as Array to ownerOverride(): valid matching `at <sha>` MUST succeed.
  for (const text of [
    `Approve PR 7 at ${HEAD.slice(0, 7)}`,
    `Approve PR 7 at ${HEAD.slice(0, 7).toUpperCase()}`,
    `Approve PR 7 at ${HEAD}`,
    `Yes, merge PR 7 at ${HEAD.slice(0, 7)}`,
    `Yes, override the agent review on PR 7 at ${HEAD.slice(0, 7)}`,
    `Yes, override review on PR 7 and merge it at ${HEAD.slice(0, 7)}`,
    `Yes, override review on PR 7 at ${HEAD.slice(0, 7)} and merge it`,
    `Approve edge-platform PR #7 at ${HEAD.slice(0, 7)}`,
    `Approve BigSimmo/edge-platform#7 at ${HEAD.slice(0, 7)}`,
  ]) {
    assert.equal(
      evaluate({ pr: pr(), files: ['src/security.ts'], comments: [mkOverride(text), selfReview()], reviews: [], config }).state,
      'success',
      `evaluate OWNER-OVERRIDE accepts: ${text}`,
    );
  }

  // 2. Mismatched or malformed `at <sha>` fails closed on every clause inside evaluate().
  for (const text of [
    `Approve PR 7 at ${OLD.slice(0, 7)}`,
    `Approve PR 7 at ${OLD}`,
    `Yes, override review on PR 7 at ${OLD.slice(0, 7)}`,
    `I give explicit permission to merge PR 7 at ${OLD.slice(0, 7)}`,
    'Approve PR 7 at aaaaaa',
    `Approve PR 7 at ${'a'.repeat(41)}`,
    'Approve PR 7 at zzzzzzz',
    'Approve PR 7 at HEAD',
    'Approve PR 7 at main',
    `Approve PR 7 at ${HEAD.slice(0, 7)} and merge it at ${OLD.slice(0, 7)}`,
  ]) {
    assert.equal(
      evaluate({ pr: pr(), files: ['src/security.ts'], comments: [mkOverride(text), selfReview()], reviews: [], config }).state,
      'failure',
      `evaluate OWNER-OVERRIDE rejects: ${text}`,
    );
  }

  // 3. sameDiff carry-over binds `at <sha>` to the comment's matched OWNER-OVERRIDE SHA (no cross-SHA piggybacking).
  for (const quoted of [SAME.slice(0, 7), SAME]) {
    assert.equal(
      evaluate({
        pr: pr(),
        files: ['src/security.ts'],
        comments: [mkOverride(`Approve PR 7 at ${quoted}`, SAME), selfReview(SAME)],
        reviews: [],
        config,
        sameDiff: [SAME],
      }).state,
      'success',
      `sameDiff carry-over succeeds for OWNER-OVERRIDE: SAME + at ${quoted}`,
    );
  }
  assert.equal(
    evaluate({
      pr: pr(),
      files: ['src/security.ts'],
      comments: [mkOverride(`Approve PR 7 at ${SAME.slice(0, 7)}`, HEAD), selfReview(HEAD)],
      reviews: [],
      config,
      sameDiff: [SAME],
    }).state,
    'failure',
    'at <SAME7> cannot piggyback on OWNER-OVERRIDE: <HEAD> even when sameDiff includes SAME',
  );
  assert.equal(
    evaluate({
      pr: pr(),
      files: ['src/security.ts'],
      comments: [mkOverride(`Approve PR 7 at ${OLD.slice(0, 7)}`, HEAD), selfReview(HEAD)],
      reviews: [],
      config,
      sameDiff: [SAME],
    }).state,
    'failure',
    'at <OLD7> rejected when OLD is not in sameDiff',
  );

  // 4. Direct ownerOverride() degenerate head & invalid number inputs fail closed; [null, HEAD] matches HEAD.
  const ovHead = mkOverride(`Approve PR 7 at ${HEAD.slice(0, 7)}`);
  for (const badHead of [[], null, undefined, '', 'aaaaaaa', [null, undefined, 123, 'aaaaaaa']]) {
    assert.equal(ownerOverride([ovHead], badHead, 'shared-login', cutoff, 7), false, `badHead: ${JSON.stringify(badHead)}`);
  }
  assert.equal(ownerOverride([ovHead], [null, HEAD], 'shared-login', cutoff, 7), true, '[null, HEAD] matches valid HEAD');
  for (const badNum of [0, -7, 7.5, NaN, 'abc']) {
    assert.equal(ownerOverride([ovHead], [HEAD], 'shared-login', cutoff, badNum), false, `ownerOverride badNum: ${badNum}`);
    assert.equal(hasOwnerWords([mkWords('Yes, merge PR 7')], [], HEAD, cutoff, badNum), false, `hasOwnerWords badNum: ${badNum}`);
  }

  // 5. Hard-safety src/estop.ts accepts exact HEAD SHA and NEVER carries over sameDiff or accepts Array head.
  assert.equal(hasOwnerWords([mkWords('Yes, merge PR 7')], [], [HEAD], cutoff, 7), false, 'hasOwnerWords rejects Array head');
  for (const text of [
    `Approve edge-platform PR #7 at ${HEAD.slice(0, 7)}`,
    `Approve BigSimmo/edge-platform PR #7 at ${HEAD}`,
  ]) {
    assert.equal(
      evaluate({ pr: pr(), files: ['src/estop.ts'], comments: [approveHead, mkWords(text)], reviews: [], config }).state,
      'success',
      `estop accepts exact HEAD: ${text}`,
    );
  }
  assert.equal(
    evaluate({ pr: pr(), files: ['src/estop.ts'], comments: [approveHead, mkWords(`Approve edge-platform PR #7 at ${OLD.slice(0, 7)}`)], reviews: [], config }).state,
    'failure',
    'estop rejects OLD SHA',
  );
  assert.equal(
    evaluate({
      pr: pr(),
      files: ['src/estop.ts'],
      comments: [approveHead, mkWords(`Approve edge-platform PR #7 at ${SAME.slice(0, 7)}`)],
      reviews: [],
      config,
      sameDiff: [SAME],
    }).state,
    'failure',
    'estop rejects sameDiff quoted SHA',
  );
  const sameOwnerApproval = comment(
    `OWNER-APPROVAL: ${SAME}\nJOSH-WORDS: "Approve edge-platform PR #7 at ${SAME.slice(0, 7)}" (27 Dec 2026 20:00 AWST)`,
    { created_at: '2026-12-27T12:05:00Z' },
  );
  assert.equal(
    evaluate({
      pr: pr(),
      files: ['src/estop.ts'],
      comments: [approveHead, sameOwnerApproval],
      reviews: [],
      config,
      sameDiff: [SAME],
    }).state,
    'failure',
    'estop never carries over OWNER-APPROVAL on sameDiff',
  );
});

test('ADV-GOV-03 Section B: inflection-safe prohibitions and separator variants fail closed on both routes and evaluate()', () => {
  const cutoff = '2026-12-27T11:00:00Z';
  const selfReview = comment(`SELF-REVIEW: PASS ${HEAD}\nREVIEWER: agent-one`, {
    user: { login: 'shared-login', type: 'User' },
  });
  const prohibited = [
    'force-push', 'force-pushing', 'force-pushed', 'force-pushes', 'force push', 'force pushing',
    'forced push', 'forced-push', 'forced-pushing', 'force_push', 'force_pushing', 'force.push', 'force.pushing',
    'force/pushing', '--force', '--force-with-lease', 'force-with-lease', 'push -f',
    'admin-merge', 'admin-merging', 'admin-merged', 'admin-merges', 'admin merge', 'admin merging',
    'admin_merge', 'admin_merging', 'admin.merge', '--admin',
    'push-to-main', 'pushing-to-main', 'pushed-to-main', 'pushes-to-main', 'push_to_main', 'pushing_to_main',
    'push to main', 'pushing to main', 'direct push to main', 'push directly to main', 'direct-push-to-main',
    'push-to-master', 'push-to-phasea-estop', 'push-to-review-base',
    'bypass guard', 'bypass-guard', 'bypass-review', 'skip ci', 'skip-ci', 'no-verify', '--no-verify',
  ];
  const frames = [
    (x) => `Approve ${x} PR 7`,
    (x) => `Go ahead with ${x} PR 7`,
    (x) => `Proceed with ${x} PR 7`,
    (x) => `Yes, merge ${x} PR 7`,
    (x) => `I give explicit permission to ${x} PR 7`,
  ];
  for (const action of prohibited) {
    for (const make of frames) {
      const phrase = make(action);
      assert.equal(hasOwnerWords([mkWords(phrase)], [], HEAD, cutoff, 7), false, `ownerWords rejects: ${phrase}`);
      const ov = comment(
        `OWNER-OVERRIDE: ${HEAD}\nJOSH-WORDS: "${phrase}" (27 Dec 2026 20:00 AWST)`,
        { created_at: '2026-12-27T12:05:00Z', user: { login: 'shared-login', type: 'User' } },
      );
      assert.equal(ownerOverride([ov], [HEAD], 'shared-login', cutoff, 7), false, `ownerOverride rejects: ${phrase}`);
      assert.equal(
        evaluate({ pr: pr(), files: ['src/security.ts'], comments: [ov, selfReview], reviews: [], config }).state,
        'failure',
        `evaluate rejects: ${phrase}`,
      );
    }
  }
});

test('ADV-GOV-03 Section C: structural grammar rejects merge-review, blocker misuse, hyphenated/slashed compounds, bare digits, leading zeros, and contradictions', () => {
  const cutoff = '2026-12-27T11:00:00Z';
  const rejected = [
    // Review-disguised-with-merge/override
    'Approve merge review of PR 7',
    'Approve the merge review of PR 7',
    'Approve review of merge PR 7',
    'Approve review of the merge of PR 7',
    'Approve review merge PR 7',
    'Approve merging review of PR 7',
    'Approve merge of review PR 7',
    'I give explicit permission to merge review PR 7',
    'I give explicit permission to review the merge of PR 7',
    'I give explicit permission to review the override on PR 7',
    'Permission granted to review the override on PR 7',
    'Permission granted to review the merge blockers on PR 7',
    'Approve review of the override on PR 7',
    'Approve review of the merge blockers on PR 7',
    'Approve override review of PR 7',
    'Approve merge-review of PR 7',
    'Approve merge-review PR 7',
    'override review of merge PR 7',
    'override merge review of PR 7',
    'override the merge review on PR 7',
    'override merge on PR 7',
    'override the merge of PR 7',
    // Opposite-intent blocker outside override
    'Approve blocker on PR 7',
    'Approve blockers on PR 7',
    'Approve the blocker on PR 7',
    'Approve the blockers for PR 7',
    'Permission granted for blockers PR 7',
    'I give explicit permission to blocker PR 7',
    'Go ahead with the blocker on PR 7',
    // Non-merge / opposite-intent hyphenated & slashed compounds
    'Approve merge audit of PR 7',
    'Approve merge test of PR 7',
    'Approve test merge of PR 7',
    'Approve dry-run merge of PR 7',
    'Approve dry-run-merge PR 7',
    'Approve pre-merge PR 7',
    'Approve revert of merge PR 7',
    'Approve reverting PR 7',
    'Go ahead with rolling-back PR 7',
    'Approve roll-back PR 7',
    'Go ahead with backing-out PR 7',
    'Go ahead with un-approving PR 7',
    'Go ahead with de-scoping PR 7',
    'Go ahead with double-checking PR 7',
    'Go ahead with cross-checking PR 7',
    'Go ahead with pre-checking PR 7',
    'Go ahead with re-checking PR 7',
    'Go ahead with cherry-picking PR 7',
    'Go ahead with dry-running PR 7',
    'Go ahead with re-opening PR 7',
    'Go ahead with re-basing PR 7',
    'Go ahead with re-working PR 7',
    'Go ahead with re-writing PR 7',
    'Go ahead with follow-up PR 7',
    'Approve sign-off PR 7',
    'Go ahead with check/verify PR 7',
    'Approve build/lint PR 7',
    'Go ahead with lint/check PR 7',
    'Go ahead with rollback/cleanup PR 7',
    `Approve ${'a-'.repeat(5000)} PR 7`,
    'Approve force-pushing PR 9, PR 7',
    'Approve unknown-slug PR 9, PR 7',
    'Approve PR 7, unknown-slug PR 9',
    // Bare digits & leading zeros
    'Go ahead with 7',
    'Proceed with 7',
    'Approve 7',
    'Approve edge-platform 7',
    'Ship 7',
    'Land 7',
    'Apply 7',
    'Override 7',
    'Permission granted for 7',
    'Yes, merge PR 07',
    'Yes, merge PR 0',
    'Yes, merge #07',
    'Approve edge-platform#07',
    // Questions, conditionals, refusals, relayed quotes
    'Yes, merge PR 7?',
    'Should we merge PR 7?',
    'If CI passes, merge PR 7',
    'Approve PR 7, unless tests fail',
    "Don't merge PR 7",
    'Do not merge PR 7',
    'Don\u2019t merge PR 7',
    'Hold off on merging PR 7',
    'Wait before merging PR 7',
    'Approve \u201cmerge PR 7\u201d',
    'Approve \u201cmerge PR 7',
  ];
  for (const phrase of rejected) {
    assert.equal(hasOwnerWords([mkWords(phrase)], [], HEAD, cutoff, 7), false, `ownerWords rejects: ${phrase.slice(0, 80)}`);
    const ov = comment(
      `OWNER-OVERRIDE: ${HEAD}\nJOSH-WORDS: "${phrase}" (27 Dec 2026 20:00 AWST)`,
      { created_at: '2026-12-27T12:05:00Z', user: { login: 'shared-login', type: 'User' } },
    );
    assert.equal(ownerOverride([ov], [HEAD], 'shared-login', cutoff, 7), false, `ownerOverride rejects: ${phrase.slice(0, 80)}`);
  }

  // Same-comment contradiction (positive JOSH-WORDS + refusal JOSH-WORDS) fails closed on both routes & reviews.
  const dualOwner = comment(
    `OWNER-APPROVAL: ${HEAD}\nJOSH-WORDS: "Yes, merge PR 7" (27 Dec 2026 20:00 AWST)\nJOSH-WORDS: "Don't merge PR 7" (27 Dec 2026 20:01 AWST)`,
    { created_at: '2026-12-27T12:05:00Z' },
  );
  assert.equal(hasOwnerWords([dualOwner], [], HEAD, cutoff, 7), false, 'dual-line contradiction fails on ownerWords comment');
  const dualReview = {
    state: 'APPROVED',
    commit_id: HEAD,
    author_association: 'OWNER',
    user: { login: 'BigSimmo', type: 'User' },
    submitted_at: '2026-12-27T12:05:00Z',
    body: 'JOSH-WORDS: "Yes, merge PR 7" (27 Dec 2026 20:00 AWST)\nJOSH-WORDS: "Hold PR 7" (27 Dec 2026 20:01 AWST)',
  };
  assert.equal(hasOwnerWords([], [dualReview], HEAD, cutoff, 7), false, 'dual-line contradiction fails on ownerWords review');
  const dualOverride = comment(
    `OWNER-OVERRIDE: ${HEAD}\nJOSH-WORDS: "Yes, merge PR 7" (27 Dec 2026 20:00 AWST)\nJOSH-WORDS: "Don't merge PR 7" (27 Dec 2026 20:01 AWST)`,
    { created_at: '2026-12-27T12:05:00Z', user: { login: 'shared-login', type: 'User' } },
  );
  assert.equal(ownerOverride([dualOverride], [HEAD], 'shared-login', cutoff, 7), false, 'dual-line contradiction fails on ownerOverride');
  const changesOverride = comment(
    `REVIEW: CHANGES ${HEAD}\nOWNER-OVERRIDE: ${HEAD}\nJOSH-WORDS: "Yes, merge PR 7" (27 Dec 2026 20:00 AWST)`,
    { created_at: '2026-12-27T12:05:00Z', user: { login: 'shared-login', type: 'User' } },
  );
  assert.equal(ownerOverride([changesOverride], [HEAD], 'shared-login', cutoff, 7), false, 'REVIEW: CHANGES in same comment cancels ownerOverride');
});

test('ADV-GOV-03 Section D: two-tier repo-target validation, rename alias, multi-repo batch, processPr forwarding, purity, and malformed repo specs', async () => {
  const cutoff = '2026-12-27T11:00:00Z';
  const approveHead = comment(`REVIEW: APPROVE ${HEAD}\nREVIEWER: agent-two`, {
    created_at: '2026-12-27T12:00:00Z',
    updated_at: '2026-12-27T12:00:00Z',
  });
  const selfReview = comment(`SELF-REVIEW: PASS ${HEAD}\nREVIEWER: agent-one`, {
    user: { login: 'shared-login', type: 'User' },
  });
  const edgePr = { ...pr(), base: { repo: { full_name: 'BigSimmo/edge-platform', name: 'edge-platform', owner: { login: 'BigSimmo' } } } };

  // 1. Tier 1 (BigSimmo/edge-platform via pr.base.repo): accepts exact repo, rename alias, and matching multi-repo batch.
  for (const text of [
    'Approve edge-platform PR #7',
    'Approve BigSimmo/edge-platform PR #7',
    'Approve BigSimmo/edge-platform#7',
    'Approve edge-platform#7',
    'Approve cloudflare-edge-hub PR #7',
    'Approve BigSimmo/cloudflare-edge-hub#7',
    'I approve merging edge-platform 7',
    'I approve clinical-rag-mcp#53, agent-estate#376, edge-platform#7',
    'Approve edge-platform PR 9 and PR 7',
  ]) {
    assert.equal(
      evaluate({ pr: edgePr, files: ['src/estop.ts'], comments: [approveHead, mkWords(text)], reviews: [], config }).state,
      'success',
      `Tier 1 edge-platform ownerWords accepts: ${text}`,
    );
    const ov = comment(
      `OWNER-OVERRIDE: ${HEAD}\nJOSH-WORDS: "${text}" (27 Dec 2026 20:00 AWST)`,
      { created_at: '2026-12-27T12:05:00Z', user: { login: 'shared-login', type: 'User' } },
    );
    assert.equal(
      evaluate({ pr: edgePr, files: ['src/security.ts'], comments: [ov, selfReview], reviews: [], config }).state,
      'success',
      `Tier 1 edge-platform override accepts: ${text}`,
    );
  }

  // 2. Tier 1 rejects cross-repo estate approvals, wrong orgs, unknown repos, and inherited cross-repo contamination.
  for (const text of [
    'Approve agent-estate PR #7',
    'Approve BigSimmo/agent-estate PR #7',
    'Approve BigSimmo/ai-rules#7',
    'Approve OtherOrg/edge-platform PR #7',
    'Approve fake/edge-platform PR 7',
    'Approve BigSimmo/other-repo PR 7',
    'Approve edge-platform-revert PR 7',
    'Approve BigSimmo/edge-platform-evil PR 7',
    'Approve agent-estate PR 9 and PR 7',
    'I approve agent-estate#7, edge-platform#166',
    'I approve clinical-rag-mcp#7, agent-estate#376, edge-platform#166',
  ]) {
    assert.equal(
      evaluate({ pr: edgePr, files: ['src/estop.ts'], comments: [approveHead, mkWords(text)], reviews: [], config }).state,
      'failure',
      `Tier 1 edge-platform ownerWords rejects: ${text}`,
    );
    const ov = comment(
      `OWNER-OVERRIDE: ${HEAD}\nJOSH-WORDS: "${text}" (27 Dec 2026 20:00 AWST)`,
      { created_at: '2026-12-27T12:05:00Z', user: { login: 'shared-login', type: 'User' } },
    );
    assert.equal(
      evaluate({ pr: edgePr, files: ['src/security.ts'], comments: [ov, selfReview], reviews: [], config }).state,
      'failure',
      `Tier 1 edge-platform override rejects: ${text}`,
    );
  }

  // 3. Tier 1 non-default repo (agent-estate) and dynamic future repo (brand-new-app).
  const estatePr = { ...pr(), base: { repo: { full_name: 'BigSimmo/agent-estate', name: 'agent-estate' } } };
  assert.equal(evaluate({ pr: estatePr, files: ['src/estop.ts'], comments: [approveHead, mkWords('Approve BigSimmo/agent-estate PR #7')], reviews: [], config }).state, 'success');
  assert.equal(evaluate({ pr: estatePr, files: ['src/estop.ts'], comments: [approveHead, mkWords('I approve merging agent-estate 7')], reviews: [], config }).state, 'success');
  assert.equal(evaluate({ pr: estatePr, files: ['src/estop.ts'], comments: [approveHead, mkWords('Approve BigSimmo/edge-platform PR #7')], reviews: [], config }).state, 'failure');
  assert.equal(evaluate({ pr: estatePr, files: ['src/estop.ts'], comments: [approveHead, mkWords('Approve edge-platform PR #7')], reviews: [], config }).state, 'failure');

  const futurePr = { ...pr(), base: { repo: { full_name: 'BigSimmo/brand-new-app', name: 'brand-new-app' } } };
  assert.equal(evaluate({ pr: futurePr, files: ['src/estop.ts'], comments: [approveHead, mkWords('Approve brand-new-app PR #7')], reviews: [], config }).state, 'success');
  assert.equal(evaluate({ pr: futurePr, files: ['src/estop.ts'], comments: [approveHead, mkWords('Approve BigSimmo/brand-new-app#7')], reviews: [], config }).state, 'success');
  assert.equal(evaluate({ pr: futurePr, files: ['src/estop.ts'], comments: [approveHead, mkWords('Approve edge-platform PR #7')], reviews: [], config }).state, 'failure');

  // 4. Pure evaluate(): process.env.GITHUB_REPOSITORY never leaks into evaluate().
  const prevEnvRepo = process.env.GITHUB_REPOSITORY;
  process.env.GITHUB_REPOSITORY = 'BigSimmo/agent-estate';
  try {
    assert.equal(
      evaluate({ pr: edgePr, files: ['src/estop.ts'], comments: [approveHead, mkWords('Approve edge-platform PR #7')], reviews: [], config }).state,
      'success',
      'evaluate ignores process.env.GITHUB_REPOSITORY when pr.base.repo is edge-platform',
    );
    assert.equal(
      evaluate({ pr: pr(), files: ['src/estop.ts'], comments: [approveHead, mkWords('Approve edge-platform PR #7')], reviews: [], config }).state,
      'success',
      'evaluate stays Tier 2 pure when pr.base.repo and repo arg are omitted',
    );
  } finally {
    if (prevEnvRepo === undefined) delete process.env.GITHUB_REPOSITORY;
    else process.env.GITHUB_REPOSITORY = prevEnvRepo;
  }

  // 5. processPr() forwards `repo` into evaluate() (Tier 1 enforced even when PR fixture omits pr.base.repo).
  const runProcessPr = async (wordsText) => {
    const comments = [approveHead, mkWords(wordsText)];
    const api = {
      async call(method, path) {
        if (method === 'GET' && path.endsWith('/pulls/7')) return pr();
        return {};
      },
      async paged(path) {
        if (path.endsWith('/files')) return [{ filename: 'src/estop.ts', status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' }];
        if (path.endsWith('/comments')) return comments;
        if (path.endsWith('/reviews')) return [];
        if (path.endsWith('/commits')) return [{ sha: HEAD }];
        return [];
      },
    };
    const origLog = console.log;
    console.log = () => {};
    try {
      return await processPr({ repo: 'BigSimmo/edge-platform', number: 7, token: 't', config, api });
    } finally {
      console.log = origLog;
    }
  };
  assert.equal((await runProcessPr('Approve edge-platform PR #7')).state, 'success', 'processPr accepts matching repo');
  assert.equal((await runProcessPr('Approve agent-estate PR #7')).state, 'failure', 'processPr rejects cross-repo approval');

  // 6. Tier 2 (all repo context omitted): closed estate allowlist accepts known BigSimmo repos, rejects unknown/other-org.
  for (const ok of [
    'Approve edge-platform PR #7',
    'Approve BigSimmo/edge-platform PR #7',
    'Approve agent-estate PR #7',
    'Approve BigSimmo/ai-rules#7',
    'Approve cloudflare-edge-hub PR #7',
  ]) {
    assert.equal(hasOwnerWords([mkWords(ok)], [], HEAD, cutoff, 7), true, `Tier 2 accepts: ${ok}`);
  }
  for (const bad of [
    'Approve OtherOrg/edge-platform PR #7',
    'Approve fake/edge-platform PR #7',
    'Approve BigSimmo/other-repo PR 7',
    'Approve BigSimmo/unknown-repo PR 7',
    'Approve BigSimmo/edge-platform-evil PR 7',
    'Approve edge-platform-revert PR 7',
    'Approve random-slug PR 7',
  ]) {
    assert.equal(hasOwnerWords([mkWords(bad)], [], HEAD, cutoff, 7), false, `Tier 2 rejects: ${bad}`);
  }

  // 7. Malformed repo specs fail closed & validateConfig validates optional config.repo.
  for (const badSpec of ['/', 'BigSimmo/', '/edge-platform', 'a/b/c', '..']) {
    assert.equal(hasOwnerWords([mkWords('Approve BigSimmo/edge-platform PR #7')], [], HEAD, cutoff, 7, badSpec), false, `malformed repo spec fails closed: ${badSpec}`);
    const ov = comment(
      `OWNER-OVERRIDE: ${HEAD}\nJOSH-WORDS: "Approve BigSimmo/edge-platform PR #7" (27 Dec 2026 20:00 AWST)`,
      { created_at: '2026-12-27T12:05:00Z', user: { login: 'shared-login', type: 'User' } },
    );
    assert.equal(ownerOverride([ov], [HEAD], 'shared-login', cutoff, 7, badSpec), false, `malformed repo spec fails closed on override: ${badSpec}`);
    assert.throws(() => validateConfig({ ...config, repo: badSpec }), /guard-review config "repo"/, `validateConfig throws on ${badSpec}`);
  }
  assert.throws(() => validateConfig({ ...config, repo: '' }), /guard-review config "repo"/);
  assert.throws(() => validateConfig({ ...config, repo: 123 }), /guard-review config "repo"/);
  assert.deepEqual(validateConfig({ ...config, repo: 'BigSimmo/edge-platform' }).repo, 'BigSimmo/edge-platform');
  assert.equal(
    evaluate({ pr: pr(), files: ['src/estop.ts'], comments: [approveHead, mkWords('Approve agent-estate PR #7')], reviews: [], config: { ...config, repo: 'BigSimmo/edge-platform' } }).state,
    'failure',
    'config.repo enforces Tier 1 when pr.base.repo and repo arg are absent',
  );
});

test('ADV-GOV-03 Section E: zero-friction positive controls across owner-words and OWNER-OVERRIDE', () => {
  const cutoff = '2026-12-27T11:00:00Z';
  const bothRoutes = [
    'Approved to merge PR 7',
    'Yes, merge PR 7',
    'Yes, merge 7',
    'Yes, merge PR 7, please',
    'Yes, merge PR 7, now',
    'merge PRs 5, 6, and 7',
    'Approve PR 7',
    'I approve PR 7',
    'Approved PR 7',
    'Approve and merge PR 7',
    'I approve and merge PR 7',
    'I approve merge of PR 7',
    'I approve the merge of PR 7',
    'I approve merging PR 7',
    'I approve merging edge-platform 7',
    'override review on PR 7',
    `Yes, override the review on PR 7 at ${HEAD.slice(0, 7)}`,
    `Yes, override review on PR 7 and merge it at ${HEAD.slice(0, 7)}`,
    `Yes, override review on PR 7 at ${HEAD.slice(0, 7)} and merge it`,
    'Yes, override and merge PR 7, please',
    'override the agent review on PR #7 please',
    'ok override the review for PR 7 and merge it',
    'override the blocker and merge PR 7',
    'I give explicit permission to merge PR 7',
    'I give explicit permission to override the review on PR 7',
    `I give explicit permission to override the review on PR 7 and merge it at ${HEAD.slice(0, 7)}`,
    'permission granted for PR 7',
    'explicit permission for PR 7',
    'go ahead and merge PR 7',
    'Yes, go ahead and merge PR 7',
    `Approve BigSimmo/edge-platform PR #7 at ${HEAD.slice(0, 7)}`,
    `Approve edge-platform PR #7 at ${HEAD.slice(0, 7).toUpperCase()}`,
    'Approve BigSimmo/edge-platform#7',
    'Approve PR#7',
  ];
  for (const phrase of bothRoutes) {
    assert.equal(hasOwnerWords([mkWords(phrase)], [], HEAD, cutoff, 7), true, `ownerWords accepts: ${phrase}`);
    const ov = comment(
      `OWNER-OVERRIDE: ${HEAD}\nJOSH-WORDS: "${phrase}" (27 Dec 2026 20:00 AWST)`,
      { created_at: '2026-12-27T12:05:00Z', user: { login: 'shared-login', type: 'User' } },
    );
    assert.equal(ownerOverride([ov], [HEAD], 'shared-login', cutoff, 7), true, `ownerOverride accepts: ${phrase}`);
  }

  const ownerWordsOnly = [
    'Yes, merge PR 7, only',
    'Yes, merge PR 7 only',
    'Approved, merge PR 7',
    'Go ahead with PR 7',
    'Go ahead with merging PR 7',
    'Proceed with PR 7',
    'Yes, ship PR 7',
    'Yes, land PR 7',
    'Apply PR 7',
  ];
  for (const phrase of ownerWordsOnly) {
    assert.equal(hasOwnerWords([mkWords(phrase)], [], HEAD, cutoff, 7), true, `ownerWords-only accepts: ${phrase}`);
  }
});

test('ADV-GOV-03 Section F: linear-time ReDoS bounds (< 50 ms each) on pathological inputs', () => {
  const cutoff = '2026-12-27T11:00:00Z';
  const cases = [
    { name: 'spaces_50k_in_words', body: `merge ${' '.repeat(50000)}PR 7`, expectMatch: true },
    { name: 'trailing_spaces_50k_line', body: 'Yes, merge PR 7', extraLine: ' '.repeat(50000), expectMatch: true },
    { name: 'curly_open_50k', body: '\u201c'.repeat(50000), expectMatch: false },
    { name: 'dash_5k', body: `approve ${'a-'.repeat(5000)}a PR 7`, expectMatch: false },
    { name: 'slash_5k', body: `approve ${'a/'.repeat(5000)}a PR 7`, expectMatch: false },
    { name: 'the_10k', body: `override ${'the '.repeat(10000)}X`, expectMatch: false },
    { name: 'to_10k', body: `merge ${'to '.repeat(10000)}X`, expectMatch: false },
    { name: 'list_5k', body: `merge ${'1, '.repeat(5000)}X`, expectMatch: false },
    { name: 'forced_50k', body: `approve forced${'-'.repeat(50000)}X`, expectMatch: false },
  ];
  for (const { name, body, extraLine, expectMatch } of cases) {
    const suffix = extraLine ? `\n${extraLine}` : '';
    const cOwner = [comment(
      `OWNER-APPROVAL: ${HEAD}\nJOSH-WORDS: "${body}" (27 Dec 2026 20:00 AWST)${suffix}`,
      { created_at: '2026-12-27T12:05:00Z' },
    )];
    const cOver = [comment(
      `OWNER-OVERRIDE: ${HEAD}\nJOSH-WORDS: "${body}" (27 Dec 2026 20:00 AWST)${suffix}`,
      { created_at: '2026-12-27T12:05:00Z', user: { login: 'shared-login', type: 'User' } },
    )];
    const t0 = performance.now();
    const rOwner = hasOwnerWords(cOwner, [], HEAD, cutoff, 7);
    const rOver = ownerOverride(cOver, [HEAD], 'shared-login', cutoff, 7);
    const elapsedMs = performance.now() - t0;
    assert.equal(rOwner, expectMatch, `ReDoS ${name} ownerWords result`);
    assert.equal(rOver, expectMatch, `ReDoS ${name} ownerOverride result`);
    assert.ok(elapsedMs < 50, `ReDoS ${name} took ${elapsedMs.toFixed(2)}ms (limit 50ms)`);
  }
});
