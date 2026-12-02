(() => {
  const $ = (sel) => document.querySelector(sel);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const plural = (n, word, many = `${word}s`) => `${n} ${n === 1 ? word : many}`;
  const capitalize = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
  const REFRESH_MS = 30_000;
  const TREE_ROWS = 60; // rows shown before "Show all"
  let state = null;
  let busy = false;
  let treeExpanded = false;
  let branchFilter = '';

  // Hide work that is already live (fully on the last lane). On by default; per browser.
  const HIDE_LIVE_KEY = 'deploy-board-hide-live';
  let hideLive = (() => { try { return localStorage.getItem(HIDE_LIVE_KEY) !== '0'; } catch { return true; } })();
  let live = { branches: new Set(), tickets: new Set() }; // rebuilt on every render

  // ---------- helpers ----------
  function ago(iso) {
    if (!iso) return '—';
    const s = Math.round((Date.now() - new Date(iso)) / 1000);
    if (s < 60) return 'just now';
    for (const [u, n] of [['d', 86400], ['h', 3600], ['m', 60]]) if (s >= n) return `${Math.floor(s / n)}${u} ago`;
    return 'just now';
  }

  function toast(msg, kind = 'info', href) {
    const el = document.createElement('div');
    el.className = `toast ${kind === 'error' ? 'err' : kind === 'ok' ? 'ok' : ''}`;
    el.innerHTML = esc(msg) + (href ? ` · ${link(href, 'Open')}` : '');
    $('#toasts').appendChild(el);
    setTimeout(() => el.remove(), kind === 'error' ? 7000 : 4500);
  }

  function dialog({ title, body, list = null, ok = 'Confirm', danger = false, inputLabel = null, expected = null }) {
    return new Promise((resolve) => {
      const d = $('#dialog');
      const form = $('#dialog-form');
      const input = $('#dialog-input');
      $('#dialog-title').textContent = title;
      $('#dialog-body').textContent = body;
      const listEl = $('#dialog-list');
      listEl.hidden = !list?.length;
      listEl.innerHTML = (list || []).map((item) => `<li>${esc(item)}</li>`).join('');
      $('#dialog-ok').textContent = ok;
      $('#dialog-ok').className = `btn ${danger ? 'danger' : 'primary'}`;
      $('#dialog-input-wrap').hidden = !inputLabel;
      const okBtn = $('#dialog-ok');
      const hint = $('#dialog-hint');
      const matches = () => !expected || input.value.trim() === expected;
      const onInput = () => {
        okBtn.disabled = !matches();
        hint.textContent = input.value && !matches() ? `Doesn't match "${expected}" yet` : '';
      };
      if (inputLabel) {
        $('#dialog-input-label').textContent = inputLabel;
        input.value = '';
        input.placeholder = expected || '';
        input.addEventListener('input', onInput);
      }
      onInput();
      d.hidden = false;
      setTimeout(() => (inputLabel ? input : $('#dialog-ok')).focus(), 20);

      const close = (result) => {
        d.hidden = true;
        form.removeEventListener('submit', onSubmit);
        input.removeEventListener('input', onInput);
        okBtn.disabled = false;
        hint.textContent = '';
        $('#dialog-cancel').removeEventListener('click', onCancel);
        d.removeEventListener('click', onBackdrop);
        document.removeEventListener('keydown', onKey);
        resolve(result);
      };
      const onSubmit = (e) => {
        e.preventDefault();
        if (!matches()) { input.focus(); return; }
        close(inputLabel ? input.value.trim() : true);
      };
      const onCancel = () => close(false);
      const onBackdrop = (e) => { if (e.target === d) close(false); };
      const onKey = (e) => { if (e.key === 'Escape') close(false); };
      form.addEventListener('submit', onSubmit);
      $('#dialog-cancel').addEventListener('click', onCancel);
      d.addEventListener('click', onBackdrop);
      document.addEventListener('keydown', onKey);
    });
  }

  async function api(path, body) {
    const res = await fetch(path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `Request failed (${res.status})`);
      err.details = data.details;
      throw err;
    }
    return data;
  }

  async function act(fn) {
    if (busy) return;
    busy = true;
    document.body.classList.add('refreshing');
    try {
      const result = await fn();
      toast(result.message, 'ok', result.url);
    } catch (err) {
      toast(err.message, 'error');
    } finally {
      busy = false;
      document.body.classList.remove('refreshing');
      await load({ fresh: true });
    }
  }

  const envById = (id) => state.config.environments.find((e) => e.id === id);
  const envByBranch = (branch) => state.config.environments.find((e) => e.branch === branch);
  const envStyle = (id) => `style="--env-color: var(--${esc(id)})"`;
  const lanesUp = () => state.environments.filter((e) => e.exists).length;
  const ticketLine = (t) => `${t.key}${t.summary ? ` · ${t.summary}` : ''}`;

  // What is live: branches fully on the last lane, and their tickets
  function computeLive() {
    const last = state.lastEnv.id;
    const branches = state.branches.filter((b) => b.placement[last]?.state === 'on');
    return {
      branches: new Set(branches.map((b) => b.name)),
      tickets: new Set(branches.map((b) => b.ticket?.key).filter(Boolean)),
    };
  }
  const isLiveTicket = (t) => live.tickets.has(t.key);
  // Lanes before the last one drop live tickets when hiding; the last lane shows what is live
  const shownTickets = (env) => (hideLive && env.id !== state.lastEnv.id
    ? env.ticketsHere.filter((t) => !isLiveTicket(t))
    : env.ticketsHere);
  const hiddenNote = (n) => (hideLive && n ? ` · ${n} live hidden` : '');

  // In-page links (the simulation's #pr-1) stay in the tab; real ones open a new tab
  function link(url, inner, { cls = '', title = '' } = {}) {
    const external = url && !url.startsWith('#');
    return `<a ${cls ? `class="${cls}" ` : ''}href="${esc(url)}"${title ? ` title="${esc(title)}"` : ''}`
      + `${external ? ' target="_blank" rel="noopener"' : ''}>${inner}</a>`;
  }

  // A small labelled figure: env cards and the JIRA box
  const statBox = (label, value, sub = '') => `<div class="stat"><div class="label">${esc(label)}</div>`
    + `<div class="value">${value}</div>${sub ? `<div class="small muted">${sub}</div>` : ''}</div>`;

  const ARROW = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="square"><path d="M4 12h15M13 6l6 6-6 6"/></svg>';
  const flowArrow = (count) => `<div class="flow ${count ? 'live' : ''}" aria-hidden="true">${ARROW}`
    + `${count ? `<span class="flow-count">${count}</span>` : ''}</div>`;

  // Ask before a gated action; a lane with typed confirmation must have its branch typed.
  // Resolves to { confirm } to send, or null if cancelled.
  async function confirmAction({ title, body, list, ok, typed, word }) {
    const answer = await dialog({
      title,
      body: typed ? `${body} Type "${word}" to confirm.` : body,
      list,
      ok,
      danger: typed,
      inputLabel: typed ? `Type "${word}" to confirm` : null,
      expected: typed ? word : null,
    });
    if (!answer) return null;
    return { confirm: typeof answer === 'string' ? answer : undefined };
  }

  // ---------- JIRA tickets ----------
  const SOURCE_LABEL = { branch: 'from the branch name', text: 'from the PR title or commit', placeholder: 'placeholder key (made up)' };

  function ticketChip(t, { summary = false } = {}) {
    if (!t) return '';
    const title = `${t.key}${t.summary ? ` · ${t.summary}` : ''} — ${SOURCE_LABEL[t.source] || ''}`;
    const inner = `<span class="ticket-key">${esc(t.key)}</span>${summary && t.summary ? `<span class="ticket-sum">${esc(t.summary)}</span>` : ''}`;
    const cls = `ticket ${t.placeholder ? 'placeholder' : ''}`;
    return t.url ? link(t.url, inner, { cls, title }) : `<span class="${cls}" title="${esc(title)}">${inner}</span>`;
  }

  const ticketChips = (tickets, max = 4) => {
    if (!tickets?.length) return '';
    return tickets.slice(0, max).map((t) => ticketChip(t)).join('')
      + (tickets.length > max ? `<span class="ref more" title="${esc(tickets.slice(max).map((t) => t.key).join(', '))}">+${tickets.length - max}</span>` : '');
  };

  // ---------- actions ----------
  const approve = (pr) => act(() => api(`/api/prs/${pr.number}/approve`, {}));
  const advance = (key, to) => act(() => api(`/api/jira/tickets/${encodeURIComponent(key)}/advance`, { to }));
  const openPr = (head, title) => act(() => api('/api/prs', { head, title }));
  const raiseTicket = (type, summary) => act(() => api('/api/jira/tickets', { type, summary }));

  const merge = async (pr) => {
    const answer = await confirmAction({
      title: `Merge #${pr.number} into ${pr.base}?`,
      body: `Merges "${pr.title}" into ${pr.base} using ${state.config.mergeMethod}.`,
      list: pr.ticket ? [ticketLine(pr.ticket)] : null,
      ok: `Merge into ${pr.base}`,
      typed: Boolean(envByBranch(pr.base)?.confirmMerge),
      word: pr.base,
    });
    if (answer) await act(() => api(`/api/prs/${pr.number}/merge`, answer));
  };

  const promote = async (from) => {
    const env = state.environments.find((e) => e.branch === from);
    const p = env.pendingPromotion;
    const ok = await dialog({
      title: `Promote ${from} → ${p.to}?`,
      body: `Opens a PR from ${from} into ${p.to}: ${plural(p.changes, 'change')} (${plural(p.count, 'commit')} including merges). `
        + `It still needs approval before it can merge.${p.tickets.length ? ' Tickets going:' : ''}`,
      list: p.tickets.map(ticketLine),
      ok: 'Open promotion PR',
    });
    if (!ok) return;
    await act(() => api('/api/promote', { from, to: p.to }));
  };

  // ---------- hero ----------
  function renderStats() {
    const c = state.counts;
    const last = state.lastEnv.branch;
    const tiles = [
      [c.ticketsInFlight, 'Tickets in flight', false],
      [c.openPrs, 'Open PRs', false],
      [c.mergeable, 'Ready to merge', c.mergeable > 0],
      [c.waitingForLast, `Waiting for ${last}`, c.waitingForLast > 0],
    ];
    $('#stats').innerHTML = tiles.map(([v, k, hot]) => `<div class="stat-tile ${hot ? 'hot' : ''}"><div class="v">${v}</div><div class="k">${esc(k)}</div></div>`).join('');
  }

  // ---------- deploys ----------
  const deploy = async (envId) => {
    const env = state.environments.find((e) => e.id === envId);
    const answer = await confirmAction({
      title: `Deploy ${env.branch} to ${env.name}?`,
      body: `Runs the ${env.deploy.workflow} workflow on ${env.branch} (${env.head?.sha || 'no commit'}).`,
      ok: `Deploy to ${env.name}`,
      typed: Boolean(envById(envId).confirmDeploy),
      word: env.branch,
    });
    if (answer) await act(() => api(`/api/envs/${envId}/deploy`, answer));
  };

  function runChip(last) {
    if (!last) return `<span class="chip none">No runs yet</span>`;
    if (last.conclusion === 'success') return `<span class="chip ok">Last run passed</span>`;
    if (last.conclusion === 'failure') return `<span class="chip bad">Last run failed</span>`;
    return `<span class="chip warn">Last run ${esc(last.conclusion || last.status)}</span>`;
  }

  function deployBlock(env) {
    const d = env.deploy;
    if (!d) return '';
    const status = d.active
      ? `<span class="chip warn">${d.active.status === 'queued' ? 'Queued' : 'Deploying'}…</span>`
      : runChip(d.last);
    const last = d.last
      ? link(d.last.url, `#${d.last.id} · ${ago(d.last.createdAt)}`, { cls: 'small muted clip', title: d.last.title })
      : `<span class="small muted">Never deployed</span>`;
    const disabled = !env.exists || d.active || d.error ? 'disabled' : '';
    const error = d.error ? `<div class="small bad-text" title="${esc(d.error)}">Workflow unavailable: ${esc(d.error.split('\n')[0])}</div>` : '';
    return `<div class="deploy">
        <div class="deploy-top"><span class="label muted">Deploy</span>${status}</div>
        <div class="deploy-row">${last}
          <button class="btn sm ${envById(env.id).confirmDeploy ? 'danger' : 'primary'}" data-deploy="${esc(env.id)}" ${disabled}>Deploy</button>
        </div>
        ${error}
      </div>`;
  }

  // ---------- pipeline ----------
  function renderPipeline() {
    const envs = state.environments;
    $('#pipeline-sub').textContent = `${state.counts.jiraInFlight} in flight · ${lanesUp()} lanes`;
    const parts = [jiraCard(), flowArrow(state.jiraBox.count)];
    envs.forEach((env, i) => {
      parts.push(envCard(env));
      if (i < envs.length - 1) parts.push(flowArrow(env.pendingPromotion?.changes || 0));
    });
    $('#pipeline').innerHTML = parts.join('');
  }

  function envCard(env) {
    const p = env.pendingPromotion;
    const head = env.exists && env.head
      ? `<div class="env-head">
           <div class="subject" title="${esc(env.head.subject)}">${esc(env.head.subject)}</div>
           <div class="small muted"><span class="mono">${esc(env.head.sha)}</span> · ${esc(env.head.author)} · ${ago(env.head.date)}</div>
           <div class="small muted mono">+${env.aheadOfMain} vs ${esc(state.config.mainBranch)}</div>
         </div>`
      : `<div class="muted">Branch <span class="mono">${esc(env.branch)}</span> does not exist on origin yet.</div>`;

    const last = env.lastChange
      ? `<div class="value small">${ago(env.lastChange.date)}</div><div class="small muted clip" title="${esc(env.lastChange.subject)}">${esc(capitalize(env.lastChange.kind))}</div>`
      : `<div class="value small muted">None yet</div>`;

    const visible = shownTickets(env);
    const tickets = visible.length ? `<div class="refs">${ticketChips(visible, 5)}</div>` : '';

    return `
      <article class="env" ${envStyle(env.id)}>
        <div class="env-top">
          <div class="env-name"><strong>${esc(env.name)}</strong></div>
          <span class="env-tag">${esc(env.branch)}</span>
        </div>
        ${head}
        <div class="env-stats">
          <div class="stat"><div class="label">Last change</div>${last}</div>
          ${statBox('Tickets here', visible.length,
            `${plural(env.branchesHere, 'branch', 'branches')}${env.partialHere ? ` · ${env.partialHere} partly` : ''}`
            + hiddenNote(env.ticketsHere.length - visible.length))}
        </div>
        ${tickets}
        ${deployBlock(env)}
        <div class="env-foot">${promoBlock(env, p)}</div>
      </article>`;
  }

  // ---------- JIRA box: tickets in flight, before the first lane ----------
  function jiraCard() {
    const box = state.jiraBox;
    const body = box.mode === 'workflow' ? jiraWorkflow(box) : jiraFromBranches(box);
    return `<article class="env jira-card" ${envStyle('muted')} aria-label="JIRA tickets before ${esc(box.lane.branch)}">
        <div class="env-top">
          <div class="env-name"><strong>JIRA</strong></div>
          <span class="env-tag">Before ${esc(box.lane.branch)}</span>
        </div>
        ${body}
      </article>`;
  }

  // Simulation: the full JIRA workflow, one next-step button per ticket
  function jiraWorkflow(box) {
    const strip = box.statuses.map((st) => `<div class="jira-count ${box.byStatus[st.id] ? 'has' : ''}" title="${esc(st.label)}">
        <b>${box.byStatus[st.id]}</b><span>${esc(st.short)}</span></div>`).join('');
    const raise = `<form class="jira-raise" autocomplete="off">
        <select name="type" aria-label="Ticket type">${box.types.map((t) => `<option value="${esc(t)}">${esc(capitalize(t))}</option>`).join('')}</select>
        <input name="summary" placeholder="Raise a ticket: summary" maxlength="120" aria-label="Ticket summary" required>
        <button class="btn primary sm" type="submit">Raise</button>
      </form>`;
    const rows = box.tickets.map((t) => {
      const step = t.next
        ? `<button class="btn sm ${t.next.to === 'pr_open' ? 'primary' : 'ghost'}" data-advance="${esc(t.key)}" data-to="${esc(t.next.to)}"
             ${t.next.blockers.length ? `disabled title="${esc(t.next.blockers[0])}"` : ''}>${esc(t.next.action)}</button>`
        : t.pr
          ? link(t.pr.url, `PR #${t.pr.number} → ${esc(box.lane.branch)}`, { cls: 'chip ok' })
          : '';
      const detail = [
        t.branch ? `<span class="ref" title="${esc(t.branch)}">${esc(t.branch)}</span>` : '',
        t.ahead !== null && t.ahead !== undefined ? `<span class="small muted">+${plural(t.ahead, 'commit')}</span>` : '',
      ].join('');
      return `<li class="jira-row status-${esc(t.status)}">
          <div class="jira-main">
            <span class="type-tag ${esc(t.type)}">${esc(t.type)}</span>
            ${ticketChip(t.ticket || { key: t.key, summary: t.summary, source: 'text' }, { summary: true })}
          </div>
          <div class="jira-sub">
            <span class="status-tag">${esc(t.statusLabel)}</span>
            ${step}
          </div>
          ${detail ? `<div class="jira-sub">${detail}</div>` : ''}
        </li>`;
    }).join('');
    return `<div class="jira-strip">${strip}</div>
      ${raise}
      ${box.count
        ? `<ul class="jira-list">${rows}</ul>`
        : `<div class="empty small">No tickets in flight. Raise one above.</div>`}`;
  }

  // Real GitHub: tickets read from branch names, with a button to open the PR into the first lane
  function jiraFromBranches(box) {
    const rows = box.tickets.map((t) => {
      const title = t.ticket ? `${t.ticket.key}: ${t.ticket.summary || t.branch}` : t.branch;
      const stage = t.stage === 'pr'
        ? link(t.pr.url, `PR #${t.pr.number} open`, { cls: 'chip ok' })
        : `<button class="btn primary sm" data-open-pr="${esc(t.branch)}" data-title="${esc(title)}">Open PR</button>`;
      const progress = t.partial ? `${t.missing} of ${t.ahead} not on ${esc(box.lane.branch)}` : `+${plural(t.ahead, 'commit')}`;
      return `<li class="jira-row">
          <div class="jira-main">
            ${t.ticket ? ticketChip(t.ticket, { summary: true }) : '<span class="muted small">No ticket key</span>'}
            ${stage}
          </div>
          <div class="jira-sub">
            <span class="ref" title="${esc(t.branch)}">${esc(t.branch)}</span>
            <span class="small muted">${progress}</span>
          </div>
        </li>`;
    }).join('');
    const prs = box.withPr;
    return `<div class="env-stats">
          ${statBox('In flight', box.count, `not on ${esc(box.lane.branch)}`)}
          ${statBox('With a PR', prs, `${box.count - prs} without`)}
        </div>
        ${box.count
          ? `<ul class="jira-list">${rows}</ul>`
          : `<div class="empty small">Nothing in flight. A ticket appears here once its branch exists.</div>`}`;
  }

  function promoBlock(env, p) {
    if (!p) return `<div class="promo"><span class="label muted final-stage">Final stage</span></div>`;
    const commitList = p.commits.length
      ? `<details class="promo-commits"><summary>Show ${plural(p.shown, 'change')}${p.changes > p.shown ? ` of ${p.changes}` : ''}</summary>
           <ul>${p.commits.map((c) => `<li><span class="mono">${esc(c.short)}</span> ${esc(c.subject)}</li>`).join('')}</ul>
         </details>`
      : '';
    const tickets = p.tickets.length ? `<div class="refs">${ticketChips(p.tickets)}</div>` : '';
    if (p.pr) {
      return `<div class="promo ready">
        <div class="promo-row">
          <div><div class="small"><b>Promotion PR #${p.pr.number}</b> → ${esc(p.to)}</div>
          <div class="small muted">${plural(p.tickets.length, 'ticket')} · ${approvalChip(p.pr)}</div></div>
          ${link(p.pr.url, 'View PR', { cls: 'btn ghost sm' })}
        </div>
        ${tickets}${commitList}
      </div>`;
    }
    if (!p.count) {
      return `<div class="promo idle"><div class="promo-row">
          <span class="small muted">Nothing to promote to ${esc(p.toName)}</span>
          <button class="btn primary sm" disabled>Promote</button>
        </div></div>`;
    }
    return `<div class="promo ${p.changes ? 'ready' : ''}">
      <div class="promo-row">
        <div><div class="small"><b>${plural(p.tickets.length, 'ticket')}</b> waiting for ${esc(p.toName)}</div>
        <div class="small muted">${plural(p.changes, 'change')} · ${plural(p.count, 'commit')} incl. merges</div></div>
        <button class="btn primary sm" data-promote="${esc(env.branch)}">Promote</button>
      </div>
      ${tickets}${commitList}
    </div>`;
  }

  // ---------- pull requests ----------
  function approvalChip(pr) {
    const n = pr.approvals.approvers.length;
    const need = state.config.requiredApprovals;
    if (pr.approvals.changesRequested.length) return `<span class="chip bad">Changes requested</span>`;
    return n >= need
      ? `<span class="chip ok" title="${esc(pr.approvals.approvers.join(', '))}">${plural(n, 'approval')}</span>`
      : `<span class="chip warn">${n}/${need} approvals</span>`;
  }

  function checksChip(c) {
    if (c.state === 'none') return `<span class="chip none">No checks</span>`;
    if (c.state === 'failing') return `<span class="chip bad">${c.failing} failing</span>`;
    if (c.state === 'pending') return `<span class="chip warn">${c.pending} running</span>`;
    return `<span class="chip ok">${c.passing} passing</span>`;
  }

  // A promotion PR carries what its source lane has and its target lacks
  function promotionTickets(pr) {
    const env = state.environments.find((e) => e.branch === pr.head);
    return env?.pendingPromotion?.to === pr.base ? env.pendingPromotion.tickets : [];
  }

  function renderPRs() {
    const prs = state.pullRequests;
    $('#prs-count').textContent = `${state.counts.openPrs} open · ${state.counts.mergeable} ready to merge`;
    if (!prs.length) {
      $('#prs').innerHTML = `<div class="empty">No open pull requests.</div>`;
      return;
    }
    const sorted = [...prs].sort((a, b) => (b.canMerge - a.canMerge) || (b.kind === 'promotion') - (a.kind === 'promotion'));
    $('#prs').innerHTML = sorted.map((pr) => {
      const blockers = pr.blockers.length
        ? `<div class="blockers">${pr.blockers.map((b) => `<span class="chip warn">${esc(b)}</span>`).join('')}</div>`
        : '';
      return `
        <article class="pr ${pr.canMerge ? 'ready' : 'blocked'} ${pr.kind}" id="pr-${pr.number}">
          <div class="grow">
            <div class="pr-top">${pr.ticket ? ticketChip(pr.ticket, { summary: true }) : ''}${pr.kind === 'promotion' ? `<span class="chip info">Promotion</span>${ticketChips(promotionTickets(pr), 6)}` : ''}</div>
            <div class="pr-title">${link(pr.url, `#${pr.number} ${esc(pr.title)}`)}</div>
            <div class="pr-meta">
              <span class="route"><b>${esc(pr.head)}</b> → ${esc(pr.base)}</span>
              <span class="small muted">${esc(pr.author)} · ${ago(pr.updatedAt)}</span>
              ${pr.isDraft ? '<span class="chip">Draft</span>' : ''}
              ${approvalChip(pr)} ${checksChip(pr.checks)}
            </div>
            ${blockers}
          </div>
          <div class="pr-actions">
            <button class="btn ghost sm" data-approve="${pr.number}" ${pr.isDraft ? 'disabled' : ''}>Approve</button>
            <button class="btn good sm" data-merge="${pr.number}" ${pr.canMerge ? '' : 'disabled'}>Merge</button>
          </div>
        </article>`;
    }).join('');
  }

  // ---------- tree ----------
  function renderLegend() {
    const envs = state.config.environments.slice().reverse();
    const items = [
      ...envs.map((e) => [`tone-${e.id}`, `On ${e.branch}`, `background: var(--${e.id})`]),
      ['tone-main', `Only on ${state.config.mainBranch}`, ''],
      ['tone-none', 'Not deployed', ''],
    ];
    $('#tree-legend').innerHTML = items.map(([cls, label, style]) => `<span><i class="${cls}" style="${style}"></i>${esc(label)}</span>`).join('');
  }

  function renderTree() {
    renderLegend();
    const all = state.graph.commits;
    if (!all.length) {
      $('#tree').innerHTML = `<div class="empty">No commits.</div>`;
      return;
    }
    const rows = treeExpanded ? all : all.slice(0, TREE_ROWS);
    const ROW = 26;
    const LANE = 16;
    const PAD = 16;
    const lanesUsed = Math.max(1, ...rows.map((c) => c.lane + 1), ...rows.flatMap((c) => c.edges.map((e) => e.via + 1)));
    const width = PAD * 2 + (lanesUsed - 1) * LANE;
    const height = rows.length * ROW;
    const x = (lane) => PAD + lane * LANE;
    const y = (row) => ROW / 2 + row * ROW;
    const byRow = new Map(all.map((c) => [c.row, c]));
    const half = ROW / 2;
    const toneVar = (tone) => (tone === 'main' || tone === 'none' ? `var(--tone-${tone})` : `var(--${tone})`);

    const curve = (x1, y1, x2, y2) => `C ${x1} ${(y1 + y2) / 2}, ${x2} ${(y1 + y2) / 2}, ${x2} ${y2}`;
    const paths = [];
    for (const c of rows) {
      for (const e of c.edges) {
        const x1 = x(c.lane);
        const y1 = y(c.row);
        const xv = x(e.via);
        const visible = e.parentRow !== null && e.parentRow < rows.length;
        const parent = visible ? byRow.get(e.parentRow) : null;
        let d = `M ${x1} ${y1} `;
        if (!visible) {
          // Parent is further down or outside the window: leave the bottom in the travel lane
          d += xv === x1 ? `L ${xv} ${height}` : `${curve(x1, y1, xv, y1 + half)} L ${xv} ${height}`;
        } else {
          const x2 = x(parent.lane);
          const y2 = y(parent.row);
          if (e.parentRow - c.row <= 1) d += curve(x1, y1, x2, y2);
          else {
            d += xv === x1 ? `L ${xv} ${y2 - half} ` : `${curve(x1, y1, xv, y1 + half)} L ${xv} ${y2 - half} `;
            d += xv === x2 ? `L ${x2} ${y2}` : curve(xv, y2 - half, x2, y2);
          }
        }
        paths.push(`<path class="edge tone-${c.tone}" d="${d}" stroke="${toneVar(c.tone)}" />`);
      }
    }
    const nodes = rows.map((c) => {
      const plain = c.tone === 'main' || c.tone === 'none';
      if (c.merge) return `<circle class="node merge tone-${c.tone}" cx="${x(c.lane)}" cy="${y(c.row)}" r="4.5" stroke="${toneVar(c.tone)}" />`;
      return plain
        ? `<circle class="node tone-${c.tone}" cx="${x(c.lane)}" cy="${y(c.row)}" r="4.5" />`
        : `<circle class="node tone-${c.tone}" cx="${x(c.lane)}" cy="${y(c.row)}" r="5" fill="${toneVar(c.tone)}" stroke="none" />`;
    }).join('');

    const envs = state.config.environments;
    const list = rows.map((c) => {
      const refs = c.refs.map((r) => {
        const env = envs.find((e) => e.branch === r);
        if (env) return `<span class="ref env" ${envStyle(env.id)}>${esc(r)}</span>`;
        return `<span class="ref ${r === state.config.mainBranch ? 'main' : ''}">${esc(r)}</span>`;
      }).join('');
      const ticket = c.ticket && c.refs.length ? ticketChip(c.ticket) : '';
      const pips = envs.map((e) => `<i class="pip ${c.inEnvs.includes(e.id) ? `on ${e.id}` : ''}" title="${c.inEnvs.includes(e.id) ? 'On' : 'Not on'} ${esc(e.branch)}"></i>`).join('');
      return `<div class="tree-row ${c.merge ? 'is-merge' : ''}" data-refs="${esc(c.refs.join(' '))}" style="height:${ROW}px">
        <div class="tree-msg">${ticket}${refs}<span class="tree-subject" title="${esc(c.subject)}">${esc(c.subject)}</span></div>
        <div class="pips" aria-label="Environments">${pips}</div>
        <span class="muted tree-sha">${esc(c.short)}</span>
        <span class="muted tree-when">${ago(c.date)}</span>
      </div>`;
    }).join('');

    const more = all.length > TREE_ROWS
      ? `<button class="btn ghost sm" data-tree-toggle>${treeExpanded ? 'Show fewer' : `Show all ${all.length}`}</button>`
      : '';

    $('#tree').innerHTML = `
      <div class="tree-head" style="padding-left:${width + 12}px">
        <span>Commit</span>
        <span class="pips head">${envs.map((e) => `<b>${esc(e.branch)}</b>`).join('')}</span>
        <span class="tree-sha">SHA</span><span class="tree-when">When</span>
      </div>
      <div class="tree-body">
        <svg class="tree-svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" aria-hidden="true">
          <g>${paths.join('')}</g>
          <g>${nodes}</g>
        </svg>
        <div class="tree-rows" style="margin-left:${width + 12}px">${list}</div>
      </div>
      <div class="tree-foot">
        <span>${rows.length} of ${all.length} commits${all.length >= state.graph.limit ? ` (newest ${state.graph.limit})` : ''} · ${plural(lanesUsed, 'lane')}</span>
        ${more}
      </div>`;
  }

  function focusBranchInTree(name) {
    const row = [...document.querySelectorAll('.tree-row')].find((r) => r.dataset.refs.split(' ').includes(name));
    if (!row) {
      if (!treeExpanded && state.graph.commits.some((c) => c.refs.includes(name))) {
        treeExpanded = true;
        renderTree();
        return focusBranchInTree(name);
      }
      toast(`${name} is not in the newest ${state.graph.limit} commits`);
      return;
    }
    row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    row.classList.remove('flash');
    void row.offsetWidth; // restart the animation
    row.classList.add('flash');
  }

  // ---------- branches ----------
  function placementCell(b, env) {
    const p = b.placement[env.id];
    if (p.state === 'on') return `<span class="dot on ${env.id}" title="All of ${esc(b.name)} is on ${esc(env.branch)}">✓</span>`;
    if (p.state === 'partial') {
      return `<span class="dot partial" ${envStyle(env.id)} title="${plural(p.missing, 'commit')} not on ${esc(env.branch)} yet">${p.missing}</span>`;
    }
    return `<span class="dot" title="Not on ${esc(env.branch)}"></span>`;
  }

  function stageChip(b) {
    if (b.stage === 'unmerged') return `<span class="chip warn">Not in any env</span>`;
    if (b.stage === 'partial') return `<span class="chip warn">Partly deployed</span>`;
    const env = envById(b.stage);
    return `<span class="chip stage" ${envStyle(env.id)}>Furthest: ${esc(env.branch)}</span>`;
  }

  function renderBranches() {
    const envs = state.config.environments;
    const filter = branchFilter.trim().toLowerCase();
    const matches = (b) => !filter || [b.name, b.ticket?.key, b.ticket?.summary].some((v) => v && v.toLowerCase().includes(filter));
    const shown = state.branches.filter((b) => matches(b) && !(hideLive && live.branches.has(b.name)));
    const liveHidden = hideLive ? state.branches.filter((b) => matches(b) && live.branches.has(b.name)).length : 0;
    $('#branches-count').textContent = (filter
      ? `${shown.length} of ${state.counts.branches}`
      : `${shown.length} branches · ${state.counts.unmerged} not in any env`) + hiddenNote(liveHidden);
    document.querySelector('#branches thead tr').innerHTML = `<th>Ticket</th><th>Branch</th><th>vs ${esc(state.config.mainBranch)}</th>`
      + envs.map((e) => `<th class="center">${esc(e.branch)}</th>`).join('')
      + '<th>Status</th><th>Open PR</th><th>Last commit</th>';
    const rows = shown.map((b) => `<tr>
        <td class="ticket-cell">${b.ticket ? ticketChip(b.ticket, { summary: true }) : '<span class="muted small">No ticket</span>'}</td>
        <td><button class="branch-name linkish" data-focus="${esc(b.name)}" title="Show ${esc(b.name)} in the tree">${esc(b.name)}</button></td>
        <td><span class="ahead">+${b.ahead}</span> <span class="behind">−${b.behind}</span></td>
        ${envs.map((e) => `<td class="center">${placementCell(b, e)}</td>`).join('')}
        <td>${stageChip(b)}</td>
        <td class="small">${b.pr ? link(b.pr.url, `#${b.pr.number} → ${esc(b.pr.base)}`) : '<span class="muted">—</span>'}</td>
        <td class="small muted" title="${esc(b.subject)}">${esc(b.author)} · ${ago(b.date)}</td>
      </tr>`).join('');
    $('#branches tbody').innerHTML = rows
      || `<tr><td colspan="${7 + envs.length}"><div class="empty">${filter ? 'Nothing matches.' : liveHidden ? 'Everything here is live. Turn off Hide live to see it.' : 'No feature branches.'}</div></td></tr>`;
  }

  // ---------- history ----------
  // The same commit can head several lanes' logs (the shared first commit, a fast-forward):
  // show it once, tagged with every lane it landed on
  function groupHistory(entries) {
    const bySha = new Map();
    for (const e of entries) {
      const g = bySha.get(e.sha);
      if (g) g.lanes.push({ env: e.env, branch: e.branch });
      else bySha.set(e.sha, { ...e, lanes: [{ env: e.env, branch: e.branch }] });
    }
    return [...bySha.values()];
  }

  function renderHistory() {
    // An entry is live when every ticket it brought is live; the last lane's own log stays
    const lastId = state.lastEnv.id;
    const isLiveEntry = (g) => !g.lanes.some((l) => l.env === lastId) && g.tickets.length > 0 && g.tickets.every(isLiveTicket);
    const all = groupHistory(state.history);
    const h = hideLive ? all.filter((g) => !isLiveEntry(g)) : all;
    $('#history-count').textContent = `${h.length} most recent · ${lanesUp()} environments${hiddenNote(all.length - h.length)}`;
    if (!h.length) {
      $('#history').innerHTML = `<li><span></span><span class="muted">${all.length ? 'Everything here is live. Turn off Hide live to see it.' : 'Nothing has landed yet.'}</span><span></span></li>`;
      return;
    }
    $('#history').innerHTML = h.map((e) => `<li>
        <span class="node ${esc(e.lanes[e.lanes.length - 1].env)} ${e.kind === 'promotion' ? 'is-promo' : ''}"></span>
        <div class="grow">
          <div class="log-line">${e.lanes.map((l) => `<span class="env-tag inline" ${envStyle(l.env)}>${esc(l.branch)}</span>`).join('')}
            <span class="kind">${esc(e.kind)}</span>${ticketChips(e.tickets)}<span class="log-subject">${esc(e.subject)}</span></div>
          <div class="small muted"><span class="mono">${esc(e.short)}</span> · ${esc(e.author)}${e.mergedBranch ? ` · from ${esc(e.mergedBranch)}` : ''}${e.pr ? ` · PR #${e.pr}` : ''}</div>
        </div>
        <span class="time" title="${esc(e.date)}">${ago(e.date)}</span>
      </li>`).join('');
  }

  function render() {
    const chain = ['JIRA', ...state.config.environments.map((e) => e.branch)].join(' → ');
    $('#chain').textContent = chain;
    const placeholder = state.counts.placeholderTickets
      ? `<span class="sep">·</span><span title="Ticket keys come from config.jira.branchTickets">${state.counts.placeholderTickets} placeholder tickets</span>`
      : '';
    $('#repo').innerHTML = (state.mode === 'sim' ? '<span class="sim-badge" title="Local simulation: PRs, reviews, CI and deploys are simulated; git is real">Simulation</span>' : '')
      + link(state.repoUrl, esc(state.repo))
      + `<span class="sep">·</span>${esc(state.config.requiredApprovals)} approval per gate`
      + placeholder;
    $('#updated').textContent = `Updated ${new Date(state.generatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })} · ${state.durationMs} ms`;
    live = computeLive();
    renderHideLive();
    renderStats();
    renderPipeline();
    renderPRs();
    renderTree();
    renderBranches();
    renderHistory();
  }

  function renderHideLive() {
    const btn = $('#hide-live');
    btn.setAttribute('aria-pressed', String(hideLive));
    btn.textContent = hideLive ? `Hiding live${live.branches.size ? ` · ${live.branches.size}` : ''}` : 'Hide live';
    btn.title = hideLive
      ? `${plural(live.branches.size, 'branch', 'branches')} already on ${state.lastEnv.branch} are hidden. Click to show them.`
      : `Hide branches and tickets already on ${state.lastEnv.branch}`;
  }

  function toggleHideLive() {
    hideLive = !hideLive;
    try { localStorage.setItem(HIDE_LIVE_KEY, hideLive ? '1' : '0'); } catch { /* storage unavailable */ }
    if (state) render();
  }

  // ---------- events ----------
  document.addEventListener('click', (e) => {
    const t = e.target.closest('button');
    if (!t || t.disabled) return;
    if (t.dataset.approve) return approve(state.pullRequests.find((p) => p.number === Number(t.dataset.approve)));
    if (t.dataset.merge) return merge(state.pullRequests.find((p) => p.number === Number(t.dataset.merge)));
    if (t.dataset.promote) return promote(t.dataset.promote);
    if (t.dataset.deploy) return deploy(t.dataset.deploy);
    if (t.dataset.advance) return advance(t.dataset.advance, t.dataset.to);
    if (t.dataset.openPr) return openPr(t.dataset.openPr, t.dataset.title);
    if (t.dataset.focus) return focusBranchInTree(t.dataset.focus);
    if ('treeToggle' in t.dataset) { treeExpanded = !treeExpanded; renderTree(); }
  });
  // ---------- collapsible sections (remembered per browser, best effort) ----------
  const COLLAPSED_KEY = 'deploy-board-collapsed';
  const readCollapsed = () => {
    try { return new Set(JSON.parse(localStorage.getItem(COLLAPSED_KEY) || '[]')); } catch { return new Set(); }
  };
  const writeCollapsed = (set) => {
    try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...set])); } catch { /* storage unavailable */ }
  };
  function applyCollapsed(name, collapsed) {
    const section = document.querySelector(`[data-section="${name}"]`);
    if (!section) return;
    section.querySelector('.section-body').hidden = collapsed;
    section.querySelector('.section-toggle').setAttribute('aria-expanded', String(!collapsed));
    section.classList.toggle('collapsed', collapsed);
  }
  const saved = readCollapsed();
  document.querySelectorAll('[data-section]').forEach((s) => applyCollapsed(s.dataset.section, saved.has(s.dataset.section)));
  document.querySelectorAll('.section-toggle').forEach((btn) => btn.addEventListener('click', () => {
    const name = btn.closest('[data-section]').dataset.section;
    const set = readCollapsed();
    const collapse = !set.has(name);
    if (collapse) set.add(name); else set.delete(name);
    writeCollapsed(set);
    applyCollapsed(name, collapse);
  }));

  $('#refresh').addEventListener('click', () => load({ fresh: true }));
  $('#hide-live').addEventListener('click', toggleHideLive);
  document.addEventListener('submit', (e) => {
    const form = e.target.closest('.jira-raise');
    if (!form) return;
    e.preventDefault();
    const summary = form.summary.value.trim();
    if (!summary) { form.summary.focus(); return; }
    raiseTicket(form.type.value, summary);
  });

  // Keyboard: R refreshes, L toggles Hide live, / jumps to the branch filter, Esc leaves it
  document.addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey || !$('#dialog').hidden || document.body.classList.contains('touring')) return;
    const typing = e.target.closest?.('input, textarea, select, [contenteditable="true"]');
    if (typing) {
      if (e.key === 'Escape' && e.target.id === 'branch-filter') e.target.blur();
      return;
    }
    if (e.key === 'r' || e.key === 'R') { e.preventDefault(); load({ fresh: true }); }
    if (e.key === '/') { e.preventDefault(); $('#branch-filter').focus(); }
    if (e.key === 'l' || e.key === 'L') { e.preventDefault(); toggleHideLive(); }
  });
  $('#branch-filter').addEventListener('input', (e) => { branchFilter = e.target.value; if (state) renderBranches(); });

  let lastLoad = 0;
  async function load({ fresh = false } = {}) {
    lastLoad = Date.now();
    document.body.classList.add('refreshing');
    try {
      state = await api(`/api/state${fresh ? '?fresh=1' : ''}`);
      render();
    } catch (err) {
      toast(`Could not load state: ${err.message}`, 'error');
    } finally {
      if (!busy) document.body.classList.remove('refreshing');
    }
  }

  // What the onboarding tour (public/tour.js) can use: read state, call the API,
  // refresh, and open a collapsed section so its spotlight target is visible
  window.deployBoard = {
    state: () => state,
    api,
    esc,
    refresh: () => load({ fresh: true }),
    expand: (name) => applyCollapsed(name, false),
  };

  load();
  // Poll faster in simulation, where CI and deploys finish in seconds. Never redraw
  // while someone is typing a ticket in the raise form.
  const SIM_REFRESH_MS = 4000;
  setInterval(() => {
    if (busy || !$('#dialog').hidden) return;
    const form = document.querySelector('.jira-raise');
    if (form && (form.contains(document.activeElement) || form.summary.value)) return;
    const every = state?.mode === 'sim' ? SIM_REFRESH_MS : REFRESH_MS;
    if (Date.now() - lastLoad >= every) load();
  }, 1000);
})();
