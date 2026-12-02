// The simulation's state: PRs, reviews, deploy runs and JIRA tickets, in one JSON file
// inside the simulated repo's .git folder (so it never gets committed).
const fs = require('fs');
const path = require('path');
const { repoRoot } = require('../exec');

const storePath = () => path.join(repoRoot(), '.git', 'deploy-board-sim.json');
const EMPTY = () => ({ nextPr: 1, nextRun: 1, nextTicket: 101, prs: [], runs: [], tickets: [] });

function load() {
  try {
    return { ...EMPTY(), ...JSON.parse(fs.readFileSync(storePath(), 'utf8')) };
  } catch {
    return EMPTY();
  }
}

function save(store) {
  fs.writeFileSync(storePath(), `${JSON.stringify(store, null, 2)}\n`);
}

const now = () => new Date().toISOString();

module.exports = { load, save, now };
