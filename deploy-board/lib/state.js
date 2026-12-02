const { git, lines, countCommits, isAncestor, fetchOrigin } = require('./git');
const host = require('./host');
const { summarizeChecks, summarizeReviews, mergeBlockers } = require('./gates');
const { layoutGraph, placementState } = require('./topology');
const { createTicketResolver, uniqueTickets } = require('./jira');
const { summarizeRuns } = require('./deploy');
const jiraFlow = require('./jira-flow');
const config = require('../config.json');

// Rebuilt on every refresh so simulated JIRA summaries are picked up
let resolveTicket = createTicketResolver(config.jira);
function refreshTicketResolver() {
  if (!host.jira) return;
  resolveTicket = createTicketResolver({
    ...config.jira,
    tickets: { ...(config.jira?.tickets || {}), ...host.jira.summaries() },
  });
}

const ENVS = config.environments;
const MAIN = config.mainBranch;
const ENV_BRANCHES = new Set([MAIN, ...ENVS.map((e) => e.branch)]);
const GRAPH_LIMIT = 200; // commits shown in the tree
const HISTORY_PER_ENV = 15; // first-parent entries read per environment
const REACH_LIMIT = 5000; // commits scanned when working out which env holds a commit

// Is all of a branch's own work on this environment?
const isOn = (branch, env) => branch.placement[env.id].state === 'on';

let cache = null;
let cachedAt = 0;
// How long a built state is reused. Hosts that change in seconds (the simulation) set less.
const TTL_MS = host.stateTtlMs ?? 15_000;

function invalidate() {
  cache = null;
}

