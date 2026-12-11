'use strict';

// Tests run real git through gitwarden. A local server stands in for GitHub:
// it checks the token that gitwarden adds, answers the default-branch API
// call, and runs `git http-backend` for the git requests. The upstreamMode
// object changes how the fake answers. A beforeEach hook resets it.

const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { after, before, beforeEach, describe, test } = require('node:test');
const zlib = require('node:zlib');

const gw = require('../gitwarden');

const GITWARDEN = path.join(__dirname, '..', 'gitwarden');
const TOKENS = { alpha: 'token-alpha-111', beta: 'token-beta-222' };
const ZERO = '0'.repeat(40);
const ONE = '1'.repeat(40);

let tmp;
let root;
let upstream;
let proxy;
let proxyUrl;

// State that beforeEach resets.
let upstreamSeen = [];
let upstreamMode = {};
let logs = [];

// Every log line of the whole file. Nothing resets it.
const allLogs = [];
const logEvents = new EventEmitter();

function resetUpstreamMode() {
  const mode = {
    // Default branch per "owner/repo" (lower case). The default is main.
    defaultBranches: {},
    // Answer to GET /repos/<owner>/<repo>. A null lookupBody means the
    // normal JSON answer.
    lookupStatus: 200,
    lookupBody: null,
    // Send the headers and a part of the body, then close the socket.
    lookupDrop: false,
    // Answer 401 on every git path.
    git401: false,
    // Send the headers and a part of the body on git paths, then wait.
    hang: false,
  };
  mode.hangClosed = new Promise((resolve) => { mode.closeHang = resolve; });
  return mode;
}

beforeEach(() => {
  upstreamSeen = [];
  upstreamMode = resetUpstreamMode();
  logs = [];
});

function git(args, opts = {}) {
  return new Promise((resolve) => {
    execFile('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'init.defaultBranch=main', ...args], {
      cwd: opts.cwd || tmp,
      env: {
        PATH: process.env.PATH,
        HOME: tmp,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_TERMINAL_PROMPT: '0',
        ...(opts.env || {}),
      },
    }, (err, stdout, stderr) => resolve({ code: err ? err.code || 1 : 0, stdout, stderr }));
  });
}

async function makeBareRepo(owner, name, extraBranches = []) {
  const dir = path.join(root, owner, `${name}.git`);
  fs.mkdirSync(dir, { recursive: true });
  await git(['init', '--bare', '-q', dir]);
  await git(['config', 'http.receivepack', 'true'], { cwd: dir });
  const work = fs.mkdtempSync(path.join(tmp, 'seed-'));
  await git(['init', '-q', work]);
  fs.writeFileSync(path.join(work, 'README.md'), `# ${name}\n`);
  await git(['add', '.'], { cwd: work });
  await git(['commit', '-q', '-m', 'first'], { cwd: work });
  await git(['push', '-q', dir, 'main'], { cwd: work });
  for (const branch of extraBranches) await git(['push', '-q', dir, `main:${branch}`], { cwd: work });
  return dir;
}

function basic(token) {
  return `Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`;
}

function pktLine(text) {
  const body = Buffer.from(text, 'utf8');
  return Buffer.concat([Buffer.from((body.length + 4).toString(16).padStart(4, '0')), body]);
}

// A receive-pack request body: one command, a flush-pkt and a fake pack.
function pushBody(oldOid, newOid, ref, caps) {
  return Buffer.concat([pktLine(`${oldOid} ${newOid} ${ref}\0${caps}\n`), Buffer.from('0000PACK')]);
}

