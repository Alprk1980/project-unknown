const http = require('http');
const fs = require('fs');
const path = require('path');
const { getState } = require('./lib/state');
const { approve, merge, promote, ActionError } = require('./lib/actions');
const config = require('./config.json');

const PUBLIC = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml' };
const HOST = '127.0.0.1'; // local only: actions write to GitHub as the signed-in user

function send(res, status, body, type = 'application/json') {
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store' });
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
