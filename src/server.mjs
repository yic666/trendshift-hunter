import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { evaluateQuotas, readMagpieGatewayUrl } from './quota.mjs';
import { fetchTrendshiftCandidates } from './trendshift.mjs';
import { listAllModels } from './providers/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const WEB_DIR = path.join(ROOT, 'web');
const STATE_DIR = path.join(ROOT, 'state');
const REPORTS_DIR = path.join(ROOT, 'reports');
const SANDBOX_DIR = path.join(ROOT, 'sandbox');
const LOGS_DIR = path.join(ROOT, 'logs');
const CONFIG_PATH = path.join(ROOT, 'config.json');

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 3845);

function detectTailscaleIpv4() {
  const ifaces = os.networkInterfaces();
  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      if (/tailscale/i.test(name)) return a.address;
      const parts = a.address.split('.').map(Number);
      if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) {
        return a.address;
      }
    }
  }
  return null;
}

let activeHunt = null;
let huntLogs = [];
const sseClients = new Set();

function loadConfig() {
  const target = fs.existsSync(CONFIG_PATH) ? CONFIG_PATH : path.join(ROOT, 'config.example.json');
  return JSON.parse(fs.readFileSync(target, 'utf8'));
}

function readJson(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  } catch {
    // ignore
  }
  return fallback;
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 1024) {
        reject(new Error('Request body too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

function broadcastSse(event, payload) {
  const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(frame);
    } catch {
      sseClients.delete(res);
    }
  }
}

function listReports() {
  if (!fs.existsSync(REPORTS_DIR)) return [];
  const seen = readJson(path.join(STATE_DIR, 'seen.json'), {});
  const files = fs
    .readdirSync(REPORTS_DIR)
    .filter((f) => f.endsWith('.md'))
    .sort()
    .reverse();

  return files.map((file) => {
    const fullPath = path.join(REPORTS_DIR, file);
    const stat = fs.statSync(fullPath);
    const isDigest = file.includes('WEEKLY_DIGEST');
    const m = file.match(/^(\d{4}-\d{2}-\d{2})_(.+)__(.+)\.md$/);
    const date = m ? m[1] : file.slice(0, 10);
    const repoName = isDigest ? 'Weekly Digest' : (m ? `${m[2]}/${m[3]}` : file.replace(/\.md$/, ''));
    const safeName = m ? `${m[2]}__${m[3]}` : null;
    const sandboxDir = safeName ? path.join(SANDBOX_DIR, safeName) : null;
    const hasSandbox = Boolean(sandboxDir && fs.existsSync(sandboxDir));
    const hasDemo = Boolean(sandboxDir && fs.existsSync(path.join(sandboxDir, 'RUN_DEMO.ps1')));
    const seenMeta = seen[repoName.toLowerCase()] || null;

    let title = repoName;
    try {
      const head = fs.readFileSync(fullPath, 'utf8').slice(0, 400);
      const hm = head.match(/^#\s+(.+)$/m);
      if (hm) title = hm[1].trim();
    } catch {
      // ignore
    }

    return {
      file,
      date,
      repo: repoName,
      title,
      size: stat.size,
      mtime: stat.mtime.toISOString(),
      hasSandbox,
      hasDemo,
      provider: seenMeta?.provider || null,
      model: seenMeta?.model || null,
      safeName,
      isDigest,
    };
  });
}

function getScheduledTaskStatus() {
  try {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        "$t=Get-ScheduledTask -TaskName 'TrendshiftHunterHourly' -ErrorAction SilentlyContinue; if($t){ $i=Get-ScheduledTaskInfo -TaskName 'TrendshiftHunterHourly' -ErrorAction SilentlyContinue; @{exists=$true;state=[string]$t.State;nextRun=if($i.NextRunTime){$i.NextRunTime.ToString('yyyy-MM-dd HH:mm:ss')}else{$null};lastRun=if($i.LastRunTime -and $i.LastRunTime.Year -gt 2000){$i.LastRunTime.ToString('yyyy-MM-dd HH:mm:ss')}else{$null};lastResult=$i.LastTaskResult} | ConvertTo-Json -Compress } else { '{\"exists\":false}' }",
      ],
      { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] },
    ).trim();
    return JSON.parse(out || '{"exists":false}');
  } catch {
    return { exists: false };
  }
}

