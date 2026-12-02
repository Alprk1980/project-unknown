// Real GitHub, through the gh CLI, acting as the signed-in user.
const { exec, execJson } = require('../exec');

const PR_FIELDS = [
  'number', 'title', 'headRefName', 'baseRefName', 'author', 'isDraft', 'reviews',
  'statusCheckRollup', 'url', 'updatedAt', 'mergeStateStatus', 'reviewDecision',
].join(',');
const RUN_FIELDS = 'databaseId,status,conclusion,headBranch,createdAt,url,displayTitle';

module.exports = {
  name: 'github',

  repoInfo: () => execJson('gh', ['repo', 'view', '--json', 'nameWithOwner,url']),

  listOpenPrs: () => execJson('gh', ['pr', 'list', '--state', 'open', '--limit', '100', '--json', PR_FIELDS]),

  viewPr: (number) => execJson('gh', ['pr', 'view', String(number), '--json', PR_FIELDS]),

  findOpenPrs: ({ head, base }) => execJson('gh', ['pr', 'list', '--state', 'open', '--head', head, '--base', base,
    '--json', 'number,url']),

  createPr: async ({ base, head, title, body }) => (
    await exec('gh', ['pr', 'create', '--base', base, '--head', head, '--title', title, '--body', body])
  ).trim(),

  approvePr: (number) => exec('gh', ['pr', 'review', String(number), '--approve', '--body', 'Approved via deploy board']),

  mergePr: (number, method) => exec('gh', ['pr', 'merge', String(number), `--${method}`]),

  listRuns: (workflow, limit) => execJson('gh', ['run', 'list', '--workflow', workflow, '--limit', String(limit),
    '--json', RUN_FIELDS]),

  dispatchDeploy: ({ workflow, ref, envId }) => exec('gh', ['workflow', 'run', workflow, '--ref', ref,
    '-f', `environment=${envId}`]),
};