async function listRemoteBranches() {
  const out = await git([
    'for-each-ref',
    '--format=%(refname)%09%(objectname)%09%(committerdate:iso-strict)%09%(authorname)%09%(subject)',
    'refs/remotes/origin',
  ]);
  // Full refnames, so origin/HEAD (a symref) is recognised and dropped
  return lines(out)
    .map((line) => {
      const [ref, sha, date, author, ...rest] = line.split('\t');
      return {
        name: ref.replace(/^refs\/remotes\/origin\//, ''),
        sha,
        short: sha.slice(0, 7),
        date,
        author,
        subject: rest.join('\t'),
      };
    })
    .filter((b) => b.name !== 'HEAD');
}

// Log entries in a stable tab-separated format
const LOG_FORMAT = '--format=%H%x09%P%x09%an%x09%cI%x09%s';
function parseLog(out) {
  return lines(out).map((line) => {
    const [sha, parents, author, date, ...rest] = line.split('\t');
    return {
      sha,
      short: sha.slice(0, 7),
      parents: parents ? parents.split(' ') : [],
      author,
      date,
      subject: rest.join('\t'),
    };
  });
}

async function reachableSet(branch) {
  return new Set(lines(await git(['rev-list', `--max-count=${REACH_LIMIT}`, `origin/${branch}`])));
}

// What each environment (and main) contains, used to colour the tree
async function reachability(present) {
  const names = [MAIN, ...ENVS.map((e) => e.branch)];
  const sets = await Promise.all(names.map((n) => (present.has(n) ? reachableSet(n) : new Set())));
  return Object.fromEntries(names.map((n, i) => [n, sets[i]]));
}

async function buildGraph(remote, reach, ticketByBranch) {
  const out = await git(['log', '--remotes=origin', '--topo-order', `--max-count=${GRAPH_LIMIT}`, LOG_FORMAT]);
  const refsBySha = new Map();
  for (const b of remote) {
    if (!refsBySha.has(b.sha)) refsBySha.set(b.sha, []);
    refsBySha.get(b.sha).push(b.name);
  }
  const envOrder = ENVS.map((e) => e.branch);
  const { commits, width } = layoutGraph(parseLog(out));
  return {
    width,
    limit: GRAPH_LIMIT,
    commits: commits.map((c) => {
      const inEnvs = ENVS.filter((e) => reach[e.branch].has(c.sha)).map((e) => e.id);
      const furthest = inEnvs[inEnvs.length - 1] || (reach[MAIN].has(c.sha) ? 'main' : null);
      const refs = (refsBySha.get(c.sha) || []).sort((a, b) => {
        const rank = (n) => (n === MAIN ? -1 : envOrder.includes(n) ? envOrder.indexOf(n) : 99);
        return rank(a) - rank(b) || a.localeCompare(b);
      });
      const ticket = refs.map((r) => ticketByBranch.get(r)).find(Boolean) || resolveTicket({ texts: [c.subject] });
      return {
        ticket,
        sha: c.sha,
        short: c.short,
        subject: c.subject,
        author: c.author,
        date: c.date,
        row: c.row,
        lane: c.lane,
        edges: c.edges,
        merge: c.parents.length > 1,
        refs,
        inEnvs,
        tone: furthest || 'none',
      };
    }),
  };
}

// Recent runs of each deploy workflow. A missing workflow is reported, not fatal.
async function loadDeployRuns(workflows) {
  const runs = [];
  let error = null;
  for (const workflow of workflows) {
    try {
      const got = await host.listRuns(workflow, config.deployRunLimit || 30);
      runs.push(...got);
    } catch (err) {
      error = err.message;
    }
  }
  runs.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  return { runs, error };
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
  shaped.ticket = shaped.kind === 'feature' ? resolveTicket({ branch: pr.headRefName, texts: [pr.title] }) : null;
  shaped.blockers = mergeBlockers(shaped, { requiredApprovals: config.requiredApprovals });
  shaped.canMerge = shaped.blockers.length === 0;
  return shaped;
}

// Each environment's own history: the first-parent chain is the sequence of things
// that landed on it (merges, promotions, direct pushes). A merge is a promotion when the
// commit it brought in already sat on the previous lane and isn't a feature branch tip;
// that holds whatever the merge message says (GitHub's reads "from owner/branch").
async function envHistory(env, { reach, featureTips }) {
  const prev = ENVS[ENVS.findIndex((e) => e.id === env.id) - 1];
  const out = await git(['log', '--first-parent', `--max-count=${HISTORY_PER_ENV}`, LOG_FORMAT, `origin/${env.branch}`]);
  return parseLog(out).map((c) => {
    const pr = c.subject.match(/#(\d+)/);
    const brought = c.parents[1];
    const promotion = Boolean(brought && prev && reach[prev.branch].has(brought) && !featureTips.has(brought));
    return {
      env: env.id,
      branch: env.branch,
      sha: c.sha,
      short: c.short,
      subject: c.subject,
      author: c.author,
      date: c.date,
      parents: c.parents,
      merge: c.parents.length > 1,
      pr: pr ? Number(pr[1]) : null,
      kind: promotion ? 'promotion' : c.parents.length > 1 ? 'merge' : 'commit',
    };
  });
}

// Simulated JIRA: every ticket with its workflow status, until its branch is on the first lane
async function simJiraBox(firstEnv, branches) {
  const byName = new Map(branches.map((b) => [b.name, b]));
  const tickets = (await host.jira.list())
    .map((t) => {
      const b = t.branch ? byName.get(t.branch) : null;
      const onLane = Boolean(b && isOn(b, firstEnv));
      const ahead = b ? b.ahead : null;
      const step = jiraFlow.nextStep(t);
      return {
        key: t.key,
        type: t.type,
        summary: t.summary,
        status: t.status,
        statusLabel: jiraFlow.label(t.status),
        branch: t.branch,
        ahead,
        pr: b?.pr || null,
        onLane,
        updatedAt: t.updatedAt,
        next: step ? { ...step, blockers: jiraFlow.transitionBlockers(t, step.to, { ahead }) } : null,
        ticket: resolveTicket({ branch: t.branch, texts: [t.key] }),
      };
    })
    .filter((t) => !t.onLane)
    .sort((a, b) => jiraFlow.ORDER.indexOf(b.status) - jiraFlow.ORDER.indexOf(a.status));
  const byStatus = Object.fromEntries(jiraFlow.STATUSES.map((s) => [s.id, tickets.filter((t) => t.status === s.id).length]));
  return {
    mode: 'workflow',
    lane: { id: firstEnv.id, branch: firstEnv.branch },
    statuses: jiraFlow.STATUSES,
    types: jiraFlow.TYPES,
    byStatus,
    count: tickets.length,
    withPr: tickets.filter((t) => t.pr).length,
    tickets,
  };
}

// Real GitHub without a JIRA connection: tickets read from branch names
function branchJiraBox(firstEnv, branches) {
  const tickets = branches
    .filter((b) => !isOn(b, firstEnv))
    .map((b) => ({
      branch: b.name,
      ticket: b.ticket,
      ahead: b.ahead,
      partial: b.placement[firstEnv.id].state === 'partial',
      missing: b.placement[firstEnv.id].missing,
      stage: b.pr ? 'pr' : 'branch',
      pr: b.pr,
    }))
    .sort((a, b) => (a.stage === b.stage ? 0 : a.stage === 'pr' ? -1 : 1));
  return {
    mode: 'branches',
    lane: { id: firstEnv.id, branch: firstEnv.branch },
    count: tickets.length,
    withPr: tickets.filter((t) => t.stage === 'pr').length,
    tickets,
  };
}

// The environment log: newest entries across all lanes, each with the tickets it brought.
// A merge's second parent is the tip of the branch it brought in: that branch's ticket.
// A promotion carries every branch reachable from its second parent but not its first.
const LOG_ENTRIES = 30;
async function annotateHistory(entries, { featureBranches, ticketByBranch }) {
  const branchByTip = new Map(featureBranches.map((b) => [b.sha, b.name]));
  const newest = entries.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)).slice(0, LOG_ENTRIES);
  return Promise.all(newest.map(async ({ parents, ...h }) => {
    const mergedBranch = h.merge ? branchByTip.get(parents[1]) || null : null;
    let tickets = [];
    if (h.kind === 'promotion') {
      const carried = await Promise.all(featureBranches.map(async (b) => (
        (await isAncestor(b.sha, parents[1])) && !(await isAncestor(b.sha, parents[0])) ? b.name : null
      )));
      tickets = uniqueTickets(carried.filter(Boolean).map((n) => ticketByBranch.get(n)));
    } else {
      const t = (mergedBranch && ticketByBranch.get(mergedBranch)) || resolveTicket({ texts: [h.subject] });
      if (t) tickets = [t];
    }
    return { ...h, mergedBranch, tickets };
  }));
}