function startUpstream() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const seen = { method: req.method, url: req.url, headers: req.headers };
      upstreamSeen.push(seen);
      const mode = upstreamMode;

      const api = /^\/repos\/([^/]+)\/([^/?]+)(.*)$/.exec(req.url);
      if (api) {
        // GitHub ignores the case of owner names.
        const key = api[1].toLowerCase();
        const want = TOKENS[key] ? `Bearer ${TOKENS[key]}` : undefined;
        if (want && req.headers.authorization !== want) {
          res.writeHead(401);
          res.end();
          return;
        }
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          seen.body = Buffer.concat(chunks).toString('utf8');
          const isLookup = req.method === 'GET' && api[3] === '';
          if (isLookup && mode.lookupDrop) {
            res.writeHead(200, { 'content-type': 'application/json', 'content-length': 100 });
            res.write('{"default_branch":', () => res.socket.destroy());
            return;
          }
          const normal = JSON.stringify({
            default_branch: mode.defaultBranches[`${key}/${api[2]}`] || 'main',
            method: req.method,
            path: req.url,
          });
          res.writeHead(isLookup ? mode.lookupStatus : 200, { 'content-type': 'application/json', 'set-cookie': 'a=b' });
          res.end(isLookup && mode.lookupBody !== null ? mode.lookupBody : normal);
        });
        return;
      }

      const m = /^\/([^/]+)\/([^/]+\.git)(\/[^?]*)(?:\?(.*))?$/.exec(req.url);
      if (!m) {
        res.writeHead(404);
        res.end();
        return;
      }
      const owner = m[1].toLowerCase();
      if (mode.git401) {
        res.writeHead(401, { 'www-authenticate': 'Basic realm="GitHub"' });
        res.end();
        return;
      }
      if (TOKENS[owner] && req.headers.authorization !== basic(TOKENS[owner])) {
        res.writeHead(401, { 'www-authenticate': 'Basic realm="GitHub"' });
        res.end();
        return;
      }
      if (!TOKENS[owner] && req.headers.authorization) {
        res.writeHead(400);
        res.end('unexpected credentials');
        return;
      }
      if (mode.hang) {
        res.writeHead(200, { 'content-type': 'application/x-git-upload-pack-advertisement' });
        res.write('001e# service=git-upload-pack\n');
        res.on('close', mode.closeHang);
        return;
      }

      // Pass the request body through as the client sent it; git
      // http-backend handles gzip itself.
      const child = spawn('git', ['http-backend'], {
        env: {
          PATH: process.env.PATH,
          GIT_PROJECT_ROOT: root,
          GIT_HTTP_EXPORT_ALL: '1',
          REMOTE_USER: 'tester',
          REMOTE_ADDR: '127.0.0.1',
          REQUEST_METHOD: req.method,
          PATH_INFO: `/${owner}/${m[2]}${m[3]}`,
          QUERY_STRING: m[4] || '',
          CONTENT_TYPE: req.headers['content-type'] || '',
          ...(req.headers['content-encoding'] ? { HTTP_CONTENT_ENCODING: req.headers['content-encoding'] } : {}),
          ...(req.headers['git-protocol'] ? { GIT_PROTOCOL: req.headers['git-protocol'] } : {}),
        },
      });
      req.pipe(child.stdin);
      let buf = Buffer.alloc(0);
      let headersDone = false;
      child.stdout.on('data', (chunk) => {
        if (headersDone) {
          res.write(chunk);
          return;
        }
        buf = Buffer.concat([buf, chunk]);
        const end = buf.indexOf('\r\n\r\n');
        if (end === -1) return;
        headersDone = true;
        let status = 200;
        const headers = {};
        for (const line of buf.subarray(0, end).toString('latin1').split('\r\n')) {
          const i = line.indexOf(':');
          const k = line.slice(0, i).trim().toLowerCase();
          const v = line.slice(i + 1).trim();
          if (k === 'status') status = parseInt(v, 10);
          else headers[k] = v;
        }
        res.writeHead(status, headers);
        res.write(buf.subarray(end + 4));
      });
      child.stdout.on('end', () => res.end());
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function startProxy(extra = {}) {
  const config = gw.checkConfig({
    listen: { host: '127.0.0.1', port: 0 },
    owners: {
      alpha: { token: path.join(tmp, 'alpha.token') },
      beta: { token: path.join(tmp, 'beta.token'), repos: ['allowed'] },
    },
    gitUpstream: `http://127.0.0.1:${upstream.address().port}`,
    apiUpstream: `http://127.0.0.1:${upstream.address().port}`,
    ...extra,
  });
  const server = gw.createServer(config, {
    log: (entry) => {
      logs.push(entry);
      allLogs.push(entry);
      logEvents.emit('log', entry);
    },
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

// Runs fn with a temporary proxy and always closes it.
async function withProxy(extra, fn) {
  const server = await startProxy(extra);
  try {
    return await fn(server, `http://127.0.0.1:${server.address().port}`);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

function request(method, urlPath, { headers = {}, body, server = proxy } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: server.address().port, method, path: urlPath, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

// Resolves with the first log line that matches, now or later.
function waitForLog(pred) {
  const found = logs.find(pred);
  if (found) return Promise.resolve(found);
  return new Promise((resolve) => {
    const onLog = (entry) => {
      if (!pred(entry)) return;
      logEvents.off('log', onLog);
      resolve(entry);
    };
    logEvents.on('log', onLog);
  });
}

// Writes raw bytes to the proxy and resolves with everything it sends back
// when it closes the connection.
function rawExchange(server, chunks) {
  return new Promise((resolve) => {
    const received = [];
    const s = net.connect(server.address().port, '127.0.0.1', () => {
      for (const chunk of chunks) s.write(chunk);
    });
    s.on('data', (c) => received.push(c));
    s.on('error', () => {});
    s.on('close', () => resolve(Buffer.concat(received)));
  });
}

async function cloneAndCommit(owner, repo, file, url = proxyUrl) {
  const dir = fs.mkdtempSync(path.join(tmp, 'work-'));
  const r = await git(['clone', '-q', `${url}/${owner}/${repo}.git`, dir]);
  assert.equal(r.code, 0, r.stderr);
  fs.writeFileSync(path.join(dir, file), 'change\n');
  await git(['add', '.'], { cwd: dir });
  await git(['commit', '-q', '-m', `add ${file}`], { cwd: dir });
  return dir;
}

async function refOid(bare, ref) {
  const r = await git(['rev-parse', '--verify', '-q', ref], { cwd: bare });
  return r.code === 0 ? r.stdout.trim() : null;
}

function runCli(args, env = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, [GITWARDEN, ...args], {
      env: { PATH: process.env.PATH, ...env },
    }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, stdout, stderr }));
  });
}

// Returns a port that nothing listens on.
function closedPort() {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gitwarden-test-'));
  root = path.join(tmp, 'repos');
  fs.writeFileSync(path.join(tmp, 'alpha.token'), `${TOKENS.alpha}\n`);
  fs.writeFileSync(path.join(tmp, 'beta.token'), TOKENS.beta);
  await makeBareRepo('alpha', 'site');
  await makeBareRepo('alpha', 'trunkrepo', ['trunk']);
  await makeBareRepo('beta', 'allowed');
  await makeBareRepo('beta', 'other');
  await makeBareRepo('gamma', 'public');
  upstream = await startUpstream();
  proxy = await startProxy();
  proxyUrl = `http://127.0.0.1:${proxy.address().port}`;
});

