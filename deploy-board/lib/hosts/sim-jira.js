// Simulated JIRA: tickets and their workflow status, kept in the simulation store.
// "Start work" creates a real branch with a commit, standing in for a developer's work.
const fs = require('fs');
const path = require('path');
const { exec, REPO_ROOT } = require('../exec');
const { load, save, now } = require('./sim-store');
const { branchName, validateNew } = require('../jira-flow');

const PROJECT = 'DEP';

function find(store, key) {
  const ticket = store.tickets.find((t) => t.key === key);
  if (!ticket) throw new Error(`No ticket ${key}`);
  return ticket;
}

function record(ticket, status, by = 'you') {
  ticket.status = status;
  ticket.updatedAt = now();
  ticket.history.push({ status, at: ticket.updatedAt, by });
}

// One commit on a new branch from main, pushed to the local origin
async function createWorkBranch(ticket, mainBranch) {
  const branch = branchName(ticket);
  await exec('git', ['fetch', '-q', 'origin']);
  await exec('git', ['checkout', '-q', '--detach', `origin/${mainBranch}`]);
  const dir = path.join(REPO_ROOT, 'work');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${ticket.key}.md`), `# ${ticket.key}\n\n${ticket.summary}\n`);
  await exec('git', ['add', path.join('work', `${ticket.key}.md`)]);
  await exec('git', ['commit', '-q', '-m', `${ticket.key}: ${ticket.summary}`]);
  await exec('git', ['push', '-q', 'origin', `HEAD:refs/heads/${branch}`]);
  return branch;
}

module.exports = {
  list: async () => load().tickets,

  summaries: () => Object.fromEntries(load().tickets.map((t) => [t.key, t.summary])),

  raise: async ({ type, summary }) => {
    const reasons = validateNew({ type, summary });
    if (reasons.length) throw Object.assign(new Error(reasons[0]), { reasons });
    const store = load();
    const ticket = {
      key: `${PROJECT}-${store.nextTicket++}`,
      type,
      summary: String(summary).trim(),
      status: 'raised',
      branch: null,
      pr: null,
      createdAt: now(),
      updatedAt: now(),
      history: [],
    };
    record(ticket, 'raised');
    store.tickets.push(ticket);
    save(store);
    return ticket;
  },

  // Moves a ticket one step. Callers check the gates first (lib/jira-flow.js).
  advance: async (key, to, { mainBranch, pr } = {}) => {
    const store = load();
    const ticket = find(store, key);
    if (to === 'in_work' && !ticket.branch) ticket.branch = await createWorkBranch(ticket, mainBranch);
    if (to === 'pr_open' && pr) ticket.pr = pr;
    record(ticket, to);
    save(store);
    return ticket;
  },

  get: async (key) => find(load(), key),
};
