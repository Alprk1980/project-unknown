// Works out which JIRA ticket a branch, PR or commit belongs to. Pure: no I/O.
//
// Order of preference:
//   1. a key in the branch name   (feature/DEP-123-login)
//   2. a key in any given text    (PR title, commit subject)
//   3. a placeholder mapping in config.jira.branchTickets (made-up keys for demos)

function createTicketResolver(jira = {}) {
  const pattern = new RegExp(`\\b(${jira.keyPattern || '[A-Z][A-Z0-9]+-\\d+'})\\b`);
  const summaries = jira.tickets || {};
  const branchTickets = jira.branchTickets || {};
  const baseUrl = jira.baseUrl || null;

  const make = (key, source) => ({
    key,
    summary: summaries[key] || null,
    url: baseUrl ? `${baseUrl.replace(/\/?$/, '/')}${key}` : null,
    source, // where the key came from, shown in tooltips
    placeholder: source === 'placeholder',
  });

  return function resolve({ branch = null, texts = [] } = {}) {
    const fromBranch = branch && branch.match(pattern);
    if (fromBranch) return make(fromBranch[1], 'branch');
    for (const text of texts) {
      const m = text && text.match(pattern);
      if (m) return make(m[1], 'text');
    }
    if (branch && branchTickets[branch]) return make(branchTickets[branch], 'placeholder');
    return null;
  };
}

// Unique tickets in first-seen order
function uniqueTickets(tickets) {
  const seen = new Map();
  for (const t of tickets) if (t && !seen.has(t.key)) seen.set(t.key, t);
  return [...seen.values()];
}

module.exports = { createTicketResolver, uniqueTickets };