after(() => {
  proxy.close();
  proxy.closeAllConnections();
  upstream.close();
  upstream.closeAllConnections();
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('git through the proxy', () => {
  test('clone uses the owner token', async () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'clone-'));
    const r = await git(['clone', '-q', `${proxyUrl}/alpha/site.git`, dir]);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(fs.existsSync(path.join(dir, 'README.md')));
    assert.ok(upstreamSeen.length > 0);
    for (const s of upstreamSeen) assert.equal(s.headers.authorization, basic(TOKENS.alpha));
  });

  test('clone works without the .git suffix', async () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'clone-'));
    const r = await git(['clone', '-q', `${proxyUrl}/alpha/site`, dir]);
    assert.equal(r.code, 0, r.stderr);
  });

  test('each owner gets its own token', async () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'clone-'));
    const r = await git(['clone', '-q', `${proxyUrl}/beta/allowed.git`, dir]);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(upstreamSeen.length > 0);
    for (const s of upstreamSeen) assert.equal(s.headers.authorization, basic(TOKENS.beta));
  });

  test('the owner name is not case sensitive', async () => {
    const r = await request('GET', '/ALPHA/site.git/info/refs?service=git-upload-pack');
    assert.equal(r.status, 200);
    assert.equal(upstreamSeen.length, 1);
    assert.equal(upstreamSeen[0].headers.authorization, basic(TOKENS.alpha));
    const api = await request('GET', '/api/repos/ALPHA/site');
    assert.equal(api.status, 200);
    assert.equal(upstreamSeen[1].headers.authorization, `Bearer ${TOKENS.alpha}`);
  });

  test('url.insteadOf sends github.com URLs to the proxy', async () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'clone-'));
    const r = await git(['-c', `url.${proxyUrl}/.insteadOf=https://github.com/`, 'clone', '-q', 'https://github.com/alpha/site.git', dir]);
    assert.equal(r.code, 0, r.stderr);
  });

  test('push to a feature branch goes through', async () => {
    const dir = await cloneAndCommit('alpha', 'site', 'feature.txt');
    const r = await git(['push', 'origin', 'HEAD:refs/heads/feature-1'], { cwd: dir });
    assert.equal(r.code, 0, r.stderr);
    const bare = path.join(root, 'alpha', 'site.git');
    assert.equal(await refOid(bare, 'refs/heads/feature-1'), (await git(['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim());
  });

  test('push to the default branch is refused with a reason', async () => {
    const bare = path.join(root, 'alpha', 'site.git');
    const before = await refOid(bare, 'refs/heads/main');
    const dir = await cloneAndCommit('alpha', 'site', 'main.txt');
    const r = await git(['push', 'origin', 'HEAD:main'], { cwd: dir });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /remote rejected/);
    assert.match(r.stderr, /default branch \(main\)/);
    assert.equal(await refOid(bare, 'refs/heads/main'), before);
    const entry = await waitForLog((l) => l.service === 'git-receive-pack' && l.decision === 'refused');
    assert.deepEqual(entry.refs, ['refs/heads/main']);
  });

  test('a push with a feature branch and main is refused as a whole', async () => {
    const bare = path.join(root, 'alpha', 'site.git');
    const dir = await cloneAndCommit('alpha', 'site', 'both.txt');
    const r = await git(['push', 'origin', 'HEAD:refs/heads/feature-2', 'HEAD:main'], { cwd: dir });
    assert.notEqual(r.code, 0);
    assert.equal(await refOid(bare, 'refs/heads/feature-2'), null);
  });

  test('a default branch other than main is the one that is refused', async () => {
    upstreamMode.defaultBranches['alpha/trunkrepo'] = 'trunk';
    const bare = path.join(root, 'alpha', 'trunkrepo.git');
    const trunkBefore = await refOid(bare, 'refs/heads/trunk');
    assert.ok(trunkBefore);
    const dir = await cloneAndCommit('alpha', 'trunkrepo', 'trunk.txt');
    const head = (await git(['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim();

    const refused = await git(['push', 'origin', 'HEAD:trunk'], { cwd: dir });
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, /remote rejected/);
    assert.match(refused.stderr, /default branch \(trunk\)/);
    assert.equal(await refOid(bare, 'refs/heads/trunk'), trunkBefore);

    const allowed = await git(['push', 'origin', 'HEAD:main'], { cwd: dir });
    assert.equal(allowed.code, 0, allowed.stderr);
    assert.equal(await refOid(bare, 'refs/heads/main'), head);
  });

  describe('default branch lookup failures refuse the push', () => {
    const cases = [
      ['the API answers 500', { lookupStatus: 500 }],
      ['the body is not JSON', { lookupBody: 'not json' }],
      ['the JSON has no default_branch', { lookupBody: JSON.stringify({ name: 'site' }) }],
      ['the API connection drops mid-answer', { lookupDrop: true }],
    ];
    for (const [name, mode] of cases) {
      test(name, async () => {
        Object.assign(upstreamMode, mode);
        const bare = path.join(root, 'alpha', 'site.git');
        const branch = `lookup-${name.replace(/\W+/g, '-')}`;
        const dir = await cloneAndCommit('alpha', 'site', 'lookup.txt');
        const r = await git(['push', 'origin', `HEAD:refs/heads/${branch}`], { cwd: dir });
        assert.notEqual(r.code, 0);
        assert.match(r.stderr, /remote rejected/);
        assert.match(r.stderr, /cannot read the default branch/);
        assert.equal(await refOid(bare, `refs/heads/${branch}`), null);
        const entry = await waitForLog((l) => l.service === 'git-receive-pack' && l.decision === 'refused');
        assert.match(entry.reason, /cannot read the default branch/);
        assert.ok(upstreamSeen.every((s) => !(s.method === 'POST' && s.url.endsWith('/git-receive-pack'))));
      });
    }
  });

  test('protected branches are refused', async () => {
    await withProxy({ protectedBranches: ['release'] }, async (server, url) => {
      const dir = await cloneAndCommit('alpha', 'site', 'protected.txt', url);
      const r = await git(['push', 'origin', 'HEAD:refs/heads/release'], { cwd: dir });
      assert.notEqual(r.code, 0);
      assert.match(r.stderr, /protected branch release/);
    });
  });

  test('tags are refused', async () => {
    const dir = await cloneAndCommit('alpha', 'site', 'tag.txt');
    await git(['tag', 'v1.0.0'], { cwd: dir });
    const r = await git(['push', 'origin', 'v1.0.0'], { cwd: dir });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /remote rejected/);
    assert.match(r.stderr, /pushing tags is not allowed \(refs\/tags\/v1\.0\.0\)/);
    assert.equal(await refOid(path.join(root, 'alpha', 'site.git'), 'refs/tags/v1.0.0'), null);
  });

  test('allowTags lets a tag push through', async () => {
    await withProxy({ allowTags: true }, async (server, url) => {
      const dir = await cloneAndCommit('alpha', 'site', 'tag-ok.txt', url);
      await git(['tag', 'v-allowed'], { cwd: dir });
      const r = await git(['push', 'origin', 'v-allowed'], { cwd: dir });
      assert.equal(r.code, 0, r.stderr);
      const head = (await git(['rev-parse', 'HEAD'], { cwd: dir })).stdout.trim();
      assert.equal(await refOid(path.join(root, 'alpha', 'site.git'), 'refs/tags/v-allowed^{commit}'), head);
    });
  });

  test('deleting a branch is refused', async () => {
    const bare = path.join(root, 'alpha', 'site.git');
    await git(['branch', 'del-refused', 'main'], { cwd: bare });
    const dir = fs.mkdtempSync(path.join(tmp, 'work-'));
    await git(['clone', '-q', `${proxyUrl}/alpha/site.git`, dir]);
    const r = await git(['push', 'origin', '--delete', 'del-refused'], { cwd: dir });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /deleting refs\/heads\/del-refused is not allowed/);
    assert.ok(await refOid(bare, 'refs/heads/del-refused'));
  });

  test('allowDeletes lets a branch delete through', async () => {
    const bare = path.join(root, 'alpha', 'site.git');
    await git(['branch', 'del-ok', 'main'], { cwd: bare });
    await withProxy({ allowDeletes: true }, async (server, url) => {
      const dir = fs.mkdtempSync(path.join(tmp, 'work-'));
      await git(['clone', '-q', `${url}/alpha/site.git`, dir]);
      const r = await git(['push', 'origin', '--delete', 'del-ok'], { cwd: dir });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(await refOid(bare, 'refs/heads/del-ok'), null);
    });
  });

  test('an owner that is not in the config is refused', async () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'clone-'));
    const r = await git(['clone', '-q', `${proxyUrl}/gamma/public.git`, dir]);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /403/);
  });

  test('a repository outside the owner repo list is refused', async () => {
    const dir = fs.mkdtempSync(path.join(tmp, 'clone-'));
    const r = await git(['clone', '-q', `${proxyUrl}/beta/other.git`, dir]);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /403/);
    const direct = await request('GET', '/beta/other.git/info/refs?service=git-upload-pack');
    assert.equal(direct.status, 403);
    assert.match(direct.body.toString(), /beta\/other is not in the allowed repositories/);
    assert.equal(upstreamSeen.length, 0);
  });

  test('publicRead clones other owners without a token, but never pushes', async () => {
    await withProxy({ publicRead: true }, async (server, url) => {
      const dir = fs.mkdtempSync(path.join(tmp, 'clone-'));
      const r = await git(['clone', '-q', `${url}/gamma/public.git`, dir]);
      assert.equal(r.code, 0, r.stderr);
      assert.ok(upstreamSeen.length > 0);
      for (const s of upstreamSeen) assert.equal(s.headers.authorization, undefined);

      fs.writeFileSync(path.join(dir, 'x.txt'), 'x\n');
      await git(['add', '.'], { cwd: dir });
      await git(['commit', '-q', '-m', 'x'], { cwd: dir });
      upstreamSeen = [];
      const p = await git(['push', 'origin', 'HEAD:refs/heads/x'], { cwd: dir });
      assert.notEqual(p.code, 0);
      assert.match(p.stderr, /403/);
      assert.equal(upstreamSeen.filter((s) => s.url.includes('git-receive-pack')).length, 0);
      assert.equal(await refOid(path.join(root, 'gamma', 'public.git'), 'refs/heads/x'), null);
    });
  });
});

