# Deploy board

A process-first board for promoting work through three long-lived branches:

```
JIRA ticket → feature branch → tst → uat → prd
```

It shows:

- **Pipeline:** each environment's head, last change, the tickets on it, and exactly which
  tickets and commits the next promotion would carry.
- **Pull requests:** approval and check status, with every reason a PR cannot merge yet.
- **Tree:** a `git log --graph` view of all branches. Each commit is coloured by the
  furthest environment it has reached (prd blue, uat white, tst grey), with a tst/uat/prd
  column on every row.
- **Branches:** every feature branch with its ticket and whether it is fully on, partly on
  (newer commits not yet merged), or not on each environment.
- **Environment log:** what landed on each environment (merges, promotions, pushes), with
  the tickets each one brought in.

Approvals, merges and promotion PRs all go through GitHub as you (via the `gh` CLI).

## Run

Requires Node 20+, `git`, and an authenticated `gh` (`gh auth status`).

```sh
cd deploy-board
npm start           # http://127.0.0.1:4680
npm run check       # syntax checks + unit tests
```

Set `PORT` to override the port. The server binds to `127.0.0.1` only.

### Point it at another repo

By default the board manages the repo it lives in. To try it on a dummy repo instead, set
`DEPLOY_BOARD_REPO` to a local checkout of that repo:

```sh
DEPLOY_BOARD_REPO=/path/to/deploy-board-sandbox npm start
```

The board's `gh` and `git` commands then run in that checkout, so the same
approvals, merges, promotions and deploys apply to that repo, not this one. The
deploy workflow must exist on the sandbox's `main`, and its environment branches
(`tst`, `uat`, `prd`) must exist too.

### Simulation mode: walk the whole workflow locally

```sh
npm run sim          # set up once, then start the board in simulation mode
npm run sim:reset    # throw the simulation away and start again
```

Nothing touches GitHub. Git is real: a bare "origin" and a working clone live in
`deploy-board/.sim/` (git-ignored), so branches, merges and promotions are genuine
commits. Everything else is simulated, in a JSON file inside that clone's `.git`:

- **JIRA:** tickets follow Raised → Change approved → In work → Ready to deploy →
  Push to Test. Each ticket shows one next-step button, and steps can't be skipped.
  "Start work" creates the ticket's branch with a commit. "Mark ready" needs commits on
  the branch. "Push to Test" opens the PR into `tst`.
- **Reviews:** Approve approves as `sim-reviewer`, so the one-approval gate can be met.
- **CI:** each PR gets a `ci/sim` check that runs for 6 seconds, then passes.
- **Deploys:** a run is queued, runs, and succeeds over about 12 seconds.

The page refreshes every 4 seconds in this mode. `test/sim-flow.test.js` walks one
ticket from Raised to production through every gate, in code.

## Access token

The board can approve and merge as you, so every page and API call needs a token.
On first start the server writes one to `deploy-board/.token` (mode 600, git-ignored),
or set `DEPLOY_BOARD_TOKEN` instead.

Open `http://127.0.0.1:4680/?token=<token>` once: it sets a 30-day cookie and removes the
token from the address bar. Scripts can send it as an `X-Deploy-Token` header.
To rotate it, delete `.token` and restart.

## Reach it from other devices (Tailscale)

```sh
tailscale serve --bg --https=8443 http://127.0.0.1:4680   # tailnet only
tailscale serve --https=8443 off                          # stop sharing
```

Then open `https://<this-machine>.<tailnet>.ts.net:8443/?token=<token>` on any device on
your tailnet.

## JIRA tickets

Each branch, PR, tree tip and log entry shows the ticket that triggered it. The key is
taken from, in order:

1. the branch name, e.g. `feature/DEP-123-login-limits`
2. the PR title or commit subject, e.g. `DEP-123: limit logins`
3. `jira.branchTickets` in `config.json`

Promotions list every ticket they carry, worked out from git ancestry.

Keys from `jira.branchTickets` are treated as placeholders and drawn with a dashed border,
so nobody mistakes them for real tickets. Set `jira.baseUrl` (for example
`https://yourco.atlassian.net/browse/`) to make the keys clickable. In simulation mode
the tickets and their summaries come from the simulated JIRA instead.

## Configure

`config.json`:

| key                  | meaning                                                          |
|----------------------|------------------------------------------------------------------|
| `mainBranch`         | the branch feature work starts from (`main`)                     |
| `environments`       | ordered promotion chain; each step may only move one place along |
| `requiredApprovals`  | approvals (from people other than the author) before a merge     |
| `mergeMethod`        | `merge`, `squash` or `rebase` for `gh pr merge`                   |
| `confirmMerge`       | on an environment: the user must type the branch name to merge    |
| `confirmDeploy`      | on an environment: the user must type the branch name to deploy   |
| `deploy.workflow`    | on an environment: the GitHub Actions workflow its Deploy runs    |
| `deployRunLimit`     | how many recent deploy runs to read per workflow                  |
| `jira.baseUrl`       | ticket link prefix; `null` shows keys without links               |
| `jira.keyPattern`    | regex for a ticket key (default `[A-Z][A-Z0-9]+-\d+`)             |
| `jira.branchTickets` | branch → key fallback, shown as a placeholder                     |
| `jira.tickets`       | key → summary shown next to the key                               |

## Onboarding tour

**▶ Take the tour** in the header (or a `/#tour` link) spotlights each part of the board in
turn. Arrow keys move through it, Esc leaves.

- **Guided tour** explains every part of the flow, end to end. Read-only; works in any mode.
- **Live demo** (simulation only) raises a demo ticket and takes it all the way to
  production through the board's real API and gates (approvals, CI, typed confirmations),
  pausing at each step to show what changed. It adds that ticket to the simulation;
  `npm run sim:reset` clears it.

## Views and shortcuts

- **Hide live** (on by default, remembered per browser) hides work already on the last
  lane: those branches leave the Branches table, their tickets leave the earlier lanes'
  cards, and log entries that only carried live tickets are hidden. The Production card
  still shows what is live, and every hidden count is shown. The tree is never filtered.
- Each section collapses from its heading.
- Keys: **R** refresh, **L** toggle Hide live, **/** filter branches, **Esc** leave the filter.

## Rules the board enforces

- **Merge** is blocked (in the UI and on the server) until the PR has:
  not a draft, no changes requested, enough approvals, no failing or running checks,
  and no merge conflicts. Each blocker is listed on the PR card.
- **Approve** is refused on draft PRs. Authors cannot count as their own approver.
- **Promote** opens a PR one step along the chain, only when the source is ahead of
  the target and no promotion PR is already open.
- **Production merges** need the operator to type `prd` in the confirm dialog.

## Data

Nothing is stored locally. State is rebuilt from `git` (remote refs, `rev-list` counts,
first-parent history of each environment, the newest 200 commits for the tree) and `gh`
(open PRs, reviews, checks). The board caches for 15 seconds; **Refresh** forces a
re-fetch, and the page re-polls every 30 seconds.

## Look

Black, white and electric blue (`#00d7ff`), set in Aptos and Aptos Mono. Aptos ships with
Microsoft 365. On machines without it, the page falls back to Segoe UI or the system font.
