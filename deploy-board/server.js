const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { getState } = require('./lib/state');
const actions = require('./lib/actions');
const config = require('./config.json');

const { ActionError } = actions;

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

const MAX_BODY = 1e6;
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    const onData = (c) => {
      data += c;
      if (data.length > MAX_BODY) {
        // Stop collecting, drain the rest so the 413 reply can still be sent
        req.off('data', onData);
        req.resume();
        reject(new ActionError(413, 'Request body too large'));
      }
    };
    req.on('data', onData);
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new ActionError(400, 'Invalid JSON')); }
    });
    req.on('error', reject);
  });
}

// Every API route: method, path pattern, and handler(captured params, body, url)
const ROUTES = [
  ['GET', /^\/api\/state$/, (_, __, url) => getState({ fresh: url.searchParams.get('fresh') === '1' })],
  ['POST', /^\/api\/prs$/, (_, body) => actions.openPr(body)],
  ['POST', /^\/api\/prs\/(\d+)\/approve$/, ([n]) => actions.approve(n)],
  ['POST', /^\/api\/prs\/(\d+)\/merge$/, ([n], body) => actions.merge(n, body)],
  ['POST', /^\/api\/promote$/, (_, body) => actions.promote(body)],
  ['POST', /^\/api\/envs\/([a-z0-9-]+)\/deploy$/, ([id], body) => actions.deploy(id, body)],
  ['POST', /^\/api\/jira\/tickets$/, (_, body) => actions.jiraRaise(body)],
  ['POST', /^\/api\/jira\/tickets\/([A-Z][A-Z0-9]+-\d+)\/advance$/, ([key], body) => actions.jiraAdvance(key, body)],
];

async function handleApi(req, res, url) {
  for (const [method, pattern, handler] of ROUTES) {
    const match = url.pathname.match(pattern);
    if (!match || req.method !== method) continue;
    const body = method === 'POST' ? await readBody(req) : null;
    return send(res, 200, await handler(match.slice(1), body, url));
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
