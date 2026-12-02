const test = require('node:test');
const assert = require('node:assert/strict');
const { nextStep, transitionBlockers, validateNew, branchName, label } = require('../lib/jira-flow');

const t = (status, extra = {}) => ({ key: 'DEP-1', type: 'feature', summary: 'Export orders', status, ...extra });

test('flow: each status has exactly one next step, in order', () => {
  assert.deepEqual(nextStep(t('raised')), { to: 'approved', action: 'Approve change' });
  assert.deepEqual(nextStep(t('approved')), { to: 'in_work', action: 'Start work' });
  assert.deepEqual(nextStep(t('in_work')), { to: 'ready', action: 'Mark ready' });
  assert.deepEqual(nextStep(t('ready')), { to: 'pr_open', action: 'Push to Test' });
  assert.equal(nextStep(t('pr_open')), null);
});

test('flow: steps cannot be skipped', () => {
  const reasons = transitionBlockers(t('raised'), 'in_work');
  assert.equal(reasons.length, 1);
  assert.match(reasons[0], /next step is "Approve change"/);
  assert.equal(transitionBlockers(t('raised'), 'pr_open').length, 1);
});

test('flow: ready needs commits on the branch', () => {
  assert.match(transitionBlockers(t('in_work'), 'ready', { ahead: 0 })[0], /no commits/);
  assert.match(transitionBlockers(t('in_work'), 'ready')[0], /no commits/);
  assert.deepEqual(transitionBlockers(t('in_work'), 'ready', { ahead: 2 }), []);
});

test('flow: push to Test needs a branch', () => {
  assert.match(transitionBlockers(t('ready'), 'pr_open')[0], /no branch/);
  assert.deepEqual(transitionBlockers(t('ready', { branch: 'feature/DEP-1-x' }), 'pr_open'), []);
});

test('flow: a ticket with an open PR has no step left here', () => {
  assert.match(transitionBlockers(t('pr_open'), 'ready')[0], /no next step/);
});

test('flow: new tickets need a type and a summary', () => {
  assert.deepEqual(validateNew({ type: 'bug', summary: 'Login fails' }), []);
  assert.equal(validateNew({ type: 'epic', summary: 'x' }).length, 1);
  assert.equal(validateNew({ type: 'feature', summary: '  ' }).length, 1);
  assert.equal(validateNew({ type: 'feature', summary: 'x'.repeat(121) }).length, 1);
});

test('flow: branch names carry the type, key and a slug', () => {
  assert.equal(branchName(t('approved')), 'feature/DEP-1-export-orders');
  assert.equal(branchName({ key: 'DEP-7', type: 'bug', summary: 'Fix: login fails!' }), 'bugfix/DEP-7-fix-login-fails');
  assert.equal(label('ready'), 'Ready to deploy');
});
