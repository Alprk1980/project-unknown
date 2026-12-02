// Pure topology helpers. No I/O so they can be unit tested.

// Lays out a commit DAG into lanes, like `git log --graph`.
// `commits` must be in topo order (children before parents), each { sha, parents: [sha] }.
// Each output commit gets `lane` and `edges: [{ parent, via, parentRow }]`, where `via` is the
// lane the edge travels down and `parentRow` is null when the parent is outside the window.
function layoutGraph(commits) {
  const lanes = []; // slot -> sha that lane is waiting for, or null
  const rowOf = new Map(commits.map((c, i) => [c.sha, i]));
  let width = 0;

  const freeSlot = () => {
    const i = lanes.indexOf(null);
    return i < 0 ? lanes.push(null) - 1 : i;
  };

  const out = commits.map((c, row) => {
    let lane = lanes.indexOf(c.sha);
    if (lane < 0) lane = freeSlot();
    // Any other lane waiting for this commit converges into it here
    for (let j = 0; j < lanes.length; j++) if (j !== lane && lanes[j] === c.sha) lanes[j] = null;

    const edges = [];
    if (!c.parents.length) lanes[lane] = null;
    c.parents.forEach((parent, k) => {
      let via;
      if (k === 0) {
        via = lane;
      } else {
        const existing = lanes.indexOf(parent);
        via = existing >= 0 ? existing : freeSlot();
      }
      lanes[via] = parent;
      edges.push({ parent, via, parentRow: rowOf.has(parent) ? rowOf.get(parent) : null });
    });

    width = Math.max(width, lanes.length);
    while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
    return { ...c, row, lane, edges };
  });

  return { commits: out, width };
}

// How much of a branch's own work (commits ahead of main) an environment already has.
//   missing: commits on the branch that the environment lacks
//   ahead:   commits on the branch that main lacks
function placementState(missing, ahead) {
  if (missing === 0) return 'on';
  if (missing < ahead) return 'partial';
  return 'off';
}

module.exports = { layoutGraph, placementState };