describe('requests', () => {
  test('the client Authorization header is replaced', async () => {
    const r = await request('GET', '/alpha/site.git/info/refs?service=git-upload-pack', {
      headers: { authorization: basic('client-token'), cookie: 'x=y' },
    });
    assert.equal(r.status, 200);
    assert.equal(upstreamSeen[0].headers.authorization, basic(TOKENS.alpha));
    assert.equal(upstreamSeen[0].headers.cookie, undefined);
  });

  test('a 401 from GitHub reaches the client as 403 without www-authenticate', async () => {
    upstreamMode.git401 = true;
    const r = await request('GET', '/alpha/site.git/info/refs?service=git-upload-pack');
    assert.equal(r.status, 403);
    assert.equal(r.headers['www-authenticate'], undefined);
    assert.equal(upstreamSeen.length, 1);
  });

  test('dumb HTTP and other paths are refused', async () => {
    assert.equal((await request('GET', '/alpha/site.git/info/refs')).status, 403);
    assert.equal((await request('GET', '/alpha/site.git/HEAD')).status, 404);
    assert.equal((await request('GET', '/alpha/site.git/objects/info/packs')).status, 404);
    assert.equal((await request('GET', '/alpha/%2e%2e/info/refs?service=git-upload-pack')).status, 404);
    assert.equal((await request('GET', '/alpha/../info/refs?service=git-upload-pack')).status, 404);
    assert.equal((await request('GET', 'http://example.com/alpha/site.git/info/refs?service=git-upload-pack')).status, 400);
    assert.equal((await request('POST', '/alpha/site.git/info/refs?service=git-upload-pack')).status, 405);
  });

  test('a gzip push body is checked after it is unpacked', async () => {
    const body = pushBody(ZERO, ONE, 'refs/heads/main', 'report-status side-band-64k');
    const r = await request('POST', '/alpha/site.git/git-receive-pack', {
      headers: { 'content-type': 'application/x-git-receive-pack-request', 'content-encoding': 'gzip' },
      body: zlib.gzipSync(body),
    });
    assert.equal(r.status, 200);
    assert.match(r.body.toString('latin1'), /ng refs\/heads\/main pushing to the default branch/);
    assert.equal(upstreamSeen.filter((s) => s.method === 'POST').length, 0);
  });

  test('a broken gzip push body is refused and does not stop the proxy', async () => {
    const line = `${'1'.repeat(40)} ${'2'.repeat(40)} refs/heads/feature\0report-status\n`;
    const cmds = Buffer.concat([pktLine(line), Buffer.from('0000')]);
    const deflated = zlib.deflateRawSync(cmds, { finishFlush: zlib.constants.Z_SYNC_FLUSH });
    const gzipBody = Buffer.concat([Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3]), deflated, Buffer.from([0xff, 0xff, 0xff, 0xff])]);
    const head = 'POST /alpha/site.git/git-receive-pack HTTP/1.1\r\nHost: x\r\nContent-Encoding: gzip\r\n'
      + `Content-Length: ${gzipBody.length}\r\nConnection: close\r\n\r\n`;
    const answer = await rawExchange(proxy, [head, gzipBody]);
    assert.match(answer.toString('latin1'), /^HTTP\/1\.1 400 /);
    assert.equal(upstreamSeen.filter((s) => s.url.includes('git-receive-pack')).length, 0);
    const r = await request('GET', '/alpha/site.git/info/refs?service=git-upload-pack');
    assert.equal(r.status, 200);
  });

  test('gzip that breaks after the command list does not stop the proxy', async () => {
    // The bad bytes arrive after the command list, while the push is being
    // checked or already sent upstream. The process must stay up.
    const line = `${'1'.repeat(40)} ${'2'.repeat(40)} refs/heads/feature\0report-status\n`;
    const cmds = Buffer.concat([pktLine(line), Buffer.from('0000')]);
    const deflated = zlib.deflateRawSync(cmds, { finishFlush: zlib.constants.Z_SYNC_FLUSH });
    const part1 = Buffer.concat([Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 3]), deflated]);
    const part2 = Buffer.from([0xff, 0xff, 0xff, 0xff]);
    await new Promise((resolve) => {
      const s = net.connect(proxy.address().port, '127.0.0.1', () => {
        s.write('POST /alpha/site.git/git-receive-pack HTTP/1.1\r\nHost: x\r\nContent-Encoding: gzip\r\nTransfer-Encoding: chunked\r\n\r\n');
        s.write(`${part1.length.toString(16)}\r\n`);
        s.write(part1);
        s.write('\r\n');
        setTimeout(() => {
          s.write(`${part2.length.toString(16)}\r\n`);
          s.write(part2);
          s.write('\r\n');
        }, 100);
      });
      s.on('error', () => {});
      s.on('close', resolve);
      setTimeout(() => { s.destroy(); resolve(); }, 1000);
    });
    const r = await request('GET', '/alpha/site.git/info/refs?service=git-upload-pack');
    assert.equal(r.status, 200);
  });

  test('a GET never sends body headers upstream', async () => {
    const r = await request('GET', '/alpha/site.git/info/refs?service=git-upload-pack', {
      headers: { 'content-length': '0', 'content-encoding': 'gzip' },
    });
    assert.equal(r.status, 200);
    assert.equal(upstreamSeen[0].headers['content-length'], undefined);
    assert.equal(upstreamSeen[0].headers['content-encoding'], undefined);
    assert.equal(upstreamSeen[0].headers.connection, 'close');
  });

  test('a body that is not a pkt-line stream is refused', async () => {
    const r = await request('POST', '/alpha/site.git/git-receive-pack', { body: 'hello world' });
    assert.equal(r.status, 400);
  });

  test('a command list over 1 MiB is refused with 413', async () => {
    const line = pktLine('x'.repeat(0xfff0 - 4));
    assert.equal(line.length, 0xfff0);
    const body = Buffer.concat(Array.from({ length: 17 }, () => line));
    assert.ok(body.length > 1024 * 1024);
    const r = await request('POST', '/alpha/site.git/git-receive-pack', { body });
    assert.equal(r.status, 413);
    assert.equal(upstreamSeen.length, 0);
  });

  test('an unsupported content encoding is refused with 415', async () => {
    const body = pushBody(ZERO, ONE, 'refs/heads/feature', 'report-status');
    const r = await request('POST', '/alpha/site.git/git-receive-pack', {
      headers: { 'content-encoding': 'br' },
      body,
    });
    assert.equal(r.status, 415);
    assert.equal(upstreamSeen.length, 0);
  });

  describe('a refused push', () => {
    const body = (caps) => pushBody(ZERO, ONE, 'refs/heads/main', caps);

    test('without side band has plain pkt-lines', async () => {
      const r = await request('POST', '/alpha/site.git/git-receive-pack', { body: body('report-status') });
      assert.equal(r.status, 200);
      const text = r.body.toString('latin1');
      // The first pkt-line is "unpack ok", so no band byte follows the length.
      assert.ok(text.startsWith('000eunpack ok\n'), JSON.stringify(text));
      assert.match(text, /ng refs\/heads\/main pushing to the default branch/);
      assert.ok(!text.includes('gitwarden:'));
    });

    test('with side-band-64k sends the reason on band 2', async () => {
      const r = await request('POST', '/alpha/site.git/git-receive-pack', { body: body('report-status side-band-64k') });
      assert.equal(r.status, 200);
      assert.equal(r.body[4], 2);
      assert.match(r.body.toString('latin1'), /gitwarden: pushing to the default branch/);
    });
  });

  test('a client that leaves during a download closes the upstream request', { timeout: 10000 }, async () => {
    upstreamMode.hang = true;
    const closed = upstreamMode.hangClosed;
    const s = net.connect(proxy.address().port, '127.0.0.1');
    s.on('error', () => {});
    s.write('GET /alpha/site.git/info/refs?service=git-upload-pack HTTP/1.1\r\nHost: x\r\n\r\n');
    await new Promise((resolve) => s.once('data', resolve));
    s.destroy();
    await closed;
    const entry = await waitForLog((l) => l.path === '/alpha/site.git/info/refs');
    assert.equal(entry.decision, 'failed');
    assert.match(entry.error, /closed the connection/);
  });

  describe('logs', () => {
    test('a forwarded request has the expected fields', async () => {
      const r = await request('GET', '/alpha/site.git/info/refs?service=git-upload-pack');
      assert.equal(r.status, 200);
      const entry = await waitForLog((l) => l.path === '/alpha/site.git/info/refs');
      assert.equal(new Date(entry.time).toISOString(), entry.time);
      assert.equal(entry.method, 'GET');
      assert.equal(entry.owner, 'alpha');
      assert.equal(entry.repo, 'site');
      assert.equal(entry.service, 'git-upload-pack');
      assert.equal(entry.status, 200);
      assert.equal(entry.decision, 'forwarded');
      assert.ok(Number.isInteger(entry.ms) && entry.ms >= 0);
    });

    test('a request with GitHub down has status 502 and decision failed', async () => {
      const port = await closedPort();
      await withProxy({ gitUpstream: `http://127.0.0.1:${port}` }, async (server) => {
        const r = await request('GET', '/alpha/site.git/info/refs?service=git-upload-pack', { server });
        assert.equal(r.status, 502);
        const entry = await waitForLog((l) => l.path === '/alpha/site.git/info/refs');
        assert.equal(entry.status, 502);
        assert.equal(entry.decision, 'failed');
        assert.match(entry.error, /^upstream: /);
      });
    });

    test('the log never has a token', () => {
      assert.ok(allLogs.length > 0);
      const text = JSON.stringify(allLogs);
      assert.ok(!text.includes(TOKENS.alpha));
      assert.ok(!text.includes(TOKENS.beta));
    });
  });
});

