const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

// The repo the board manages. DEPLOY_BOARD_REPO points it elsewhere (a sandbox or the
// simulation); otherwise it's the repo this board lives in (deploy-board/lib -> repo root).
// Resolved on use, not at load, so the order modules are required in can't pin it.
const DEFAULT_ROOT = path.resolve(__dirname, '..', '..');
let resolved = { key: null, root: null };

function repoRoot() {
  const key = process.env.DEPLOY_BOARD_REPO || '';
  if (resolved.key !== key) resolved = { key, root: resolveRepo(key) };
  return resolved.root;
}

function resolveRepo(target) {
  if (!target) return DEFAULT_ROOT;
  const abs = path.resolve(target);
  if (!fs.existsSync(path.join(abs, '.git'))) {
    throw new Error(`DEPLOY_BOARD_REPO is not a git checkout: ${abs}`);
  }
  return abs;
}

function exec(cmd, args, { cwd = repoRoot() } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, maxBuffer: 50 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const e = new Error((stderr || err.message).trim());
        e.code = err.code;
        return reject(e);
      }
      resolve(stdout);
    });
  });
}

async function execJson(cmd, args, opts) {
  return JSON.parse(await exec(cmd, args, opts));
}

module.exports = { exec, execJson, repoRoot };
