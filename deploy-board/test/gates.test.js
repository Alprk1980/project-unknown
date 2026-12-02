const test = require('node:test');
const assert = require('node:assert/strict');
const { summarizeChecks, summarizeReviews, mergeBlockers } = require('../lib/gates');

test('checks: CheckRun success, failure and in-progress are classified', () => {
  const s = summarizeChecks([
    { status: 'COMPLETED', conclusion: 'SUCCESS' },
    { status: 'COMPLETED', conclusion: 'FAILURE' },
    { status: 'IN_PROGRESS', conclusion: '' },
  ]);
  assert.equal(s.passing, 1);
  assert.equal(s.failing, 1);
  assert.equal(s.pending, 1);
  assert.equal(s.state, 'failing');
});

test('checks: StatusContext pending and success', () => {
  assert.equal(summarizeChecks([{ state: 'PENDING' }]).state, 'pending');
  assert.equal(summarizeChecks([{ state: 'SUCCESS' }]).state, 'passing');
});

test('checks: no rollup means none', () => {
  assert.equal(summarizeChecks(undefined).state, 'none');
});

test('reviews: author approvals are ignored and comments never override approval', () => {
  const r = summarizeReviews([
    { author: { login: 'ana' }, state: 'APPROVED', submittedAt: '2026-01-01T00:00:00Z' },
    { author: { login: 'ana' }, state: 'COMMENTED', submittedAt: '2026-01-02T00:00:00Z' },
    { author: { login: 'bo' }, state: 'APPROVED', submittedAt: '2026-01-01T00:00:00Z' },
    { author: { login: 'cy' }, state: 'CHANGES_REQUESTED', submittedAt: '2026-01-01T00:00:00Z' },
    { author: { login: 'bo' }, state: 'APPROVED', submittedAt: '2026-01-03T00:00:00Z' },
  ], 'bo');
  assert.deepEqual(r.approvers, ['ana']);
  assert.deepEqual(r.changesRequested, ['cy']);
});

test('reviews: a later change request replaces an earlier approval', () => {
  const r = summarizeReviews([
    { author: { login: 'ana' }, state: 'APPROVED', submittedAt: '2026-01-01T00:00:00Z' },
    { author: { login: 'ana' }, state: 'CHANGES_REQUESTED', submittedAt: '2026-01-02T00:00:00Z' },
  ], 'bo');
  assert.deepEqual(r.approvers, []);
  assert.deepEqual(r.changesRequested, ['ana']);
});

const ready = {
  isDraft: false,
  approvals: { approvers: ['ana'], changesRequested: [] },
  checks: { state: 'passing', failing: 0, pending: 0 },
  mergeStateStatus: 'CLEAN',
};

test('gates: a ready PR has no blockers', () => {
  assert.deepEqual(mergeBlockers(ready, { requiredApprovals: 1 }), []);
});

test('gates: every blocker is reported', () => {
  const pr = {
    isDraft: true,
    approvals: { approvers: [], changesRequested: ['cy'] },
    checks: { state: 'failing', failing: 2, pending: 0 },
    mergeStateStatus: 'DIRTY',
  };
  const reasons = mergeBlockers(pr, { requiredApprovals: 1 });
  assert.ok(reasons.includes('Draft PR'));
  assert.ok(reasons.includes('Changes requested'));
  assert.ok(reasons.includes('Needs 1 more approval'));
  assert.ok(reasons.includes('2 checks failing'));
  assert.ok(reasons.includes('Merge conflicts'));
});

test('gates: approvals count against the configured minimum', () => {
  const pr = { ...ready, approvals: { approvers: ['ana'], changesRequested: [] } };
  assert.deepEqual(mergeBlockers(pr, { requiredApprovals: 2 }), ['Needs 1 more approval']);
});
