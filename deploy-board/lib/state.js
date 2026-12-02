const { exec, execJson } = require('./exec');
const { summarizeChecks, summarizeReviews, mergeBlockers } = require('./gates');
const config = require('../config.json');

const ENVS = config.environments;
const MAIN = config.mainBranch;
const ENV_BRANCHES = new Set([MAIN, ...ENVS.map((e) => e.branch)]);

const PR_FIELDS = [
  'number', 'title', 'headRefName', 'baseRefName', 'author', 'isDraft', 'reviews',
  'statusCheckRollup', 'url', 'updatedAt', 'mergeStateStatus', 'reviewDecision',
].join(',');

let cache = null;
let cachedAt = 0;
const TTL_MS = 15_000;

function invalidate() {
  cache = null;
}

async function listRemoteBranches() {
  const out = await exec('git', [
    'for-each-ref',
    '--format=%(refname)%09%(objectname:short)%09%(committerdate:iso-strict)%09%(authorname)%09%(subject)',
    'refs/remotes/origin',
  ]);
  // Full refnames, so origin/HEAD (a symref) is recognised and dropped
  return out.split('\n').filter(Boolean)
    .map((line) => {
      const [ref, sha, date, author, ...rest] = line.split('\t');
      return { name: ref.replace(/^refs\/remotes\/origin\//, ''), sha, date, author, subject: rest.join('\t') };
    })
    .filter((b) => b.name !== 'HEAD');
}

async function branchesMergedInto(branch) {
  const out = await exec('git', ['branch', '-r', '--merged', `origin/${branch}`]);
  return new Set(out.split('\n').map((s) => s.trim().replace(/^origin\//, '')).filter(Boolean));
}

async function countCommits(from, to) {
  // commits reachable from `from` but not from `to`
  const out = await exec('git', ['rev-list', '--count', `origin/${to}..origin/${from}`]);
  return parseInt(out.trim(), 10);
}

async function aheadBehind(branch, base) {
  const out = await exec('git', ['rev-list', '--left-right', '--count', `origin/${base}...origin/${branch}`]);
  const [behind, ahead] = out.trim().split(/\s+/).map((n) => parseInt(n, 10));
  return { ahead, behind };
}

function shapePr(pr) {
  const approvals = summarizeReviews(pr.reviews, pr.author?.login);
  const checks = summarizeChecks(pr.statusCheckRollup);
  const shaped = {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    author: pr.author?.login || 'unknown',
    head: pr.headRefName,
    base: pr.baseRefName,
    isDraft: pr.isDraft,
    updatedAt: pr.updatedAt,
    mergeStateStatus: pr.mergeStateStatus,
    approvals,
    checks,
    kind: ENV_BRANCHES.has(pr.headRefName) ? 'promotion' : 'feature',
  };
  shaped.blockers = mergeBlockers(shaped, { requiredApprovals: config.requiredApprovals });
  shaped.canMerge = shaped.blockers.length === 0;
  return shaped;
}

async function buildState() {
  const started = Date.now();
  await exec('git', ['fetch', '--prune', 'origin']);

  const [remote, openPrs, mergedPrs, repoInfo] = await Promise.all([
    listRemoteBranches(),
    execJson('gh', ['pr', 'list', '--state', 'open', '--limit', '100', '--json', PR_FIELDS]),
    execJson('gh', ['pr', 'list', '--state', 'merged', '--limit', '40',
      '--json', 'number,title,headRefName,baseRefName,mergedAt,author,url']),
    execJson('gh', ['repo', 'view', '--json', 'nameWithOwner,url']),
  ]);

  const remoteNames = new Set(remote.map((b) => b.name));
  const pullRequests = openPrs.map(shapePr);
  const prByHead = new Map(pullRequests.map((p) => [p.head, p]));

  // Which branches each env branch already contains
  const containedIn = {};
  for (const env of ENVS) {
    containedIn[env.branch] = remoteNames.has(env.branch)
      ? await branchesMergedInto(env.branch)
      : new Set();
  }

  // Environments
  const environments = [];
  for (let i = 0; i < ENVS.length; i++) {
    const env = ENVS[i];
    const next = ENVS[i + 1];
    const head = remote.find((b) => b.name === env.branch);
    const lastMerge = mergedPrs.find((p) => p.baseRefName === env.branch);
    let pendingPromotion = null;
    if (next && head && remoteNames.has(next.branch)) {
      const count = await countCommits(env.branch, next.branch);
      const pr = pullRequests.find((p) => p.head === env.branch && p.base === next.branch) || null;
      pendingPromotion = { to: next.branch, toName: next.name, count, pr };
    }
    environments.push({
      id: env.id,
      name: env.name,
      branch: env.branch,
      exists: Boolean(head),
      head: head ? { sha: head.sha, subject: head.subject, author: head.author, date: head.date } : null,
      lastMerge: lastMerge ? {
        number: lastMerge.number, title: lastMerge.title, mergedAt: lastMerge.mergedAt,
        author: lastMerge.author?.login, url: lastMerge.url,
      } : null,
      pendingPromotion,
    });
  }

  // Feature branches (everything that is not main or an env branch)
  const featureBranches = remote.filter((b) => !ENV_BRANCHES.has(b.name));
  const branches = await Promise.all(featureBranches.map(async (b) => {
    const { ahead, behind } = await aheadBehind(b.name, MAIN);
    const envs = ENVS.filter((e) => containedIn[e.branch]?.has(b.name)).map((e) => e.id);
    const furthest = envs[envs.length - 1] || null;
    return {
      name: b.name,
      sha: b.sha,
      date: b.date,
      author: b.author,
      subject: b.subject,
      ahead,
      behind,
      envs,
      stage: furthest ? furthest : 'unmerged',
      pr: prByHead.has(b.name) ? { number: prByHead.get(b.name).number, url: prByHead.get(b.name).url, base: prByHead.get(b.name).base } : null,
    };
  }));

  // Sort: unmerged first (needs attention), then by most recent
  branches.sort((a, b) => (a.stage === 'unmerged') - (b.stage === 'unmerged') || (a.date < b.date ? 1 : -1));

  const activity = mergedPrs.slice(0, 25).map((p) => ({
    number: p.number, title: p.title, base: p.baseRefName, head: p.headRefName,
    mergedAt: p.mergedAt, author: p.author?.login, url: p.url,
    kind: ENV_BRANCHES.has(p.headRefName) ? 'promotion' : 'feature',
  }));

  return {
    repo: repoInfo.nameWithOwner,
    repoUrl: repoInfo.url,
    generatedAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    counts: {
      branches: branches.length,
      openPrs: pullRequests.length,
      mergeable: pullRequests.filter((p) => p.canMerge).length,
      merged: mergedPrs.length,
    },
    config: {
      mainBranch: MAIN,
      requiredApprovals: config.requiredApprovals,
      mergeMethod: config.mergeMethod,
      environments: ENVS,
    },
    environments,
    pullRequests,
    branches,
    activity,
  };
}

async function getState({ fresh = false } = {}) {
  if (!fresh && cache && Date.now() - cachedAt < TTL_MS) return cache;
  cache = await buildState();
  cachedAt = Date.now();
  return cache;
}

module.exports = { getState, invalidate, shapePr, ENVS, MAIN, config };