describe('token files', () => {
  let credsDir;
  let savedEnv;

  before(() => {
    credsDir = fs.mkdtempSync(path.join(tmp, 'creds-'));
    fs.mkdirSync(path.join(credsDir, 'sub'));
    fs.writeFileSync(path.join(credsDir, 'good'), '  cred-token \n');
    fs.writeFileSync(path.join(credsDir, 'empty'), '\n');
    fs.writeFileSync(path.join(credsDir, 'spaced'), 'two words\n');
    fs.writeFileSync(path.join(credsDir, 'sub', 'nested'), 'nested-token\n');
    savedEnv = process.env.CREDENTIALS_DIRECTORY;
    process.env.CREDENTIALS_DIRECTORY = credsDir;
  });

  after(() => {
    if (savedEnv === undefined) delete process.env.CREDENTIALS_DIRECTORY;
    else process.env.CREDENTIALS_DIRECTORY = savedEnv;
  });

  test('a relative name is read from CREDENTIALS_DIRECTORY', () => {
    assert.equal(gw.readToken('good'), 'cred-token');
  });

  test('a missing file is an error', () => {
    assert.throws(() => gw.readToken('missing'), (err) => err.status === 500 && /not available/.test(err.message));
  });

  test('an empty file is an error', () => {
    assert.throws(() => gw.readToken('empty'), (err) => err.status === 500 && /not valid/.test(err.message));
  });

  test('a token with a space inside is an error', () => {
    assert.throws(() => gw.readToken('spaced'), (err) => err.status === 500 && /not valid/.test(err.message));
  });

  test('a relative name with a slash is an error', () => {
    assert.throws(() => gw.readToken('sub/nested'), (err) => err.status === 500 && /not available/.test(err.message));
    assert.throws(() => gw.readToken('../good'), /not available/);
  });

  test('a relative name without CREDENTIALS_DIRECTORY is an error', () => {
    delete process.env.CREDENTIALS_DIRECTORY;
    try {
      assert.throws(() => gw.readToken('good'), /not available/);
    } finally {
      process.env.CREDENTIALS_DIRECTORY = credsDir;
    }
  });

  test('a replaced token file is used by the next request', async () => {
    const file = path.join(tmp, 'delta.token');
    fs.writeFileSync(file, 'delta-old\n');
    await withProxy({ owners: { delta: { token: file } } }, async (server) => {
      assert.equal((await request('GET', '/api/repos/delta/site', { server })).status, 200);
      fs.writeFileSync(file, 'delta-new\n');
      assert.equal((await request('GET', '/api/repos/delta/site', { server })).status, 200);
    });
    assert.deepEqual(upstreamSeen.map((s) => s.headers.authorization), ['Bearer delta-old', 'Bearer delta-new']);
  });
});

