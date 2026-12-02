#!/usr/bin/env node
// Builds the local simulation: a bare "origin" repo, a working clone the board reads,
// the main/tst/uat/prd lanes, and a few JIRA tickets at different workflow stages.
//
//   node scripts/sim-setup.js            set up once (no-op if it already exists)
//   node scripts/sim-setup.js --reset    throw it away and start again
const fs = require('fs');
const path = require('path');
const { git } = require('../lib/git');
const config = require('../config.json');

const DEFAULT_ROOT = path.join(__dirname, '..', '.sim');
const SEED = [
  { type: 'feature', summary: 'Rate-limit customer logins', to: 'ready' },
  { type: 'feature', summary: 'Export orders to CSV', to: 'in_work' },
  { type: 'bug', summary: 'Fix timezone in audit log', to: 'approved' },
  { type: 'bug', summary: 'Login page crashes on empty password', to: 'raised' },
];

// Git side only: origin, clone, lanes. Returns the working clone's path.
async function setupGit(root) {
  const origin = path.join(root, 'origin.git');
  const work = path.join(root, 'work');
  const at = (cwd) => (...args) => git(args, { cwd });
  fs.mkdirSync(root, { recursive: true });
  await at(root)('init', '-q', '--bare', '-b', config.mainBranch, origin);
  await at(root)('clone', '-q', origin, work);
  const w = at(work);
  await w('config', 'user.name', 'Deploy Board Sim');
  await w('config', 'user.email', 'sim@deploy-board.invalid');
  await w('checkout', '-q', '-b', config.mainBranch);
  fs.writeFileSync(path.join(work, 'README.md'), '# Simulated project\n\nA local repo for walking the deploy board workflow.\n');
  await w('add', 'README.md');
  await w('commit', '-q', '-m', 'Initial commit');
  await w('push', '-q', '-u', 'origin', config.mainBranch);
  for (const env of config.environments) await w('push', '-q', 'origin', `${config.mainBranch}:refs/heads/${env.branch}`);
  await w('fetch', '-q', 'origin');
  return work;
}

// Raises the seed tickets and walks each one to its starting status.
// DEPLOY_BOARD_REPO must already point at the working clone.
async function seedTickets() {
  const jira = require('../lib/hosts/sim-jira');
  const { ORDER } = require('../lib/jira-flow');
  for (const s of SEED) {
    const ticket = await jira.raise({ type: s.type, summary: s.summary });
    for (const status of ORDER.slice(1, ORDER.indexOf(s.to) + 1)) {
      await jira.advance(ticket.key, status, { mainBranch: config.mainBranch });
    }
  }
}

async function main() {
  const root = path.resolve(process.env.DEPLOY_BOARD_SIM_ROOT || DEFAULT_ROOT);
  const work = path.join(root, 'work');
  if (process.argv.includes('--reset')) fs.rmSync(root, { recursive: true, force: true });
  if (fs.existsSync(path.join(work, '.git'))) {
    console.log(`Simulation already set up at ${root} (use --reset to start again)`);
    return;
  }
  await setupGit(root);
  process.env.DEPLOY_BOARD_REPO = work;
  await seedTickets();
  console.log(`Simulation ready at ${root}`);
  console.log(`Lanes: ${config.mainBranch} → ${config.environments.map((e) => e.branch).join(' → ')}; ${SEED.length} tickets seeded`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}

module.exports = { setupGit, seedTickets, SEED };
