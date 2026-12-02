// End to end: one ticket from "Raised" to live in production, through every gate,
// against a throwaway simulated repo. Simulated CI and deploys finish instantly here.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

// The host and the simulated timings are chosen when the modules load
process.env.DEPLOY_BOARD_MODE = 'sim';
process.env.DEPLOY_BOARD_SIM_CI_MS = '0';
process.env.DEPLOY_BOARD_SIM_QUEUE_MS = '0';
process.env.DEPLOY_BOARD_SIM_RUN_MS = '0';

const { setupGit } = require('../scripts/sim-setup');
const actions = require('../lib/actions');
const { getState } = require('../lib/state');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-board-sim-'));
test.before(async () => {
  process.env.DEPLOY_BOARD_REPO = await setupGit(root);
});

const fresh = () => getState({ fresh: true });
const env = (s, id) => s.environments.find((e) => e.id === id);
const keys = (tickets) => tickets.map((t) => t.key);
const rejects = (promise, status, pattern) => assert.rejects(promise, (err) => {
  assert.equal(err.status, status);
  if (pattern) assert.match(err.message, pattern);
  return true;
});

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test('a ticket travels from Raised to production through every gate', async () => {
  // JIRA: raise, then walk the workflow one step at a time
  await actions.jiraRaise({ type: 'feature', summary: 'Search orders by customer' });
  let s = await fresh();
  const [ticket] = s.jiraBox.tickets;
  assert.equal(ticket.key, 'DEP-101');
  assert.equal(ticket.statusLabel, 'Raised');
  assert.equal(s.mode, 'sim');

  await rejects(actions.jiraAdvance('DEP-101', { to: 'in_work' }), 409, /next step is "Approve change"/);
  await actions.jiraAdvance('DEP-101', { to: 'approved' });
  await actions.jiraAdvance('DEP-101', { to: 'in_work' });

  s = await fresh();
  const working = s.jiraBox.tickets[0];
  assert.equal(working.branch, 'feature/DEP-101-search-orders-by-customer');
  assert.equal(working.ahead, 1);
  assert.ok(s.branches.some((b) => b.name === working.branch), 'Start work creates a real branch');

  await actions.jiraAdvance('DEP-101', { to: 'ready' });
  await actions.jiraAdvance('DEP-101', { to: 'pr_open' }); // Push to Test

  // A PR into tst exists, but it needs an approval before it can merge
  s = await fresh();
  assert.equal(s.jiraBox.tickets[0].status, 'pr_open');
  const [pr] = s.pullRequests;
  assert.equal(pr.base, 'tst');
  assert.equal(pr.ticket.key, 'DEP-101');
  assert.deepEqual(pr.blockers, ['Needs 1 more approval']);
  await rejects(actions.merge(pr.number), 409, /Needs 1 more approval/);

  await actions.approve(pr.number);
  await actions.merge(pr.number);

  // On tst: the ticket leaves the JIRA box and shows on the Test lane
  s = await fresh();
  assert.deepEqual(s.jiraBox.tickets, []);
  assert.deepEqual(keys(env(s, 'tst').ticketsHere), ['DEP-101']);

  // Promote tst → uat, approve, merge, deploy
  await actions.promote({ from: 'tst', to: 'uat' });
  s = await fresh();
  const toUat = s.pullRequests.find((p) => p.base === 'uat');
  assert.equal(toUat.kind, 'promotion');
  await actions.approve(toUat.number);
  await actions.merge(toUat.number);
  await actions.deploy('uat');

  s = await fresh();
  assert.deepEqual(keys(env(s, 'uat').ticketsHere), ['DEP-101']);
  assert.equal(env(s, 'uat').deploy.last.conclusion, 'success');

  // The environment log tells a promotion from a feature merge by git ancestry, whatever
  // the message says (merges here use GitHub's "from owner/branch" wording)
  const onUat = s.history.find((h) => h.env === 'uat' && h.merge);
  assert.equal(onUat.kind, 'promotion');
  assert.match(onUat.subject, /from sim\/tst/);
  assert.deepEqual(keys(onUat.tickets), ['DEP-101']);
  const onTst = s.history.find((h) => h.env === 'tst' && h.merge);
  assert.equal(onTst.kind, 'merge');
  assert.equal(onTst.mergedBranch, 'feature/DEP-101-search-orders-by-customer');

  // Promote uat → prd: production needs "prd" typed to merge and to deploy
  await actions.promote({ from: 'uat', to: 'prd' });
  s = await fresh();
  const toPrd = s.pullRequests.find((p) => p.base === 'prd');
  await actions.approve(toPrd.number);
  await rejects(actions.merge(toPrd.number), 400, /Type "prd"/);
  await actions.merge(toPrd.number, { confirm: 'prd' });
  await rejects(actions.deploy('prd'), 400, /Type "prd"/);
  await actions.deploy('prd', { confirm: 'prd' });

  s = await fresh();
  assert.deepEqual(keys(env(s, 'prd').ticketsHere), ['DEP-101']);
  assert.equal(env(s, 'prd').deploy.last.conclusion, 'success');
  assert.equal(s.pullRequests.length, 0);
});

test('Push to Test is refused until the ticket is ready', async () => {
  await actions.jiraRaise({ type: 'bug', summary: 'Totals off by one' });
  await rejects(actions.jiraAdvance('DEP-102', { to: 'pr_open' }), 409, /next step is "Approve change"/);
  await rejects(actions.jiraRaise({ type: 'epic', summary: 'x' }), 400, /Type must be/);
});
