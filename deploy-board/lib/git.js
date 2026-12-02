// Git helpers shared by the board's state, its actions and the simulation.
// Every call runs in the managed repo (see repoRoot in exec.js) unless a cwd is given.
const { exec } = require('./exec');

const git = (args, opts) => exec('git', args, opts);
const lines = (out) => out.split('\n').filter(Boolean);

// Commits in `range` (e.g. origin/tst..origin/feature-x); extra flags such as --no-merges
const countCommits = async (range, ...flags) => parseInt((await git(['rev-list', '--count', ...flags, range])).trim(), 10);

const remoteBranchExists = (name) => git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${name}`])
  .then(() => true, () => false);

const isAncestor = (a, b) => git(['merge-base', '--is-ancestor', a, b]).then(() => true, () => false);

const fetchOrigin = () => git(['fetch', '-q', '--prune', 'origin']);

// Check out origin/<base> detached, let `work` add commits, then push the result to <target>.
// Used by the simulation for merges and for a ticket's first commit.
async function commitOnto(base, target, work) {
  await fetchOrigin();
  await git(['checkout', '-q', '--detach', `origin/${base}`]);
  await work();
  await git(['push', '-q', 'origin', `HEAD:refs/heads/${target}`]);
}

module.exports = { git, lines, countCommits, remoteBranchExists, isAncestor, fetchOrigin, commitOnto };