function startCliJob(subcommand, args, opts = {}) {
  if (activeHunt) {
    throw new Error('已有一个任务正在运行中，请等待当前任务完成。');
  }
  const fullArgs = ['--use-env-proxy', path.join(ROOT, 'src', 'cli.mjs'), subcommand, ...args];
  huntLogs = [];
  const startedAt = new Date().toISOString();
  const child = spawn(process.execPath, fullArgs, {
    cwd: ROOT,
    env: {
      ...process.env,
      NO_PROXY: '127.0.0.1,localhost',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  activeHunt = { pid: child.pid, startedAt, subcommand, opts };
  broadcastSse('start', activeHunt);

  const pushLines = (chunk, stream) => {
    const text = chunk.toString('utf8');
    const entry = { at: new Date().toISOString(), stream, text };
    huntLogs.push(entry);
    if (huntLogs.length > 500) huntLogs.shift();
    broadcastSse('log', entry);
  };

  child.stdout.on('data', (c) => pushLines(c, 'stdout'));
  child.stderr.on('data', (c) => pushLines(c, 'stderr'));

  child.on('close', (code) => {
    const done = { code, finishedAt: new Date().toISOString() };
    activeHunt = null;
    broadcastSse('done', done);
  });

  child.on('error', (err) => {
    pushLines(Buffer.from(`Process error: ${err.message}\n`), 'stderr');
    activeHunt = null;
    broadcastSse('done', { code: 1, error: err.message, finishedAt: new Date().toISOString() });
  });

  return activeHunt;
}

function startHuntProcess(opts = {}) {
  const args = [];
  if (opts.force) args.push('--force');
  if (opts.dryRun) args.push('--dry-run');
  if (opts.repo) args.push('--repo', String(opts.repo));
  if (opts.provider) args.push('--provider', String(opts.provider));
  if (opts.model) args.push('--model', String(opts.model));
  if (opts.noClone) args.push('--no-clone');
  if (opts.noSandbox) args.push('--no-sandbox');
  if (opts.noSync) args.push('--no-sync');
  return startCliJob('hunt', args, opts);
}

function startDigestProcess(opts = {}) {
  const args = [];
  if (opts.days) args.push('--days', String(opts.days));
  if (opts.provider) args.push('--provider', String(opts.provider));
  if (opts.model) args.push('--model', String(opts.model));
  if (opts.noSync) args.push('--no-sync');
  return startCliJob('digest', args, opts);
}

const handleRequest = async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || `${HOST}:${PORT}`}`);
  const pathname = url.pathname;

  try {
    // Serve static frontend
    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const html = fs.readFileSync(path.join(WEB_DIR, 'index.html'), 'utf8');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    if (req.method === 'GET' && pathname === '/api/overview') {
      const config = loadConfig();
      const gatewayUrl = readMagpieGatewayUrl(config);
      let quota = null;
      let quotaError = null;
      try {
        quota = evaluateQuotas(config, new Date(), { agyCacheTtlMs: 60000 });
      } catch (err) {
        quotaError = err.message;
      }
      const history = readJson(path.join(STATE_DIR, 'run-history.json'), []);
      const reports = listReports();
      const task = getScheduledTaskStatus();
      sendJson(res, 200, {
        gatewayUrl,
        config,
        quota,
        quotaError,
        history: history.slice(-20).reverse(),
        reports,
        task,
        activeHunt,
      });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/models') {
      const config = loadConfig();
      const models = await listAllModels(config);
      sendJson(res, 200, { models });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/candidates') {
      const config = loadConfig();
      const seen = readJson(path.join(STATE_DIR, 'seen.json'), {});
      const candidates = await fetchTrendshiftCandidates(config);
      const enriched = candidates.map((c) => ({
        ...c,
        seen: Boolean(seen[c.fullName.toLowerCase()]),
      }));
      sendJson(res, 200, { candidates: enriched });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/report') {
      const file = path.basename(url.searchParams.get('file') || '');
      if (!file || !file.endsWith('.md')) {
        sendJson(res, 400, { error: 'Invalid report filename' });
        return;
      }
      const fullPath = path.join(REPORTS_DIR, file);
      if (!fs.existsSync(fullPath)) {
        sendJson(res, 404, { error: 'Report not found' });
        return;
      }
      const markdown = fs.readFileSync(fullPath, 'utf8');
      const m = file.match(/^\d{4}-\d{2}-\d{2}_(.+__.+)\.md$/);
      let demoScript = null;
      let sandboxPath = null;
      if (m) {
        const dir = path.join(SANDBOX_DIR, m[1]);
        if (fs.existsSync(dir)) {
          sandboxPath = dir;
          const demoFile = path.join(dir, 'RUN_DEMO.ps1');
          if (fs.existsSync(demoFile)) {
            demoScript = fs.readFileSync(demoFile, 'utf8').replace(/^\uFEFF/, '');
          }
        }
      }
      sendJson(res, 200, { file, markdown, demoScript, sandboxPath });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/open-folder') {
      const body = await readBody(req);
      let target = null;
      if (body.kind === 'reports') {
        target = REPORTS_DIR;
      } else if (body.kind === 'sandbox' && body.safeName) {
        const clean = path.basename(String(body.safeName));
        target = path.join(SANDBOX_DIR, clean);
      }
      if (!target || !fs.existsSync(target)) {
        sendJson(res, 404, { error: 'Directory not found' });
        return;
      }
      spawn('explorer.exe', [target], { detached: true, stdio: 'ignore' }).unref();
      sendJson(res, 200, { opened: target });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/config') {
      const body = await readBody(req);
      const current = loadConfig();
      const updated = {
        ...current,
        excludedProviders: Array.isArray(body.excludedProviders)
          ? body.excludedProviders
          : current.excludedProviders,
        providerModels: body.providerModels && typeof body.providerModels === 'object'
          ? { ...(current.providerModels || {}), ...body.providerModels }
          : current.providerModels,
        quotaRules: {
          ...current.quotaRules,
          ...(body.quotaRules || {}),
        },
        trendshift: {
          ...current.trendshift,
          ...(body.trendshift || {}),
        },
        demo: {
          ...current.demo,
          ...(body.demo || {}),
        },
        sync: {
          ...current.sync,
          ...(body.sync || {}),
        },
        agy: {
          ...(current.agy || {}),
          ...(body.agy || {}),
        },
        sandboxRunner: {
          ...(current.sandboxRunner || {}),
          ...(body.sandboxRunner || {}),
        },
        deepMode: {
          ...(current.deepMode || {}),
          ...(body.deepMode || {}),
        },
      };
      fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
      sendJson(res, 200, { ok: true, config: updated });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/logs') {
      const logFile = path.join(LOGS_DIR, 'hunter.log');
      if (!fs.existsSync(logFile)) {
        sendJson(res, 200, { lines: [], exists: false });
        return;
      }
      const raw = fs.readFileSync(logFile, 'utf8');
      const lines = raw.split(/\r?\n/).slice(-180);
      sendJson(res, 200, { lines, exists: true });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/hunt') {
      const body = await readBody(req);
      const job = startHuntProcess(body);
      sendJson(res, 202, { ok: true, job });
      return;
    }

    if (req.method === 'POST' && pathname === '/api/digest') {
      const body = await readBody(req);
      const job = startDigestProcess(body);
      sendJson(res, 202, { ok: true, job });
      return;
    }

    if (req.method === 'GET' && pathname === '/api/hunt/stream') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(`event: init\ndata: ${JSON.stringify({ activeHunt, huntLogs })}\n\n`);
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    sendJson(res, 404, { error: `Not found: ${pathname}` });
  } catch (err) {
    sendJson(res, 500, { error: err.message });
  }
};

const bindHosts = new Set([HOST]);
if (!process.env.HOST) {
  const tsIp = detectTailscaleIpv4();
  if (tsIp) bindHosts.add(tsIp);
}

for (const h of bindHosts) {
  const srv = http.createServer(handleRequest);
  srv.on('error', (err) => {
    console.error(`[server] Failed to listen on ${h}:${PORT}: ${err.message}`);
  });
  srv.listen(PORT, h, () => {
    console.log(`Trendshift Hunter Dashboard running at http://${h}:${PORT}`);
  });
}
