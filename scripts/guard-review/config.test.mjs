import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const config = JSON.parse(read('scripts/guard-review/guard-review.config.json'));
const caller = read('.github/workflows/pr-gate.yml');

test('the safety files stay on the list that needs an outside review and the owner', () => {
  for (const path of ['src/estop.ts', 'src/approvals.ts', 'src/notaryRules.ts', 'src/notaryWorker.ts', 'src/vendor/patient-filter.mjs',
    'src/vendor/sensitive-patterns.json', 'scripts/guard-review/guard-review.config.json', '.github/workflows/pr-gate.yml']) {
    assert.ok(config.ownerWordsPaths.includes(path), path);
    assert.ok(existsSync(new URL(`../../${path}`, import.meta.url)), `${path} exists`);
  }
  for (const word of ['estop', 'patient', 'phi', 'secret', 'approvals', 'notary', 'guard-review']) assert.ok(config.ownerWordsWords.includes(word), word);
  assert.equal(config.scope, 'guard');
  assert.ok(config.prefixes.includes('.github/workflows/'));
});
test('the shared check is called with this list, only from default-branch events, and is never cancelled part-way', () => {
  assert.match(caller, /uses: BigSimmo\/agent-estate\/\.github\/workflows\/pr-gate\.yml@review-base\n\s+with:\n\s+review_config: scripts\/guard-review\/guard-review\.config\.json/);
  assert.match(caller, /statuses: write/);
  assert.match(caller, /\n  workflow_run:[\s\S]*\n  issue_comment:[\s\S]*\n  schedule:/);
  assert.doesNotMatch(caller, /^\s*(?:pull_request|pull_request_target|pull_request_review):/m);
  assert.doesNotMatch(caller, /cancel-in-progress/);
});
