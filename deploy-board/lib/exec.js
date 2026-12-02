const { execFile } = require('child_process');
const path = require('path');

// deploy-board/lib -> repo root
const REPO_ROOT = path.resolve(__dirname, '..', '..');

function exec(cmd, args, { cwd = REPO_ROOT } = {}) {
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

module.exports = { exec, execJson, REPO_ROOT };
