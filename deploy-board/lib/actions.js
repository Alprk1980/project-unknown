const { exec, execJson } = require('./exec');
const { shapePr, invalidate, ENVS, config, getState } = require('./state');
const { deployBlockers, summarizeRuns } = require('./deploy');

const PR_FIELDS = [
  'number', 'title', 'headRefName', 'baseRefName', 'author', 'isDraft', 'reviews',
  'statusCheckRollup', 'url', 'updatedAt', 'mergeStateStatus', 'reviewDecision',
].join(',');

class ActionError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

async function loadPr(number) {
  const n = Number(number);
  if (!Number.isInteger(n) || n <= 0) throw new ActionError(400, 'Invalid PR number');
  const raw = await execJson('gh', ['pr', 'view', String(n), '--json', PR_FIELDS]);
  return shapePr(raw);
}

async function approve(number) {
  const pr = await loadPr(number);
  if (pr.isDraft) throw new ActionError(409, 'Draft PRs cannot be approved yet');
  await exec('gh', ['pr', 'review', String(pr.number), '--approve', '--body', 'Approved via deploy board']);
  invalidate();
  return { ok: true, message: `Approved #${pr.number}` };
}

async function merge(number, { confirm } = {}) {
  const pr = await loadPr(number);
  const target = ENVS.find((e) => e.branch === pr.base);

  if (target?.confirmMerge && confirm !== pr.base) {
    throw new ActionError(400, `Type "${pr.base}" to confirm merging into ${pr.base}`);
  }
  if (!pr.canMerge) {
    throw new ActionError(409, `Not mergeable yet: ${pr.blockers.join(', ')}`, { blockers: pr.blockers });
  }

  await exec('gh', ['pr', 'merge', String(pr.number), `--${config.mergeMethod}`]);
  invalidate();
  return { ok: true, message: `Merged #${pr.number} into ${pr.base}` };
}

async function promote({ from, to }) {
  const fromIdx = ENVS.findIndex((e) => e.branch === from);
  const toIdx = ENVS.findIndex((e) => e.branch === to);
  if (fromIdx < 0 || toIdx < 0 || toIdx !== fromIdx + 1) {
    throw new ActionError(400, `Promotion must move one step along the chain (${ENVS.map((e) => e.branch).join(' → ')})`);
  }

  const open = await execJson('gh', ['pr', 'list', '--state', 'open', '--head', from, '--base', to,
    '--json', 'number,url']);
  if (open.length) {
    throw new ActionError(409, `A promotion PR already exists: #${open[0].number}`, { url: open[0].url });
  }

  const count = parseInt((await exec('git', ['rev-list', '--count', `origin/${to}..origin/${from}`])).trim(), 10);
  if (!count) throw new ActionError(409, `${to} already contains everything in ${from}`);

  const title = `Promote ${from} → ${to}`;
  const body = `Promotes ${count} commit${count === 1 ? '' : 's'} from \`${from}\` to \`${to}\`.\n\nCreated via deploy board.`;
  const url = (await exec('gh', ['pr', 'create', '--base', to, '--head', from, '--title', title, '--body', body])).trim();
  invalidate();
  return { ok: true, message: `Opened ${title} (${count} commit${count === 1 ? '' : 's'})`, url };
}

// GitHub shows a run's name only once it starts, so a just-queued deploy would look
// idle. Remember each dispatch for a short window and block repeats against it.
const DISPATCH_LOCK_MS = 120_000;
const lastDispatch = new Map(); // env id -> epoch ms

async function deploy(envId, { confirm } = {}) {
  const env = ENVS.find((e) => e.id === envId);
  if (!env) throw new ActionError(404, `Unknown environment: ${envId}`);

  // Re-read the runs fresh so a double click can't start two deploys
  const runs = await execJson('gh', ['run', 'list', '--workflow', env.deploy?.workflow || 'deploy.yml',
    '--limit', String(config.deployRunLimit || 30),
    '--json', 'databaseId,status,conclusion,headBranch,createdAt,url,displayTitle']).catch(() => []);
  let { active } = summarizeRuns(runs, env.id);
  const sent = lastDispatch.get(env.id);
  if (!active && sent && Date.now() - sent < DISPATCH_LOCK_MS) {
    active = { status: 'queued' };
  }

  const state = await getState({ fresh: true });
  const envState = state.environments.find((e) => e.id === envId);
  const reasons = deployBlockers({ env: { ...env, exists: Boolean(envState?.exists) }, activeRun: active, confirm });
  if (reasons.length) {
    const status = active ? 409 : 400;
    throw new ActionError(status, reasons[0], { blockers: reasons });
  }

  // The workflow lives on main and checks out the environment branch itself
  const workflow = env.deploy.workflow;
  await exec('gh', ['workflow', 'run', workflow, '--ref', config.mainBranch, '-f', `environment=${env.id}`]);
  lastDispatch.set(env.id, Date.now());
  invalidate();
  return { ok: true, message: `Started deploy to ${env.name} from ${env.branch}` };
}

module.exports = { approve, merge, promote, deploy, ActionError };