async function buildState() {
  const started = Date.now();
  refreshTicketResolver();
  await fetchOrigin();

  const deployWorkflows = [...new Set(ENVS.map((e) => e.deploy?.workflow).filter(Boolean))];
  const [remote, openPrs, repoInfo, deployRuns] = await Promise.all([
    listRemoteBranches(),
    host.listOpenPrs(),
    host.repoInfo(),
    loadDeployRuns(deployWorkflows),
  ]);

  const present = new Set(remote.map((b) => b.name));
  const pullRequests = openPrs.map(shapePr);
  const prByHead = new Map(pullRequests.map((p) => [p.head, p]));
  const reach = await reachability(present);
  const existingEnvs = ENVS.filter((e) => present.has(e.branch));

  // Feature branches: where each one's own work has landed
  const featureBranches = remote.filter((b) => !ENV_BRANCHES.has(b.name));
  const branches = await Promise.all(featureBranches.map(async (b) => {
    const [behind, ahead] = (await git(['rev-list', '--left-right', '--count', `origin/${MAIN}...origin/${b.name}`]))
      .trim().split(/\s+/).map(Number);
    const placement = {};
    for (const env of ENVS) {
      if (!present.has(env.branch)) { placement[env.id] = { state: 'off', missing: ahead }; continue; }
      const missing = await countCommits(`origin/${env.branch}..origin/${b.name}`);
      placement[env.id] = { state: placementState(missing, ahead), missing };
    }
    const envs = ENVS.filter((e) => placement[e.id].state === 'on').map((e) => e.id);
    const pr = prByHead.get(b.name);
    return {
      name: b.name,
      sha: b.short,
      date: b.date,
      author: b.author,
      subject: b.subject,
      ahead,
      behind,
      placement,
      envs,
      stage: envs[envs.length - 1] || (Object.values(placement).some((p) => p.state === 'partial') ? 'partial' : 'unmerged'),
      pr: pr ? { number: pr.number, url: pr.url, base: pr.base } : null,
      ticket: resolveTicket({ branch: b.name, texts: [pr?.title, b.subject] }),
    };
  }));
  branches.sort((a, b) => (a.date < b.date ? 1 : -1));
  const ticketByBranch = new Map(branches.filter((b) => b.ticket).map((b) => [b.name, b.ticket]));
  const ticketsWhere = (pred) => uniqueTickets(branches.filter(pred).map((b) => b.ticket));

  // Environments, with history and what the next promotion would carry
  const featureTips = new Set(featureBranches.map((b) => b.sha));
  const histories = Object.fromEntries(await Promise.all(
    existingEnvs.map(async (e) => [e.id, await envHistory(e, { reach, featureTips })]),
  ));
  const remoteByName = new Map(remote.map((b) => [b.name, b]));
  const environments = [];
  for (let i = 0; i < ENVS.length; i++) {
    const env = ENVS[i];
    const next = ENVS[i + 1];
    const head = remoteByName.get(env.branch);
    const history = histories[env.id] || [];
    let pendingPromotion = null;
    if (next && head && present.has(next.branch)) {
      const range = `origin/${next.branch}..origin/${env.branch}`;
      const commits = parseLog(await git(['log', '--no-merges', '--max-count=30', LOG_FORMAT, range]));
      const [total, changes] = await Promise.all([countCommits(range), countCommits(range, '--no-merges')]);
      const pr = pullRequests.find((p) => p.head === env.branch && p.base === next.branch) || null;
      const carried = branches.filter((b) => isOn(b, env) && !isOn(b, next));
      pendingPromotion = {
        to: next.branch,
        toName: next.name,
        count: total, // every commit, merges included
        changes, // commits excluding merges: the actual work
        shown: commits.length,
        commits: commits.map((c) => ({ short: c.short, subject: c.subject, author: c.author, date: c.date })),
        branches: carried.map((b) => b.name),
        tickets: uniqueTickets(carried.map((b) => b.ticket)),
        pr,
      };
    }
    environments.push({
      id: env.id,
      name: env.name,
      branch: env.branch,
      exists: Boolean(head),
      head: head ? { sha: head.short, subject: head.subject, author: head.author, date: head.date } : null,
      aheadOfMain: head ? await countCommits(`origin/${MAIN}..origin/${env.branch}`) : 0,
      deploy: env.deploy ? {
        workflow: env.deploy.workflow,
        confirm: Boolean(env.confirmDeploy),
        ...summarizeRuns(deployRuns.runs, env.id),
        error: deployRuns.error,
      } : null,
      lastChange: history[0] || null,
      branchesHere: branches.filter((b) => isOn(b, env)).length,
      partialHere: branches.filter((b) => b.placement[env.id].state === 'partial').length,
      ticketsHere: ticketsWhere((b) => isOn(b, env)),
      pendingPromotion,
    });
  }

  // The JIRA box before the first lane: tickets not yet fully on it
  const firstEnv = ENVS[0];
  const jiraBox = host.jira
    ? await simJiraBox(firstEnv, branches)
    : branchJiraBox(firstEnv, branches);

  const history = await annotateHistory(Object.values(histories).flat(), { featureBranches, ticketByBranch });

  const graph = await buildGraph(remote, reach, ticketByBranch);
  const lastEnv = ENVS[ENVS.length - 1];
  const inFlight = ticketsWhere((b) => !isOn(b, lastEnv));
  const waitingForLast = environments[environments.length - 2]?.pendingPromotion?.changes || 0;

  return {
    mode: host.name,
    repo: repoInfo.nameWithOwner,
    repoUrl: repoInfo.url,
    generatedAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    counts: {
      branches: branches.length,
      unmerged: branches.filter((b) => b.stage === 'unmerged').length,
      openPrs: pullRequests.length,
      mergeable: pullRequests.filter((p) => p.canMerge).length,
      ticketsInFlight: new Set([
        ...inFlight.map((t) => t.key),
        ...(jiraBox.mode === 'workflow' ? jiraBox.tickets.map((t) => t.key) : []),
      ]).size,
      jiraInFlight: jiraBox.count,
      waitingForLast,
      placeholderTickets: branches.filter((b) => b.ticket?.placeholder).length,
    },
    lastEnv: { id: lastEnv.id, branch: lastEnv.branch },
    jiraBox,
    config: {
      mainBranch: MAIN,
      requiredApprovals: config.requiredApprovals,
      mergeMethod: config.mergeMethod,
      environments: ENVS,
    },
    environments,
    pullRequests,
    branches,
    history,
    graph,
  };
}

async function getState({ fresh = false } = {}) {
  if (!fresh && cache && Date.now() - cachedAt < TTL_MS) return cache;
  cache = await buildState();
  cachedAt = Date.now();
  return cache;
}

module.exports = { getState, invalidate, shapePr, ENVS, MAIN, config };
