const { exec } = require('./exec');
const host = require('./host');
const { shapePr, invalidate, ENVS, config, getState } = require('./state');
const { deployBlockers, summarizeRuns } = require('./deploy');
const jiraFlow = require('./jira-flow');

class ActionError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const countCommits = async (range) => parseInt((await exec('git', ['rev-list', '--count', range])).trim(), 10);
const branchExists = (name) => exec('git', ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${name}`])
  .then(() => true, () => false);

async function loadPr(number) {
  const n = Number(number);
  if (!Number.isInteger(n) || n <= 0) throw new ActionError(400, 'Invalid PR number');
  return shapePr(await host.viewPr(n));
}

async function approve(number) {
  const pr = await loadPr(number);
  if (pr.isDraft) throw new ActionError(409, 'Draft PRs cannot be approved yet');
  await host.approvePr(pr.number);
  invalidate();
  const by = host.reviewer ? ` as ${host.reviewer}` : '';
  return { ok: true, message: `Approved #${pr.number}${by}` };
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

  await host.mergePr(pr.number, config.mergeMethod);
  invalidate();
  return { ok: true, message: `Merged #${pr.number} into ${pr.base}` };
}

// Feature work enters the pipeline only through a PR into the first lane
async function openPr({ head, title }) {
  const first = ENVS[0];
  if (!head || typeof head !== 'string') throw new ActionError(400, 'A branch is required');
  if (head === config.mainBranch || ENVS.some((e) => e.branch === head)) {
    throw new ActionError(400, `${head} is a lane, not a feature branch`);
  }
  await exec('git', ['fetch', '-q', 'origin']);
  if (!(await branchExists(head))) throw new ActionError(404, `${head} does not exist on origin`);

  const open = await host.findOpenPrs({ head, base: first.branch });
  if (open.length) throw new ActionError(409, `${head} already has PR #${open[0].number} into ${first.branch}`, { url: open[0].url });

  const count = await countCommits(`origin/${first.branch}..origin/${head}`);
  if (!count) throw new ActionError(409, `${first.branch} already contains everything in ${head}`);

  const prTitle = title || head;
  const url = await host.createPr({
    base: first.branch,
    head,
    title: prTitle,
    body: `Brings ${plural(count, 'commit')} from \`${head}\` into \`${first.branch}\`.\n\nCreated via deploy board.`,
  });
  invalidate();
  const number = Number((url.match(/(\d+)\s*$/) || [])[1]) || null;
  return { ok: true, message: `Opened PR into ${first.branch}: ${prTitle}`, url, number };
}

async function promote({ from, to }) {
  const fromIdx = ENVS.findIndex((e) => e.branch === from);
  const toIdx = ENVS.findIndex((e) => e.branch === to);
  if (fromIdx < 0 || toIdx < 0 || toIdx !== fromIdx + 1) {
    throw new ActionError(400, `Promotion must move one step along the chain (${ENVS.map((e) => e.branch).join(' → ')})`);
  }

  const open = await host.findOpenPrs({ head: from, base: to });
  if (open.length) {
    throw new ActionError(409, `A promotion PR already exists: #${open[0].number}`, { url: open[0].url });
  }

  const count = await countCommits(`origin/${to}..origin/${from}`);
  if (!count) throw new ActionError(409, `${to} already contains everything in ${from}`);

  const title = `Promote ${from} → ${to}`;
  const url = await host.createPr({
    base: to,
    head: from,
    title,
    body: `Promotes ${plural(count, 'commit')} from \`${from}\` to \`${to}\`.\n\nCreated via deploy board.`,
  });
  invalidate();
  return { ok: true, message: `Opened ${title} (${plural(count, 'commit')})`, url };
}

// GitHub shows a run's name only once it starts, so a just-queued deploy would look
// idle. Remember each dispatch for a short window and block repeats against it.
const DISPATCH_LOCK_MS = 120_000;
const lastDispatch = new Map(); // env id -> epoch ms

async function deploy(envId, { confirm } = {}) {
  const env = ENVS.find((e) => e.id === envId);
  if (!env) throw new ActionError(404, `Unknown environment: ${envId}`);

  // Re-read the runs fresh so a double click can't start two deploys
  const runs = await host.listRuns(env.deploy?.workflow || 'deploy.yml', config.deployRunLimit || 30).catch(() => []);
  let { active } = summarizeRuns(runs, env.id);
  const sent = lastDispatch.get(env.id);
  if (!active && sent && Date.now() - sent < DISPATCH_LOCK_MS && host.name !== 'sim') {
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
  await host.dispatchDeploy({ workflow: env.deploy.workflow, ref: config.mainBranch, envId: env.id });
  lastDispatch.set(env.id, Date.now());
  invalidate();
  return { ok: true, message: `Started deploy to ${env.name} from ${env.branch}` };
}

// ---------- JIRA workflow (simulation mode) ----------

function requireJira() {
  if (!host.jira) {
    throw new ActionError(404, 'The JIRA workflow runs in simulation mode only (npm run sim). Real JIRA is not connected.');
  }
  return host.jira;
}

async function jiraRaise({ type, summary }) {
  const jira = requireJira();
  const reasons = jiraFlow.validateNew({ type, summary });
  if (reasons.length) throw new ActionError(400, reasons[0], { blockers: reasons });
  const ticket = await jira.raise({ type, summary });
  invalidate();
  return { ok: true, message: `Raised ${ticket.key}: ${ticket.summary}` };
}

async function jiraAdvance(key, { to } = {}) {
  const jira = requireJira();
  const ticket = await jira.get(key).catch(() => null);
  if (!ticket) throw new ActionError(404, `No ticket ${key}`);

  await exec('git', ['fetch', '-q', 'origin']);
  const ahead = ticket.branch && (await branchExists(ticket.branch))
    ? await countCommits(`origin/${config.mainBranch}..origin/${ticket.branch}`)
    : null;
  const reasons = jiraFlow.transitionBlockers(ticket, to, { ahead });
  if (reasons.length) throw new ActionError(409, reasons[0], { blockers: reasons });

  if (to === 'pr_open') {
    // Push to Test: open the PR into the first lane, then record it on the ticket
    const opened = await openPr({ head: ticket.branch, title: `${ticket.key}: ${ticket.summary}` });
    await jira.advance(key, 'pr_open', { pr: { number: opened.number, url: opened.url } });
    invalidate();
    return { ok: true, message: `${ticket.key} pushed to ${ENVS[0].branch}: PR opened`, url: opened.url };
  }

  const moved = await jira.advance(key, to, { mainBranch: config.mainBranch });
  invalidate();
  const extra = to === 'in_work' && moved.branch ? ` on ${moved.branch}` : '';
  return { ok: true, message: `${ticket.key} → ${jiraFlow.label(to)}${extra}` };
}

module.exports = { approve, merge, promote, deploy, openPr, jiraRaise, jiraAdvance, ActionError };
