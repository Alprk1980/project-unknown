// The JIRA workflow a ticket follows before it reaches the first lane. Pure: no I/O.
//
//   Raised → Change approved → In work → Ready to deploy → (push to Test) → PR open
//
// Once its PR merges into the first lane, a ticket's place is read from git instead.

const STATUSES = [
  { id: 'raised', label: 'Raised', short: 'Raised' },
  { id: 'approved', label: 'Change approved', short: 'Approved' },
  { id: 'in_work', label: 'In work', short: 'In work' },
  { id: 'ready', label: 'Ready to deploy', short: 'Ready' },
  { id: 'pr_open', label: 'PR open', short: 'PR open' },
];
const ORDER = STATUSES.map((s) => s.id);
const TYPES = ['feature', 'bug'];

const label = (status) => STATUSES.find((s) => s.id === status)?.label || status;

// The one step a ticket can take next, with the button text that triggers it
const STEPS = {
  raised: { to: 'approved', action: 'Approve change' },
  approved: { to: 'in_work', action: 'Start work' },
  in_work: { to: 'ready', action: 'Mark ready' },
  ready: { to: 'pr_open', action: 'Push to Test' },
};

function nextStep(ticket) {
  return STEPS[ticket.status] || null;
}

// Why a ticket may not move to `to`. Empty array = allowed.
//   ahead: commits on the ticket's branch that main lacks (null when there's no branch)
function transitionBlockers(ticket, to, { ahead = null } = {}) {
  const step = nextStep(ticket);
  if (!step) return [`${ticket.key} is ${label(ticket.status)}, which has no next step here`];
  if (step.to !== to) {
    return [`${ticket.key} is ${label(ticket.status)}; the next step is "${step.action}", not ${label(to)}`];
  }
  const reasons = [];
  if (to === 'ready' && !(ahead > 0)) reasons.push(`${ticket.key} has no commits on its branch yet`);
  if (to === 'pr_open' && !ticket.branch) reasons.push(`${ticket.key} has no branch`);
  return reasons;
}

function validateNew({ type, summary }) {
  const reasons = [];
  if (!TYPES.includes(type)) reasons.push(`Type must be one of: ${TYPES.join(', ')}`);
  if (!summary || !String(summary).trim()) reasons.push('Summary is required');
  else if (String(summary).trim().length > 120) reasons.push('Summary must be 120 characters or fewer');
  return reasons;
}

// feature/DEP-12-export-orders-to-csv or bugfix/DEP-13-fix-login
function branchName(ticket) {
  const slug = String(ticket.summary).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40)
    .replace(/-$/, '');
  return `${ticket.type === 'bug' ? 'bugfix' : 'feature'}/${ticket.key}${slug ? `-${slug}` : ''}`;
}

module.exports = { STATUSES, ORDER, TYPES, label, nextStep, transitionBlockers, validateNew, branchName };