describe('command line', () => {
  let cfgDir;

  before(() => {
    cfgDir = fs.mkdtempSync(path.join(tmp, 'cli-'));
  });

  function writeConfig(name, value) {
    const file = path.join(cfgDir, name);
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
    return file;
  }

  test('--version prints the version', async () => {
    const r = await runCli(['--version']);
    assert.equal(r.code, 0);
    assert.equal(r.stdout, `${gw.VERSION}\n`);
  });

  test('--check accepts a valid config', async () => {
    const file = writeConfig('ok.json', { owners: { alpha: { token: path.join(tmp, 'alpha.token') } } });
    const r = await runCli(['--check'], { GITWARDEN_CONFIG: file });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, 'config ok\n');
  });

  test('--check fails when a token file is missing', async () => {
    const file = writeConfig('missing.json', { owners: { alpha: { token: path.join(tmp, 'no-such.token') } } });
    const r = await runCli(['--check'], { GITWARDEN_CONFIG: file });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /token file is not available/);
    assert.equal(r.stdout, '');
  });

  test('an unknown flag prints the usage and exits 2', async () => {
    const r = await runCli(['--chek']);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /^usage: gitwarden/);
  });

  test('a config with bad JSON exits 1', async () => {
    const file = writeConfig('bad.json', '{ not json');
    const r = await runCli(['--check'], { GITWARDEN_CONFIG: file });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /cannot read config/);
  });
});

