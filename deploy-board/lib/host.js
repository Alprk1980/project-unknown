// Where pull requests, reviews and deploy runs live.
// DEPLOY_BOARD_MODE=sim swaps real GitHub for a local simulation (see lib/hosts/sim.js).
module.exports = process.env.DEPLOY_BOARD_MODE === 'sim'
  ? require('./hosts/sim')
  : require('./hosts/github');
