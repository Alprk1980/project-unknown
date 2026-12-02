const test = require('node:test');
const assert = require('node:assert/strict');
const { layoutGraph, placementState } = require('../lib/topology');

const c = (sha, ...parents) => ({ sha, parents });

test('graph: a straight line stays in lane 0', () => {
  const { commits, width } = layoutGraph([c('c', 'b'), c('b', 'a'), c('a')]);
  assert.deepEqual(commits.map((x) => x.lane), [0, 0, 0]);
  assert.equal(width, 1);
  assert.deepEqual(commits[0].edges, [{ parent: 'b', via: 0, parentRow: 1 }]);
});

test('graph: a merge opens a second lane that closes at the fork point', () => {
  // m merges f into b; f and b both come from a
  const { commits, width } = layoutGraph([c('m', 'b', 'f'), c('f', 'a'), c('b', 'a'), c('a')]);
  const byId = Object.fromEntries(commits.map((x) => [x.sha, x]));
  assert.equal(byId.m.lane, 0);
  assert.equal(byId.m.edges[1].via, 1); // second parent travels in a new lane
  assert.equal(byId.f.lane, 1);
  assert.equal(byId.b.lane, 0);
  assert.equal(byId.a.lane, 0); // both lanes converge back into lane 0
  assert.equal(width, 2);
});

test('graph: two branch tips get separate lanes', () => {
  const { commits } = layoutGraph([c('x', 'a'), c('y', 'a'), c('a')]);
  assert.equal(commits[0].lane, 0);
  assert.equal(commits[1].lane, 1);
  assert.equal(commits[2].lane, 0);
});

test('graph: parents outside the window have no row', () => {
  const { commits } = layoutGraph([c('b', 'a')]);
  assert.equal(commits[0].edges[0].parentRow, null);
});

test('graph: a freed lane is reused', () => {
  // x and y fork from a; after y is placed and its lane closes, z can reuse it
  const { commits } = layoutGraph([c('x', 'a'), c('y', 'a'), c('a'), c('z')]);
  assert.equal(commits[3].lane, 0);
});

test('placement: on, partial and off', () => {
  assert.equal(placementState(0, 3), 'on');
  assert.equal(placementState(1, 3), 'partial');
  assert.equal(placementState(3, 3), 'off');
  assert.equal(placementState(0, 0), 'on');
});
