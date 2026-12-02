// Simulated GitHub for walking the whole workflow locally.
//
// Branches and merges are real: they live in a local git repo whose "origin" is a bare
// repo on disk, so the board's git reads behave exactly as with GitHub. Pull requests,
// reviews, CI checks and deploy runs are simulated in a JSON file inside that repo's
// .git folder. A simulated reviewer approves PRs, so the approval gate can be passed.
const path = require('path');
const { exec, REPO_ROOT } = require('../exec');
const { load, save, now, STORE } = require('./sim-store');

const AUTHOR = 'you';
const REVIEWER = 'sim-reviewer';
const ms = (name, fallback) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
};
// How long simulated CI and deploys take
const CI_MS = ms('DEPLOY_BOARD_SIM_CI_MS', 6000);
const QUEUE_MS = ms('DEPLOY_BOARD_SIM_QUEUE_MS', 2500);
const RUN_MS = ms('DEPLOY_BOARD_SIM_RUN_MS', 9000);

// Simulated CI: one check that runs for CI_MS after the PR is opened, then passes
function checksFor(pr, at = Date.now()) {
  const done = at - new Date(pr.updatedAt).getTime() >= CI_MS;
  return [{ name: 'ci/sim', status: done ? 'COMPLETED' : 'IN_PROGRESS', conclusion: done ? 'SUCCESS' : '' }];
}

// Simulated deploy: queued, then running, then succeeded
function runView(run, at = Date.now()) {
  const a = at - new Date(run.createdAt).getTime();
  const status = a < QUEUE_MS ? 'queued' : a < QUEUE_MS + RUN_MS ? 'in_progress' : 'completed';
  return {
    databaseId: run.id,
    status,
    conclusion: status === 'completed' ? 'success' : '',
    headBranch: 'main',
    createdAt: run.createdAt,
    url: `#deploy-${run.env}`,
    displayTitle: `Deploy ${run.env}`,
    sha: run.sha,
  };
}

async function mergeState(pr) {
  // git merge-tree exits non-zero when the merge would conflict
  try {
    await exec('git', ['merge-tree', '--write-tree', `origin/${pr.base}`, `origin/${pr.head}`]);
    return 'CLEAN';
  } catch {
    return 'DIRTY';
  }
}

async function toGh(pr) {
  return {
    number: pr.number,
    title: pr.title,
    headRefName: pr.head,
    baseRefName: pr.base,
    author: { login: pr.author },
    isDraft: false,
    reviews: pr.reviews,
    statusCheckRollup: checksFor(pr),
    url: `#pr-${pr.number}`,
    updatedAt: pr.updatedAt,
    mergeStateStatus: await mergeState(pr),
    reviewDecision: '',
  };
}

function openPr(store, number) {
  const pr = store.prs.find((p) => p.number === Number(number) && p.state === 'OPEN');
  if (!pr) throw new Error(`No open PR #${number}`);
  return pr;
}

module.exports = {
  name: 'sim',
  reviewer: REVIEWER,
  jira: require('./sim-jira'),

  repoInfo: async () => ({ nameWithOwner: `sim/${path.basename(REPO_ROOT)}`, url: '#' }),

  listOpenPrs: async () => Promise.all(load().prs.filter((p) => p.state === 'OPEN').map(toGh)),

  viewPr: async (number) => toGh(openPr(load(), number)),

  findOpenPrs: async ({ head, base }) => load().prs
    .filter((p) => p.state === 'OPEN' && p.head === head && p.base === base)
    .map((p) => ({ number: p.number, url: `#pr-${p.number}` })),

  createPr: async ({ base, head, title, body }) => {
    const store = load();
    const number = store.nextPr++;
    const at = now();
    store.prs.push({ number, title, body, head, base, author: AUTHOR, reviews: [], state: 'OPEN', createdAt: at, updatedAt: at });
    save(store);
    return `#pr-${number}`;
  },

  // Approves as the simulated reviewer, never as the author
  approvePr: async (number) => {
    const store = load();
    const pr = openPr(store, number);
    pr.reviews.push({ author: { login: REVIEWER }, state: 'APPROVED', submittedAt: now() });
    save(store);
  },

  // A real merge commit, pushed to the local origin
  mergePr: async (number) => {
    const store = load();
    const pr = openPr(store, number);
    await exec('git', ['fetch', '-q', 'origin']);
    await exec('git', ['checkout', '-q', '--detach', `origin/${pr.base}`]);
    try {
      await exec('git', ['merge', '--no-ff', '-q', '-m', `Merge pull request #${pr.number} from ${pr.head}\n\n${pr.title}`,
        `origin/${pr.head}`]);
    } catch {
      await exec('git', ['merge', '--abort']).catch(() => {});
      throw new Error(`Merge conflict: ${pr.head} into ${pr.base}`);
    }
    await exec('git', ['push', '-q', 'origin', `HEAD:refs/heads/${pr.base}`]);
    pr.state = 'MERGED';
    pr.mergedAt = now();
    save(store);
  },

  listRuns: async (workflow, limit) => load().runs.slice(0, limit).map((r) => runView(r)),

  dispatchDeploy: async ({ envId }) => {
    const store = load();
    const sha = (await exec('git', ['rev-parse', '--short', `origin/${envId}`]).catch(() => '')).trim();
    store.runs.unshift({ id: store.nextRun++, env: envId, sha, createdAt: now() });
    save(store);
  },

  // Exposed for unit tests
  _internal: { checksFor, runView, STORE },
};
