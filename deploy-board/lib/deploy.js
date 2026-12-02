const { exec, execJson } = require('./exec');

// Pure rules: no I/O so they can be unit tested.

// Why a deploy to this environment must not start yet. Empty array = allowed.
function deployBlockers({ env, activeRun, confirm }) {
  const reasons = [];
  if (!env.deploy) reasons.push(`${env.branch} has no deploy workflow configured`);
  if (!env.exists) reasons.push(`${env.branch} does not exist on origin`);
  if (activeRun) reasons.push(`A deploy is already ${activeRun.status === 'queued' ? 'queued' : 'running'} for ${env.branch}`);
  if (env.confirmDeploy && confirm !== env.branch) reasons.push(`Type "${env.branch}" to confirm the deploy`);
  return reasons;
}

// Turns raw `gh run list` output into the last run per branch and the active run, if any.
function summarizeRuns(runs, branch) {
  const mine = runs.filter((r) => r.headBranch === branch);
  const latest = mine[0] || null;
  const active = mine.find((r) => r.status === 'in_progress' || r.status === 'queued' || r.status === 'waiting') || null;
  return {
    active: active ? { id: active.databaseId, status: active.status, url: active.url, startedAt: active.createdAt } : null,
    last: latest ? {
      id: latest.databaseId,
      status: latest.status,
      conclusion: latest.conclusion || null,
      url: latest.url,
      createdAt: latest.createdAt,
      title: latest.displayTitle,
    } : null,
  };
}

module.exports = { deployBlockers, summarizeRuns };