describe('API', () => {
  test('GET and pull request calls use the owner token', async () => {
    const get = await request('GET', '/api/repos/alpha/site/pulls?state=open');
    assert.equal(get.status, 200);
    assert.equal(get.headers['set-cookie'], undefined);
    assert.equal(upstreamSeen[0].headers.authorization, `Bearer ${TOKENS.alpha}`);

    const post = await request('POST', '/api/repos/beta/allowed/pulls', {
      headers: { 'content-type': 'application/json', authorization: 'Bearer client' },
      body: JSON.stringify({ title: 't', head: 'feature-1', base: 'main' }),
    });
    assert.equal(post.status, 200);
    assert.equal(upstreamSeen[1].headers.authorization, `Bearer ${TOKENS.beta}`);
    assert.equal(JSON.parse(upstreamSeen[1].body).head, 'feature-1');

    assert.equal((await request('POST', '/api/repos/alpha/site/issues/3/comments', { body: '{}' })).status, 200);
    assert.equal((await request('PATCH', '/api/repos/alpha/site/pulls/3', { body: '{}' })).status, 200);
    assert.equal((await request('POST', '/api/repos/alpha/site/pulls/3/comments/9/replies', { body: '{}' })).status, 200);

    assert.deepEqual(upstreamSeen.map((s) => `${s.method} ${s.url}`), [
      'GET /repos/alpha/site/pulls?state=open',
      'POST /repos/beta/allowed/pulls',
      'POST /repos/alpha/site/issues/3/comments',
      'PATCH /repos/alpha/site/pulls/3',
      'POST /repos/alpha/site/pulls/3/comments/9/replies',
    ]);
  });

  test('merge, delete and paths outside a repository are refused', async () => {
    assert.equal((await request('PUT', '/api/repos/alpha/site/pulls/3/merge', { body: '{}' })).status, 403);
    assert.equal((await request('DELETE', '/api/repos/alpha/site')).status, 403);
    assert.equal((await request('POST', '/api/repos/alpha/site/pulls/3', { body: '{}' })).status, 403);
    assert.equal((await request('POST', '/api/user/repos', { body: '{}' })).status, 403);
    assert.equal((await request('GET', '/api/user')).status, 403);
    assert.equal((await request('POST', '/api/gists', { body: '{}' })).status, 403);
    assert.equal((await request('GET', '/api/repos/alpha/site/contents/%2e%2e')).status, 404);
    assert.equal((await request('GET', '/api/repos/gamma/public')).status, 403);
    assert.equal((await request('GET', '/api/repos/beta/other')).status, 403);
    assert.equal(upstreamSeen.length, 0);
  });

  test('a body over 1 MiB is refused with 413', async () => {
    const r = await request('POST', '/api/repos/alpha/site/pulls', { body: Buffer.alloc(1024 * 1024 + 1, 0x61) });
    assert.equal(r.status, 413);
    assert.equal(upstreamSeen.length, 0);
  });

  test('api: false turns the API off', async () => {
    await withProxy({ api: false }, async (server) => {
      const r = await request('GET', '/api/repos/alpha/site', { server });
      assert.equal(r.status, 404);
      assert.equal(upstreamSeen.length, 0);
    });
  });

  test('publicRead forwards a GET for an unconfigured owner without Authorization', async () => {
    await withProxy({ publicRead: true }, async (server) => {
      const r = await request('GET', '/api/repos/gamma/public', { server });
      assert.equal(r.status, 200);
      assert.equal(upstreamSeen.length, 1);
      assert.equal(upstreamSeen[0].url, '/repos/gamma/public');
      assert.equal(upstreamSeen[0].headers.authorization, undefined);

      const post = await request('POST', '/api/repos/gamma/public/pulls', { body: '{}', server });
      assert.equal(post.status, 403);
      assert.equal(upstreamSeen.length, 1);
    });
  });
});

