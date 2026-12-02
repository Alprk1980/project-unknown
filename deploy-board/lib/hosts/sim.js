// Simulated GitHub for walking the whole workflow locally.
//
// Branches and merges are real: they live in a local git repo whose "origin" is a bare
// repo on disk, so the board's git reads behave exactly as with GitHub. Pull requests,
// reviews, CI checks and deploy runs are simulated in a JSON file inside that repo's
// .git folder. A simulated reviewer approves PRs, so the approval gate can be passed.
const path = require('path');
const { repoRoot } = require('../exec');
const { git, commitOnto } = require('../git');
const { runNameFor } = require('../deploy');
const { load, save, now } = require('./sim-store');

const OWNER = 'sim';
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

const prUrl = (number) => `#pr-${number}`;

// Simulated CI: one check that runs for CI_MS after the PR is opened, then passes
function checksFor(pr) {
  const done = Date.now() - new Date(pr.updatedAt).getTime() >= CI_MS;
  return [{ name: 'ci/sim', status: done ? 'COMPLETED' : 'IN_PROGRESS', conclusion: done ? 'SUCCESS' : '' }];
}

// Simulated deploy: queued, then running, then succeeded. Shaped like `gh run list`.
function runView(run) {
  const age = Date.now() - new Date(run.createdAt).getTime();
  const status = age < QUEUE_MS ? 'queued' : age < QUEUE_MS + RUN_MS ? 'in_progress' : 'completed';
  return {
    databaseId: run.id,
    status,
    conclusion: status === 'completed' ? 'success' : '',
    headBranch: 'main',
    createdAt: run.createdAt,
    url: `#deploy-${run.env}`,
    displayTitle: runNameFor(run.env),
  };
}

// git merge-tree exits non-zero when the merge would conflict
const mergeState = (pr) => git(['merge-tree', '--write-tree', `origin/${pr.base}`, `origin/${pr.head}`])
  .then(() => 'CLEAN', () => 'DIRTY');

// Shaped like `gh pr view --json ...`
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
    url: prUrl(pr.number),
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
  // Runs appear with their name straight away, unlike GitHub's queued runs
  runsNamedOnDispatch: true,
  // CI and deploys move in seconds here, so don't serve state older than this
  stateTtlMs: 1500,
  jira: require('./sim-jira'),

  repoInfo: async () => ({ nameWithOwner: `${OWNER}/${path.basename(repoRoot())}`, url: '#' }),

  listOpenPrs: async () => Promise.all(load().prs.filter((p) => p.state === 'OPEN').map(toGh)),

  viewPr: async (number) => toGh(openPr(load(), number)),

  findOpenPrs: async ({ head, base }) => load().prs
    .filter((p) => p.state === 'OPEN' && p.head === head && p.base === base)
    .map((p) => ({ number: p.number, url: prUrl(p.number) })),

  createPr: async ({ base, head, title, body }) => {
    const store = load();
    const number = store.nextPr++;
    const at = now();
    store.prs.push({ number, title, body, head, base, author: AUTHOR, reviews: [], state: 'OPEN', createdAt: at, updatedAt: at });
    save(store);
    return prUrl(number);
  },

  // Approves as the simulated reviewer, never as the author
  approvePr: async (number) => {
    const store = load();
    openPr(store, number).reviews.push({ author: { login: REVIEWER }, state: 'APPROVED', submittedAt: now() });
    save(store);
  },

  // A real merge commit, pushed to the local origin, with GitHub's message format
  mergePr: async (number) => {
    const store = load();
    const pr = openPr(store, number);
    await commitOnto(pr.base, pr.base, async () => {
      try {
        await git(['merge', '--no-ff', '-q', '-m', `Merge pull request #${pr.number} from ${OWNER}/${pr.head}\n\n${pr.title}`,
          `origin/${pr.head}`]);
      } catch {
        await git(['merge', '--abort']).catch(() => {});
        throw new Error(`Merge conflict: ${pr.head} into ${pr.base}`);
      }
    });
    pr.state = 'MERGED';
    pr.mergedAt = now();
    save(store);
  },

  listRuns: async (workflow, limit) => load().runs.slice(0, limit).map(runView),

  dispatchDeploy: async ({ envId }) => {
    const store = load();
    store.runs.unshift({ id: store.nextRun++, env: envId, createdAt: now() });
    save(store);
  },
};
