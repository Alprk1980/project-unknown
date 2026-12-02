(() => {
  const $ = (sel) => document.querySelector(sel);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const REFRESH_MS = 30_000;
  let state = null;
  let busy = false;

  // ---------- helpers ----------
  function ago(iso) {
    if (!iso) return '—';
    const s = Math.round((Date.now() - new Date(iso)) / 1000);
    if (s < 60) return 'just now';
    const units = [['d', 86400], ['h', 3600], ['m', 60]];
    for (const [u, n] of units) if (s >= n) return `${Math.floor(s / n)}${u} ago`;
    return 'just now';
  }

  function toast(msg, kind = 'info', href) {
    const el = document.createElement('div');
    el.className = `toast ${kind === 'error' ? 'err' : kind === 'ok' ? 'ok' : ''}`;
    el.innerHTML = esc(msg) + (href ? ` · <a href="${esc(href)}" target="_blank" rel="noopener">Open</a>` : '');
    $('#toasts').appendChild(el);
    setTimeout(() => el.remove(), kind === 'error' ? 7000 : 4500);
  }

  function dialog({ title, body, ok = 'Confirm', danger = false, inputLabel = null, expected = null }) {
    return new Promise((resolve) => {
      const d = $('#dialog');
      const form = $('#dialog-form');
      const input = $('#dialog-input');
      $('#dialog-title').textContent = title;
      $('#dialog-body').textContent = body;
      $('#dialog-ok').textContent = ok;
      $('#dialog-ok').className = `btn ${danger ? 'danger' : ''}`;
      $('#dialog-input-wrap').hidden = !inputLabel;
      if (inputLabel) {
        $('#dialog-input-label').textContent = inputLabel;
        input.value = '';
        input.placeholder = expected || '';
      }
      d.hidden = false;
      setTimeout(() => (inputLabel ? input : $('#dialog-ok')).focus(), 20);

      const close = (result) => {
        d.hidden = true;
        form.removeEventListener('submit', onSubmit);
        $('#dialog-cancel').removeEventListener('click', onCancel);
        d.removeEventListener('click', onBackdrop);
        document.removeEventListener('keydown', onKey);
        resolve(result);
      };
      const onSubmit = (e) => {
        e.preventDefault();
        if (expected && input.value.trim() !== expected) { input.focus(); return; }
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

  // ---------- actions ----------
  const approve = (pr) => act(() => api(`/api/prs/${pr.number}/approve`, {}));

  const merge = async (pr) => {
    const target = state.config.environments.find((e) => e.branch === pr.base);
    const needsTyping = Boolean(target?.confirmMerge);
    const ok = await dialog({
      title: `Merge #${pr.number} into ${pr.base}?`,
      body: needsTyping
        ? `${pr.base} is the production lane. Type "${pr.base}" to confirm.`
        : `Merges "${pr.title}" into ${pr.base} using ${state.config.mergeMethod}.`,
      ok: `Merge into ${pr.base}`,
      danger: needsTyping,
      inputLabel: needsTyping ? `Type "${pr.base}" to confirm` : null,
      expected: needsTyping ? pr.base : null,
    });
    if (!ok) return;
    const confirm = typeof ok === 'string' ? ok : undefined;
    await act(() => api(`/api/prs/${pr.number}/merge`, { confirm }));
  };

  const promote = async (from, to, count) => {
    const ok = await dialog({
      title: `Promote ${from} → ${to}?`,
      body: `Opens a PR from ${from} into ${to} with ${count} commit${count === 1 ? '' : 's'}. It still needs approval before it can merge.`,
      ok: 'Open promotion PR',
    });
    if (!ok) return;
    await act(() => api('/api/promote', { from, to }));
  };

  // ---------- render ----------
  function renderPipeline() {
    const envs = state.environments;
    const parts = [];
    envs.forEach((env, i) => {
      const p = env.pendingPromotion;
      const nextName = p?.toName;
      const pr = p?.pr;
      const promoBlock = !p
        ? `<div class="promo"><span class="muted small">Final stage</span></div>`
        : pr
          ? `<div class="promo ready">
               <div><div class="small"><b>Promotion PR #${pr.number}</b> → ${esc(p.to)}</div>
               <div class="small muted">${p.count} commit${p.count === 1 ? '' : 's'} · ${approvalChip(pr)}</div></div>
               <a class="btn ghost sm" href="${esc(pr.url)}" target="_blank" rel="noopener">View PR</a>
             </div>`
          : `<div class="promo ${p.count ? 'ready' : ''}">
               <div><div class="small"><b>${p.count}</b> commit${p.count === 1 ? '' : 's'} waiting for ${esc(nextName)}</div>
               <div class="small muted">${p.count ? 'Ready to promote' : 'Nothing to promote'}</div></div>
               <button class="btn sm" data-promote="${esc(env.branch)}|${esc(p.to)}|${p.count}" ${p.count ? '' : 'disabled'}>Promote</button>
             </div>`;

      const lastMerge = env.lastMerge
        ? `<div class="value small">#${env.lastMerge.number}</div><div class="small muted">${ago(env.lastMerge.mergedAt)}</div>`
        : `<div class="value small muted">None yet</div>`;

      parts.push(`
        <article class="env" style="--env-color: var(--${env.id})">
          <div class="env-top">
            <div class="env-name"><strong>${esc(env.name)}</strong></div>
            <span class="env-tag">${esc(env.branch)}</span>
          </div>
          ${env.exists && env.head ? `
            <div class="env-head">
              <div class="subject" title="${esc(env.head.subject)}">${esc(env.head.subject)}</div>
              <div class="small muted"><span class="mono">${esc(env.head.sha)}</span> · ${esc(env.head.author)} · ${ago(env.head.date)}</div>
            </div>` : `<div class="muted">Branch <span class="mono">${esc(env.branch)}</span> does not exist on origin yet.</div>`}
          <div class="env-stats">
            <div class="stat"><div class="label">Last merge</div>${lastMerge}</div>
            <div class="stat"><div class="label">Branches here</div>
              <div class="value">${state.branches.filter((b) => b.envs.includes(env.id)).length}</div>
              <div class="small muted">of ${state.branches.length} tracked</div></div>
          </div>
          <div class="env-foot">${promoBlock}</div>
        </article>`);
      if (i < envs.length - 1) {
        parts.push(`<div class="flow" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14M13 6l6 6-6 6"/></svg></div>`);
      }
    });
    $('#pipeline').innerHTML = parts.join('');
  }

  function approvalChip(pr) {
    const n = pr.approvals.approvers.length;
    const need = state.config.requiredApprovals;
    if (pr.approvals.changesRequested.length) return `<span class="chip bad">Changes requested</span>`;
    return n >= need
      ? `<span class="chip ok">${n} approval${n === 1 ? '' : 's'}</span>`
      : `<span class="chip warn">${n}/${need} approvals</span>`;
  }

  function checksChip(c) {
    if (c.state === 'none') return `<span class="chip none">No checks</span>`;
    if (c.state === 'failing') return `<span class="chip bad">${c.failing} failing</span>`;
    if (c.state === 'pending') return `<span class="chip warn">${c.pending} running</span>`;
    return `<span class="chip ok">${c.passing} passing</span>`;
  }

  function renderPRs() {
    const prs = state.pullRequests;
    $('#prs-count').textContent = `${state.counts.openPrs} open · ${state.counts.mergeable} ready to merge`;
    if (!prs.length) {
      $('#prs').innerHTML = `<div class="empty">No open pull requests.</div>`;
      return;
    }
    // ready first, then blocked, promotions float up within each group
    const sorted = [...prs].sort((a, b) => (b.canMerge - a.canMerge) || (b.kind === 'promotion') - (a.kind === 'promotion'));
    $('#prs').innerHTML = sorted.map((pr) => {
      const blockers = pr.blockers.length
        ? `<div class="blockers">${pr.blockers.map((b) => `<span class="chip warn plain">${esc(b)}</span>`).join('')}</div>`
        : '';
      const kindChip = pr.kind === 'promotion' ? `<span class="chip info">Promotion</span>` : '';
      const mergeBtn = `<button class="btn good sm" data-merge="${pr.number}" ${pr.canMerge ? '' : 'disabled'}>Merge</button>`;
      const approveBtn = `<button class="btn ghost sm" data-approve="${pr.number}" ${pr.isDraft ? 'disabled' : ''}>Approve</button>`;
      return `
        <article class="pr ${pr.canMerge ? 'ready' : 'blocked'} ${pr.kind}">
          <div class="pr-body" style="min-width:0">
            <div class="pr-title"><a href="${esc(pr.url)}" target="_blank" rel="noopener">#${pr.number} ${esc(pr.title)}</a></div>
            <div class="pr-meta">
              ${kindChip}
              <span class="route"><b>${esc(pr.head)}</b> → ${esc(pr.base)}</span>
              <span class="small muted">${esc(pr.author)} · ${ago(pr.updatedAt)}</span>
              ${pr.isDraft ? '<span class="chip plain">Draft</span>' : ''}
              ${approvalChip(pr)} ${checksChip(pr.checks)}
            </div>
            ${blockers}
          </div>
          <div class="pr-actions">${approveBtn}${mergeBtn}</div>
        </article>`;
    }).join('');
  }

  function renderBranches() {
    const envs = state.config.environments;
    $('#branches-count').textContent = `${state.counts.branches} feature branch${state.counts.branches === 1 ? '' : 'es'}`;
    const rows = state.branches.map((b) => {
      const dots = envs.map((e) => `<td class="center"><span class="dot ${b.envs.includes(e.id) ? `on ${e.id}` : ''}" title="${b.envs.includes(e.id) ? `On ${e.branch}` : `Not on ${e.branch}`}">✓</span></td>`).join('');
      const pr = b.pr ? `<a href="${esc(b.pr.url)}" target="_blank" rel="noopener">#${b.pr.number} → ${esc(b.pr.base)}</a>` : '<span class="muted">—</span>';
      const stageChip = b.stage === 'unmerged'
        ? `<span class="chip warn plain" style="margin-left:8px">not in any env</span>` : '';
      return `<tr>
        <td><div class="branch-name" title="${esc(b.name)}">${esc(b.name)}</div></td>
        <td class="small"><span class="ahead">+${b.ahead}</span> <span class="behind">−${b.behind}</span></td>
        ${dots}
        <td class="small">${pr}${stageChip}</td>
        <td class="small muted" title="${esc(b.subject)}">${esc(b.author)} · ${ago(b.date)}</td>
      </tr>`;
    }).join('');
    const headers = envs.map((e) => `<th class="center">${esc(e.branch)}</th>`).join('');
    document.querySelector('#branches thead tr').innerHTML = `<th>Branch</th><th>vs ${esc(state.config.mainBranch)}</th>${headers}<th>Open PR</th><th>Last commit</th>`;
    $('#branches tbody').innerHTML = rows || `<tr><td colspan="${5 + envs.length}"><div class="empty">No feature branches.</div></td></tr>`;
  }

  function renderActivity() {
    $('#activity-count').textContent = `${state.activity.length} most recent`;
    if (!state.activity.length) {
      $('#activity').innerHTML = `<li><span></span><span class="muted">No merges yet.</span><span></span></li>`;
      return;
    }
    $('#activity').innerHTML = state.activity.map((a) => {
      const node = a.kind === 'promotion' ? `promo ${a.base}` : a.base;
      return `<li>
        <span class="node ${esc(node)}"></span>
        <div style="min-width:0">
          <a href="${esc(a.url)}" target="_blank" rel="noopener" style="color:inherit;text-decoration:none;font-weight:550">#${a.number} ${esc(a.title)}</a>
          <div class="small muted"><span class="route">${esc(a.head)} → <b>${esc(a.base)}</b></span> · ${esc(a.author)}</div>
        </div>
        <span class="time" title="${esc(a.mergedAt)}">${ago(a.mergedAt)}</span>
      </li>`;
    }).join('');
  }

  function render() {
    $('#repo').innerHTML = `<a href="${esc(state.repoUrl)}" target="_blank" rel="noopener" style="color:inherit">${esc(state.repo)}</a> · main ${esc(state.config.mainBranch)} · ${state.config.environments.map((e) => e.branch).join(' → ')}`;
    $('#updated').textContent = `Updated ${new Date(state.generatedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })} · ${state.durationMs} ms`;
    renderPipeline();
    renderPRs();
    renderBranches();
    renderActivity();
  }

  // ---------- events ----------
  document.addEventListener('click', (e) => {
    const t = e.target.closest('button');
    if (!t || t.disabled) return;
    if (t.dataset.approve) return approve(state.pullRequests.find((p) => p.number === Number(t.dataset.approve)));
    if (t.dataset.merge) return merge(state.pullRequests.find((p) => p.number === Number(t.dataset.merge)));
    if (t.dataset.promote) {
      const [from, to, count] = t.dataset.promote.split('|');
      return promote(from, to, Number(count));
    }
  });
  $('#refresh').addEventListener('click', () => load({ fresh: true }));

  async function load({ fresh = false } = {}) {
    try {
      state = await api(`/api/state${fresh ? '?fresh=1' : ''}`);
      render();
    } catch (err) {
      toast(`Could not load state: ${err.message}`, 'error');
    }
  }

  load();
  setInterval(() => { if (!busy && $('#dialog').hidden) load(); }, REFRESH_MS);
})();
