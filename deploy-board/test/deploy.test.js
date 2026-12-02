const test = require('node:test');
const assert = require('node:assert/strict');
const { deployBlockers, summarizeRuns } = require('../lib/deploy');

const tst = { id: 'tst', branch: 'tst', exists: true, deploy: { workflow: 'deploy.yml' } };
const prd = { id: 'prd', branch: 'prd', exists: true, deploy: { workflow: 'deploy.yml' }, confirmDeploy: true };

test('deploy: a ready environment has no blockers', () => {
  assert.deepEqual(deployBlockers({ env: tst }), []);
});

test('deploy: missing workflow, missing branch and active run each block', () => {
  const reasons = deployBlockers({
    env: { ...tst, deploy: null, exists: false },
    activeRun: { status: 'in_progress' },
  });
  assert.equal(reasons.length, 3);
  assert.ok(reasons[2].includes('already running'));
});

test('deploy: a queued run is described as queued', () => {
  const reasons = deployBlockers({ env: tst, activeRun: { status: 'queued' } });
  assert.ok(reasons[0].includes('already queued'));
});

test('deploy: production needs the branch name typed', () => {
  assert.deepEqual(deployBlockers({ env: prd, confirm: 'prd' }), []);
  assert.equal(deployBlockers({ env: prd })[0], 'Type "prd" to confirm the deploy');
  assert.equal(deployBlockers({ env: prd, confirm: 'tst' }).length, 1);
});

test('runs: last and active run are matched by run name, not branch', () => {
  // All dispatched from main; the run name carries the environment
  const runs = [
    { databaseId: 9, headBranch: 'main', status: 'completed', conclusion: 'success', url: 'u9', createdAt: 'c9', displayTitle: 'Deploy uat' },
    { databaseId: 8, headBranch: 'main', status: 'in_progress', conclusion: '', url: 'u8', createdAt: 'c8', displayTitle: 'Deploy tst' },
    { databaseId: 7, headBranch: 'main', status: 'completed', conclusion: 'failure', url: 'u7', createdAt: 'c7', displayTitle: 'Deploy tst' },
  ];
  const tstRuns = summarizeRuns(runs, 'tst');
  assert.equal(tstRuns.active.id, 8);
  assert.equal(tstRuns.last.id, 8);
  assert.equal(tstRuns.last.conclusion, null);

  const uatRuns = summarizeRuns(runs, 'uat');
  assert.equal(uatRuns.active, null);
  assert.equal(uatRuns.last.conclusion, 'success');

  assert.deepEqual(summarizeRuns(runs, 'prd'), { active: null, last: null });
});
