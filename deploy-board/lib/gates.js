// Pure process rules. No I/O here so they can be unit tested.

const FAILING = new Set(['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE']);
const PENDING = new Set(['PENDING', 'EXPECTED']);

// Works for both CheckRun (status/conclusion) and StatusContext (state).
function summarizeChecks(rollup = []) {
  const out = { total: rollup.length, passing: 0, failing: 0, pending: 0, state: 'none' };
  for (const c of rollup) {
    const conclusion = (c.conclusion || '').toUpperCase();
    const state = (c.state || '').toUpperCase();
    const status = (c.status || '').toUpperCase();
    if (FAILING.has(conclusion) || FAILING.has(state)) out.failing++;
    else if ((status && status !== 'COMPLETED') || PENDING.has(state) || (!conclusion && !state)) out.pending++;
    else out.passing++;
  }
  if (out.failing) out.state = 'failing';
  else if (out.pending) out.state = 'pending';
  else if (out.total) out.state = 'passing';
  return out;
}

// Latest meaningful review per person. COMMENTED never overrides an approval.
function summarizeReviews(reviews = [], authorLogin = '') {
  const latest = new Map();
  const ordered = [...reviews].sort((a, b) => new Date(a.submittedAt || 0) - new Date(b.submittedAt || 0));
  for (const r of ordered) {
    const login = r.author?.login;
    const state = (r.state || '').toUpperCase();
    if (!login || state === 'COMMENTED' || state === 'PENDING') continue;
    latest.set(login, state);
  }
  const approvers = [];
  const changesRequested = [];
  for (const [login, state] of latest) {
    if (login === authorLogin) continue; // authors cannot approve their own work
    if (state === 'APPROVED') approvers.push(login);
    if (state === 'CHANGES_REQUESTED') changesRequested.push(login);
  }
  return { approvers, changesRequested };
}

// Returns human-readable reasons a PR is blocked. Empty array = mergeable by process.
function mergeBlockers(pr, { requiredApprovals }) {
  const reasons = [];
  if (pr.isDraft) reasons.push('Draft PR');
  if (pr.approvals.changesRequested.length) reasons.push('Changes requested');
  const missing = requiredApprovals - pr.approvals.approvers.length;
  if (missing > 0) reasons.push(`Needs ${missing} more approval${missing === 1 ? '' : 's'}`);
  if (pr.checks.state === 'failing') reasons.push(`${pr.checks.failing} check${pr.checks.failing === 1 ? '' : 's'} failing`);
  else if (pr.checks.state === 'pending') reasons.push(`${pr.checks.pending} check${pr.checks.pending === 1 ? '' : 's'} running`);
  const ms = (pr.mergeStateStatus || '').toUpperCase();
  if (ms === 'DIRTY' || ms === 'CONFLICTING') reasons.push('Merge conflicts');
  else if (ms === 'BEHIND') reasons.push('Branch is behind its base');
  return reasons;
}

module.exports = { summarizeChecks, summarizeReviews, mergeBlockers };
