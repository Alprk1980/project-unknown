const test = require('node:test');
const assert = require('node:assert/strict');
const { createTicketResolver, uniqueTickets } = require('../lib/jira');

const resolve = createTicketResolver({
  baseUrl: 'https://jira.example.test/browse',
  tickets: { 'DEP-1': 'First ticket' },
  branchTickets: { 'demo/a': 'DEP-9' },
});

test('jira: key in the branch name wins', () => {
  const t = resolve({ branch: 'feature/DEP-1-login', texts: ['OPS-4 something'] });
  assert.equal(t.key, 'DEP-1');
  assert.equal(t.source, 'branch');
  assert.equal(t.summary, 'First ticket');
  assert.equal(t.url, 'https://jira.example.test/browse/DEP-1');
});

test('jira: falls back to PR title or commit text', () => {
  const t = resolve({ branch: 'fix-thing', texts: [null, 'OPS-42: fix the thing'] });
  assert.equal(t.key, 'OPS-42');
  assert.equal(t.source, 'text');
  assert.equal(t.summary, null);
});

test('jira: placeholder mapping is used last and flagged', () => {
  const t = resolve({ branch: 'demo/a', texts: ['no key here'] });
  assert.equal(t.key, 'DEP-9');
  assert.equal(t.placeholder, true);
});

test('jira: nothing found gives null, and no url without a base', () => {
  assert.equal(resolve({ branch: 'misc', texts: ['nothing'] }), null);
  const bare = createTicketResolver({})({ branch: 'x/ABC-7' });
  assert.equal(bare.url, null);
});

test('jira: lowercase and mid-word matches are ignored', () => {
  assert.equal(resolve({ branch: 'dep-1-lower' }), null);
  assert.equal(resolve({ texts: ['XDEP-1Y'] }), null);
});

test('jira: unique tickets keep first-seen order', () => {
  const a = { key: 'A-1' };
  const b = { key: 'B-2' };
  assert.deepEqual(uniqueTickets([a, null, b, { key: 'A-1' }]).map((t) => t.key), ['A-1', 'B-2']);
});
