#!/usr/bin/env node
// Syntax-checks every .js file in the board (skipping the simulation and dependencies),
// so new files are covered without editing a list. Exits non-zero on the first failure.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const SKIP = new Set(['node_modules', '.sim', '.git']);

function jsFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (SKIP.has(e.name)) return [];
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return jsFiles(full);
    return e.name.endsWith('.js') ? [full] : [];
  });
}

const files = jsFiles(ROOT);
for (const file of files) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (err) {
    process.stderr.write(err.stderr.toString());
    process.exit(1);
  }
}
console.log(`Syntax OK: ${files.length} files`);
