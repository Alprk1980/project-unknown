# Deploy board

A process-first board for promoting work through three long-lived branches:

```
feature/* → tst → uat → prd
```

It shows every branch, which environment branch already contains it, open PRs with
their approval and check status, and what is waiting to be promoted. Approvals,
merges and promotion PRs all go through GitHub as you (via the `gh` CLI).

## Run

Requires Node 20+, `git`, and an authenticated `gh` (`gh auth status`).

```sh
cd deploy-board
npm start           # http://127.0.0.1:4680
npm run check       # syntax checks + unit tests
```

Set `PORT` to override the port. The server binds to `127.0.0.1` only.

## Configure

`config.json`:

| key                 | meaning                                                         |
|---------------------|-----------------------------------------------------------------|
| `mainBranch`        | the branch feature work starts from (`main`)                    |
| `environments`      | ordered promotion chain; each step may only move one place along |
| `requiredApprovals` | approvals (from people other than the author) before a merge    |
| `mergeMethod`       | `merge`, `squash` or `rebase` for `gh pr merge`                  |
| `confirmMerge`      | on an environment: the user must type the branch name to merge   |

## Rules the board enforces

- **Merge** is blocked (in the UI and on the server) until the PR has:
  not a draft, no changes requested, enough approvals, no failing or running checks,
  and no merge conflicts. Each blocker is listed on the PR card.
- **Approve** is refused on draft PRs. Authors cannot count as their own approver.
- **Promote** opens a PR one step along the chain, only when the source is ahead of
  the target and no promotion PR is already open.
- **Production merges** need the operator to type `prd` in the confirm dialog.

## Data

Nothing is stored locally. State is rebuilt from `git` (remote refs, `branch --merged`,
`rev-list` counts) and `gh` (open PRs, reviews, checks, recent merges). The board caches
for 15 seconds; **Refresh** forces a re-fetch, and the page re-polls every 30 seconds.

Smoke test entry for the deploy board flow.
