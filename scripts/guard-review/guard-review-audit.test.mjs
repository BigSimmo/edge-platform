import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, hasOwnerWords, loadConfig } from './guard-review.mjs';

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
