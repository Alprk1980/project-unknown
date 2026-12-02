const http = require('http');
const fs = require('fs');
const path = require('path');
const { getState } = require('./lib/state');
const { approve, merge, promote, deploy, openPr, jiraRaise, jiraAdvance, ActionError } = require('./lib/actions');
const config = require('./config.json');

const crypto = require('crypto');

const PUBLIC = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml' };
const HOST = '127.0.0.1'; // actions write to GitHub as the signed-in user; reach it via tailscale serve
const TOKEN_FILE = path.join(__dirname, '.token');
const COOKIE = 'db_token';

// Shared secret. Read from DEPLOY_BOARD_TOKEN, else from .token (created on first run, mode 0600).
function loadToken() {
  if (process.env.DEPLOY_BOARD_TOKEN) return process.env.DEPLOY_BOARD_TOKEN.trim();
  try {
    return fs.readFileSync(TOKEN_FILE, 'utf8').trim();
  } catch {
    const token = crypto.randomBytes(24).toString('hex');
    fs.writeFileSync(TOKEN_FILE, `${token}\n`, { mode: 0o600 });
    return token;
  }
}
const TOKEN = loadToken();

function tokenMatches(given) {
  if (typeof given !== 'string' || given.length !== TOKEN.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(TOKEN));
}

function cookieValue(req, name) {
  const match = (req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return match ? decodeURIComponent(match[1]) : null;
}

function send(res, status, body, type = 'application/json', extraHeaders = {}) {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store', ...extraHeaders });
  res.end(type === 'application/json' ? JSON.stringify(body) : body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new ActionError(400, 'Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

async function handleApi(req, res, url) {
  if (req.method === 'GET' && url.pathname === '/api/state') {
    return send(res, 200, await getState({ fresh: url.searchParams.get('fresh') === '1' }));
  }
  if (req.method === 'POST') {
    const body = await readBody(req);
    const approveMatch = url.pathname.match(/^\/api\/prs\/(\d+)\/approve$/);
    if (approveMatch) return send(res, 200, await approve(approveMatch[1]));
    const mergeMatch = url.pathname.match(/^\/api\/prs\/(\d+)\/merge$/);
    if (mergeMatch) return send(res, 200, await merge(mergeMatch[1], body));
    if (url.pathname === '/api/promote') return send(res, 200, await promote(body));
    const deployMatch = url.pathname.match(/^\/api\/envs\/([a-z0-9-]+)\/deploy$/);
    if (deployMatch) return send(res, 200, await deploy(deployMatch[1], body));
    if (url.pathname === '/api/prs') return send(res, 200, await openPr(body));
    if (url.pathname === '/api/jira/tickets') return send(res, 200, await jiraRaise(body));
    const advanceMatch = url.pathname.match(/^\/api\/jira\/tickets\/([A-Z][A-Z0-9]+-\d+)\/advance$/);
    if (advanceMatch) return send(res, 200, await jiraAdvance(advanceMatch[1], body));
  }
  return send(res, 404, { error: 'Not found' });
}

function serveStatic(res, url) {
  const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep)) return send(res, 403, { error: 'Forbidden' });
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, { error: 'Not found' });
    send(res, 200, data, TYPES[path.extname(file)] || 'application/octet-stream');
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${HOST}`);
  try {
    // Opening /?token=... sets an HttpOnly cookie and strips the token from the address bar
    const queryToken = url.searchParams.get('token');
    if (queryToken !== null) {
      if (!tokenMatches(queryToken)) return send(res, 401, { error: 'Invalid token' });
      url.searchParams.delete('token');
      const location = url.pathname + (url.search ? url.search : '');
      return send(res, 302, '', 'text/plain', {
        Location: location || '/',
        'Set-Cookie': `${COOKIE}=${encodeURIComponent(TOKEN)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`,
      });
    }

    if (!tokenMatches(cookieValue(req, COOKIE)) && !tokenMatches(req.headers['x-deploy-token'])) {
      const msg = 'Unauthorized. Open the board with ?token=<your token> (see deploy-board/.token).';
      return url.pathname.startsWith('/api/') ? send(res, 401, { error: msg }) : send(res, 401, msg, 'text/plain');
    }

    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' });
    return serveStatic(res, url);
  } catch (err) {
    const status = err instanceof ActionError ? err.status : 500;
    if (status === 500) console.error(err);
    return send(res, status, { error: err.message, details: err.details || null });
  }
});

const port = Number(process.env.PORT) || config.port;
server.listen(port, HOST, () => {
  console.log(`Deploy board: http://${HOST}:${port}`);
});
