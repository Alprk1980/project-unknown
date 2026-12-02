// Onboarding spotlight tour. Starts from "▶ Take the tour" in the header, or from a /#tour link.
//
//   Guided tour  spotlights each part of the board and explains it. Read-only, any mode.
//   Live demo    (simulation only) raises a demo ticket and walks it all the way to production
//                through the board's real API and gates, pausing at each step to show what changed.
(() => {
  const board = window.deployBoard;
  if (!board) return;
  const { esc } = board;
  const $ = (sel) => document.querySelector(sel);
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const WAIT_LIMIT_MS = 90_000;

  // ---------- reading the board ----------
  const S = () => board.state();
  const lanes = () => S().config.environments;
  const laneState = (id) => S().environments.find((e) => e.id === id);
  const envCard = (branch) => [...document.querySelectorAll('article.env')]
    .find((a) => a.querySelector('.env-tag')?.textContent === branch);
  const jiraRow = (key) => [...document.querySelectorAll('.jira-row')]
    .find((r) => r.querySelector('.ticket-key')?.textContent === key);
  const prState = (n) => S().pullRequests.find((p) => p.number === n);
  const prNumber = (url) => Number((String(url).match(/(\d+)\s*$/) || [])[1]) || null;
  const post = (path, body = {}) => board.api(path, body);

  // ---------- steps ----------
  // { title, body(ctx), target(ctx) -> element, section?, run?(ctx), wait?: { until(ctx), label } }
  // run and wait apply to the live demo only. A step's text describes what it just did.
  function guidedSteps() {
    const first = lanes()[0];
    const last = lanes()[lanes().length - 1];
    return [
      {
        title: 'The numbers at a glance',
        body: () => 'Tickets still in flight, open pull requests, how many are ready to merge, and how much is waiting for production.',
        target: () => $('#stats'),
      },
      {
        title: 'Every change starts in JIRA',
        body: () => 'A ticket is raised as a feature or a bug, then moves Raised → Change approved → In work → Ready to deploy. '
          + 'Each ticket shows exactly one next step, and steps can\'t be skipped.',
        target: () => $('.jira-card'),
        section: 'pipeline',
      },
      {
        title: `Push to ${first.name}`,
        body: () => `When a ticket is ready, Push to Test opens a pull request into ${first.branch}. That PR is the only way in.`,
        target: () => $('.jira-row') || $('.jira-card'),
        section: 'pipeline',
      },
      {
        title: 'Every move is a pull request',
        body: () => `Each PR card lists what blocks it: approvals (${S().config.requiredApprovals} needed, never the author's own), `
          + 'checks, conflicts. Merge only lights up when nothing blocks it.',
        target: () => $('.pr') || $('[data-section="prs"]'),
        section: 'prs',
      },
      {
        title: 'Each lane',
        body: () => 'A lane card shows its head commit, the tickets on it, the last deploy, and what is waiting to move to the next lane.',
        target: () => envCard(first.branch),
        section: 'pipeline',
      },
      {
        title: 'Deploy',
        body: () => `Deploy runs the lane's deploy workflow. ${last.name} asks you to type "${last.branch}" first, for merges too.`,
        target: () => envCard(first.branch)?.querySelector('.deploy'),
        section: 'pipeline',
      },
      {
        title: 'Promote, one gate at a time',
        body: () => 'Promote opens a PR from one lane to the next, listing the tickets it carries. '
          + 'It needs the same approval and checks before it can merge.',
        target: () => envCard(first.branch)?.querySelector('.promo'),
        section: 'pipeline',
      },
      ...commonEnding(),
    ];
  }

  function liveSteps() {
    const steps = [];
    const all = lanes();
    const first = all[0];

    steps.push({
      title: 'Raise a ticket',
      run: async (ctx) => {
        ctx.summary = `Tour demo ${new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
        ctx.key = (await post('/api/jira/tickets', { type: 'feature', summary: ctx.summary })).key;
      },
      wait: { until: (ctx) => S().jiraBox.tickets.some((t) => t.key === ctx.key), label: 'Raising…' },
      body: (ctx) => `Raised ${ctx.key} "${ctx.summary}". New tickets start as Raised, with one next step.`,
      target: (ctx) => jiraRow(ctx.key),
      section: 'pipeline',
    });

    const jiraStep = (to, title, text) => ({
      title,
      run: (ctx) => post(`/api/jira/tickets/${ctx.key}/advance`, { to }),
      wait: { until: (ctx) => S().jiraBox.tickets.find((t) => t.key === ctx.key)?.status === to, label: 'Updating JIRA…' },
      body: text,
      target: (ctx) => jiraRow(ctx.key),
      section: 'pipeline',
    });
    steps.push(jiraStep('approved', 'Change approved',
      () => 'Someone agreed the change should be made. Until then the board refuses to start work: steps can\'t be skipped.'));
    steps.push(jiraStep('in_work', 'In work', (ctx) => {
      const t = S().jiraBox.tickets.find((x) => x.key === ctx.key);
      return `The board created branch ${t?.branch || ''} with a commit, standing in for the developer's work.`;
    }));
    steps.push(jiraStep('ready', 'Ready to deploy', () => 'Allowed only once the branch has commits.'));

    steps.push({
      title: `Push to ${first.name}`,
      run: async (ctx) => { ctx.pr = prNumber((await post(`/api/jira/tickets/${ctx.key}/advance`, { to: 'pr_open' })).url); },
      wait: { until: (ctx) => Boolean(prState(ctx.pr)), label: 'Opening the pull request…' },
      body: (ctx) => `Push to Test opened PR #${ctx.pr} into ${first.branch}. It can't merge yet: the card lists why.`,
      target: (ctx) => $(`#pr-${ctx.pr}`),
      section: 'prs',
    });
    steps.push(...approveAndMerge(first, (ctx) => ctx.pr, 'feature'));

    all.forEach((env, i) => {
      steps.push(deployStep(env));
      const next = all[i + 1];
      if (!next) return;
      steps.push({
        title: `Promote ${env.branch} → ${next.branch}`,
        run: async (ctx) => { ctx.promo = prNumber((await post('/api/promote', { from: env.branch, to: next.branch })).url); },
        wait: { until: (ctx) => Boolean(prState(ctx.promo)), label: 'Opening the promotion…' },
        body: (ctx) => `Promote opened PR #${ctx.promo} from ${env.branch} into ${next.branch}, carrying ${ctx.key}. Same gate: an approval and checks.`,
        target: (ctx) => $(`#pr-${ctx.promo}`),
        section: 'prs',
      });
      steps.push(...approveAndMerge(next, (ctx) => ctx.promo, 'promotion'));
    });

    steps.push({
      title: 'Live',
      body: (ctx) => `${ctx.key} is in production. Hide live (L) hides work already there from the earlier lanes, `
        + 'the branch list and the log, so the board shows what still has to move.',
      target: () => $('#hide-live'),
    });
    return [...steps, ...commonEnding()];
  }

  // Approve as the simulated reviewer, wait for simulated CI, then merge into `env`
  function approveAndMerge(env, prOf, kind) {
    const typed = Boolean(env.confirmMerge);
    return [
      {
        title: 'Approve, then wait for checks',
        run: (ctx) => post(`/api/prs/${prOf(ctx)}/approve`),
        wait: { until: (ctx) => prState(prOf(ctx))?.canMerge, label: 'Approved. Waiting for the simulated CI check…' },
        body: (ctx) => `sim-reviewer approved PR #${prOf(ctx)} (authors can't approve their own work), and the ci/sim check passed. `
          + 'Nothing blocks it now, so Merge is enabled.',
        target: (ctx) => $(`#pr-${prOf(ctx)}`),
        section: 'prs',
      },
      {
        title: `Merge into ${env.branch}`,
        run: (ctx) => post(`/api/prs/${prOf(ctx)}/merge`, typed ? { confirm: env.branch } : {}),
        wait: { until: (ctx) => laneState(env.id)?.ticketsHere.some((t) => t.key === ctx.key), label: 'Merging…' },
        body: (ctx) => `${ctx.key} is on ${env.branch} now${kind === 'feature' ? ', and has left the JIRA box' : ''}.`
          + (typed ? ` ${env.name} needs "${env.branch}" typed to merge: the tour typed it for you.` : ''),
        target: () => envCard(env.branch),
        section: 'pipeline',
      },
    ];
  }

  function deployStep(env) {
    const typed = Boolean(env.confirmDeploy);
    return {
      title: `Deploy ${env.name}`,
      run: async (ctx) => {
        ctx.lastRun = { ...(ctx.lastRun || {}), [env.id]: laneState(env.id)?.deploy?.last?.id ?? null };
        await post(`/api/envs/${env.id}/deploy`, typed ? { confirm: env.branch } : {});
      },
      wait: {
        until: (ctx) => {
          const d = laneState(env.id)?.deploy;
          return Boolean(d && (d.active || (d.last && d.last.id !== ctx.lastRun[env.id])));
        },
        label: 'Starting the deploy…',
      },
      body: () => `The deploy workflow is running for ${env.branch}; the card shows it queued, running, then passed.`
        + (typed ? ` ${env.name} needs "${env.branch}" typed to deploy: the tour typed it for you.` : ''),
      target: () => envCard(env.branch)?.querySelector('.deploy'),
      section: 'pipeline',
    };
  }

  function commonEnding() {
    return [
      {
        title: 'Environment log',
        body: () => 'What landed on each lane, newest first: merges and promotions, with the tickets each one brought.',
        target: () => $('[data-section="history"]'),
        section: 'history',
      },
      {
        title: 'The tree',
        body: () => 'Every branch and merge, coloured by the furthest lane each commit has reached. Click a branch name below to find it here.',
        target: () => $('[data-section="tree"]'),
        section: 'tree',
      },
      {
        title: 'Branches',
        body: () => 'Each branch with its ticket and whether it is fully on, partly on, or not on each lane.',
        target: () => $('[data-section="branches"]'),
        section: 'branches',
      },
      {
        title: 'That\'s the flow',
        body: () => 'Keys: R refresh, L Hide live, / filter branches. Start this tour any time from ▶ Take the tour, or share a /#tour link.',
        target: () => $('.kbd-hint'),
      },
    ];
  }

  // ---------- spotlight ----------
  const root = document.createElement('div');
  root.className = 'tour';
  root.hidden = true;
  root.innerHTML = `
    <div class="tour-shield"></div>
    <div class="tour-spot"></div>
    <div class="tour-tip" role="dialog" aria-modal="true" aria-labelledby="tour-title">
      <div class="tour-count label"></div>
      <h3 id="tour-title" class="tour-title"></h3>
      <p class="tour-body"></p>
      <div class="tour-status small" aria-live="polite"></div>
      <div class="tour-actions"></div>
    </div>`;
  document.body.appendChild(root);
  const spot = root.querySelector('.tour-spot');
  const tip = root.querySelector('.tour-tip');

  let tour = null; // { steps, i, live, ctx, working }
  let frame = null;

  const PAD = 6;
  function place() {
    if (!tour) return;
    const step = tour.steps[tour.i];
    const el = step?.target?.(tour.ctx);
    const rect = el && el.offsetParent !== null ? el.getBoundingClientRect() : null;
    const tw = tip.offsetWidth;
    const th = tip.offsetHeight;
    if (!rect) {
      spot.classList.add('none');
      tip.style.left = `${Math.max(16, (innerWidth - tw) / 2)}px`;
      tip.style.top = `${Math.max(16, (innerHeight - th) / 2)}px`;
    } else {
      spot.classList.remove('none');
      Object.assign(spot.style, {
        left: `${rect.left - PAD}px`, top: `${rect.top - PAD}px`,
        width: `${rect.width + PAD * 2}px`, height: `${rect.height + PAD * 2}px`,
      });
      // Below the target if it fits, else above, else pinned to the bottom of the screen
      let top = rect.bottom + PAD + 12;
      if (top + th > innerHeight - 12) top = rect.top - PAD - 12 - th;
      if (top < 12) top = innerHeight - th - 16;
      const left = Math.min(Math.max(16, rect.left), innerWidth - tw - 16);
      tip.style.left = `${left}px`;
      tip.style.top = `${top}px`;
    }
    frame = requestAnimationFrame(place);
  }

  function scrollTo(el) {
    if (!el) return;
    const tall = el.getBoundingClientRect().height > innerHeight * 0.55;
    el.scrollIntoView({ behavior: 'smooth', block: tall ? 'start' : 'center' });
  }

  function setActions(buttons) {
    tip.querySelector('.tour-actions').innerHTML = buttons.map(([act, text, cls = 'ghost', disabled = false]) => (
      act ? `<button class="btn sm ${cls}" data-tour="${act}" ${disabled ? 'disabled' : ''}>${esc(text)}</button>` : '<span class="tour-gap"></span>'
    )).join('');
  }

  function fill({ count, title, body, status = '' }) {
    tip.querySelector('.tour-count').textContent = count;
    tip.querySelector('.tour-title').textContent = title;
    tip.querySelector('.tour-body').textContent = body;
    tip.querySelector('.tour-status').textContent = status;
  }

  // ---------- flow ----------
  function open() {
    if (!S()) { setTimeout(open, 200); return; } // wait for the first state
    tour = { steps: [], i: -1, live: false, ctx: {}, working: false };
    root.hidden = false;
    document.body.classList.add('touring');
    const sim = S().mode === 'sim';
    const chain = ['JIRA', ...lanes().map((e) => e.branch)].join(' → ');
    fill({
      count: 'Tour',
      title: 'How work moves through the board',
      body: `Every change starts as a JIRA ticket and moves one gate at a time: ${chain}. Each move is a pull request that needs `
        + `an approval and passing checks. ${sim
          ? 'The guided tour explains each part. The live demo raises a demo ticket in this simulation and takes it all the way to production, pausing at each step.'
          : 'This tour spotlights each part and explains it.'}`,
    });
    setActions([['end', 'Not now'], [null], ...(sim ? [['live', 'Live demo']] : []), ['guided', 'Guided tour', 'primary']]);
    if (!frame) place();
    tip.querySelector('[data-tour="guided"]').focus();
  }

  function begin(live) {
    tour.live = live;
    tour.steps = live ? liveSteps() : guidedSteps();
    go(0);
  }

  async function go(i) {
    if (!tour || tour.working) return;
    if (i >= tour.steps.length) { end(); return; }
    tour.i = i;
    const step = tour.steps[i];
    const count = `Step ${i + 1} of ${tour.steps.length}${tour.live ? ' · live demo' : ''}`;
    if (step.section) board.expand(step.section);
    const lastStep = i === tour.steps.length - 1;
    const nav = (nextDisabled) => setActions([
      ['end', 'End tour'], [null],
      ...(tour.live ? [] : [['back', 'Back', 'ghost', i === 0]]),
      ['next', lastStep ? 'Finish' : 'Next', 'primary', nextDisabled],
    ]);

    if (tour.live && step.run && !step.done) {
      tour.working = true;
      fill({ count, title: step.title, body: '', status: 'Working…' });
      nav(true);
      try {
        await step.run(tour.ctx);
        await board.refresh();
        if (step.wait) {
          fill({ count, title: step.title, body: '', status: step.wait.label });
          const until = Date.now() + WAIT_LIMIT_MS;
          while (!step.wait.until(tour.ctx)) {
            if (Date.now() > until) throw new Error('This is taking longer than expected. The board is still usable; end the tour and check the step.');
            await wait(1000);
            await board.refresh();
          }
        }
        step.done = true;
      } catch (err) {
        tour.working = false;
        fill({ count, title: step.title, body: 'The demo stopped here.', status: err.message });
        setActions([['end', 'End tour', 'primary']]);
        return;
      }
      tour.working = false;
    }

    fill({ count, title: step.title, body: step.body(tour.ctx) });
    nav(false);
    scrollTo(step.target?.(tour.ctx));
    tip.querySelector('[data-tour="next"]').focus({ preventScroll: true });
  }

  function end() {
    tour = null;
    root.hidden = true;
    document.body.classList.remove('touring');
    if (frame) cancelAnimationFrame(frame);
    frame = null;
    if (location.hash === '#tour') history.replaceState(null, '', location.pathname + location.search);
  }

  // ---------- events ----------
  root.addEventListener('click', (e) => {
    const act = e.target.closest('[data-tour]')?.dataset.tour;
    if (!act || e.target.closest('button')?.disabled) return;
    if (act === 'end') end();
    else if (act === 'guided') begin(false);
    else if (act === 'live') begin(true);
    else if (act === 'next') go(tour.i + 1);
    else if (act === 'back' && tour.i > 0) go(tour.i - 1);
  });

  // Captured first, so the board's own shortcuts never see keys while the tour is open
  document.addEventListener('keydown', (e) => {
    if (!tour) return;
    const next = tip.querySelector('[data-tour="next"]');
    if (e.key === 'Escape') end();
    else if ((e.key === 'ArrowRight' || e.key === 'Enter') && next && !next.disabled && tour.i >= 0) go(tour.i + 1);
    else if (e.key === 'ArrowLeft' && !tour.live && tour.i > 0) go(tour.i - 1);
    else return;
    e.preventDefault();
    e.stopPropagation();
  }, true);

  $('#tour-start').addEventListener('click', (e) => {
    e.preventDefault();
    if (!tour) open();
  });
  // A /#tour link opens it straight away
  const fromHash = () => { if (location.hash === '#tour' && !tour) open(); };
  window.addEventListener('hashchange', fromHash);
  fromHash();
})();