describe('units', () => {
  test('parseCommands skips shallow lines and reads capabilities', () => {
    const a = 'a'.repeat(40);
    const b = 'b'.repeat(40);
    const { commands, capabilities } = gw.parseCommands([
      `shallow ${a}\n`,
      `${a} ${b} refs/heads/x\0report-status side-band-64k agent=git/2\n`,
      `${a} ${'0'.repeat(40)} refs/heads/y\n`,
    ]);
    assert.deepEqual(commands.map((c) => c.ref), ['refs/heads/x', 'refs/heads/y']);
    assert.deepEqual(capabilities, ['report-status', 'side-band-64k', 'agent=git/2']);
  });

  test('parseCommands refuses signed pushes and bad lines', () => {
    assert.throws(() => gw.parseCommands(['push-cert\0caps\n']), /signed pushes/);
    assert.throws(() => gw.parseCommands(['nonsense\n']), /not valid/);
    assert.throws(() => gw.parseCommands([]), /no commands/);
  });

  test('parseCommands accepts sha256 object ids', () => {
    const a = 'a'.repeat(64);
    const b = 'b'.repeat(64);
    const { commands } = gw.parseCommands([`${a} ${b} refs/heads/x\0report-status\n`]);
    assert.deepEqual(commands, [{ oldOid: a, newOid: b, ref: 'refs/heads/x' }]);
  });

  test('checkCommands rules', () => {
    const c = (ref, newOid = 'b'.repeat(40)) => [{ oldOid: 'a'.repeat(40), newOid, ref }];
    const rules = { defaultBranch: 'trunk', protectedBranches: ['main'], allowTags: false, allowDeletes: false };
    assert.equal(gw.checkCommands(c('refs/heads/feature'), rules), null);
    assert.match(gw.checkCommands(c('refs/heads/trunk'), rules), /default branch/);
    assert.match(gw.checkCommands(c('refs/heads/main'), rules), /protected/);
    assert.match(gw.checkCommands(c('refs/tags/v1'), rules), /tags/);
    assert.match(gw.checkCommands(c('refs/notes/commits'), rules), /not allowed/);
    assert.match(gw.checkCommands(c('refs/heads/feature', '0'.repeat(40)), rules), /deleting/);
    assert.equal(gw.checkCommands(c('refs/tags/v1'), { ...rules, allowTags: true }), null);
    assert.equal(gw.checkCommands(c('refs/heads/old', '0'.repeat(40)), { ...rules, allowDeletes: true }), null);
  });

  test('checkCommands refuses a delete with a sha256 zero id', () => {
    const rules = { defaultBranch: 'main', protectedBranches: [], allowTags: false, allowDeletes: false };
    const commands = [{ oldOid: 'a'.repeat(64), newOid: '0'.repeat(64), ref: 'refs/heads/feature' }];
    assert.match(gw.checkCommands(commands, rules), /deleting refs\/heads\/feature/);
    assert.equal(gw.checkCommands(commands, { ...rules, allowDeletes: true }), null);
  });

  test('parsePktLines waits for more bytes and stops at flush', () => {
    assert.deepEqual(gw.parsePktLines(Buffer.from('000')), { done: false });
    assert.deepEqual(gw.parsePktLines(Buffer.from('0009hello')), { done: false });
    const r = gw.parsePktLines(Buffer.from('0009hello0000PACK'));
    assert.equal(r.done, true);
    assert.deepEqual(r.lines, ['hello']);
    assert.throws(() => gw.parsePktLines(Buffer.from('zzzz')), /pkt-line/);
    assert.throws(() => gw.parsePktLines(Buffer.from('0001')), /pkt-line/);
  });

  test('checkConfig refuses bad values', () => {
    assert.throws(() => gw.checkConfig({}), /owners/);
    assert.throws(() => gw.checkConfig({ owners: {} }), /at least one/);
    assert.throws(() => gw.checkConfig({ owners: { 'bad/name': { token: 'x' } } }), /not valid/);
    assert.throws(() => gw.checkConfig({ owners: { a: {} } }), /token/);
    assert.throws(() => gw.checkConfig({ owners: { a: { token: 'x', repos: ['a/b'] } } }), /repos/);
    assert.throws(() => gw.checkConfig({ owners: { a: { token: 'x' } }, allowTags: 'yes' }), /allowTags/);
    assert.throws(() => gw.checkConfig({ owners: { a: { token: 'x' } }, gitUpstream: 'ftp://x' }), /gitUpstream/);
    const ok = gw.checkConfig({ owners: { A: { token: 'x' } } });
    assert.equal(ok.host, '127.0.0.1');
    assert.equal(ok.gitUpstream, 'https://github.com');
    assert.ok(ok.owners.has('a'));
  });
});
