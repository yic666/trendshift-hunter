import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const HEAVY_STACKS = new Set(['rust', 'cpp', 'swift']);

const DANGEROUS_PATTERNS = [
  /rm\s+-rf\s+\//i,
  /mkfs/i,
  /\bdd\s+if=/i,
  /:\(\)\s*\{/,
  /shutdown|reboot|poweroff/i,
  /\bsudo\b/i,
];

export function detectStack(repoDir) {
  if (!repoDir || !fs.existsSync(repoDir)) return 'unknown';
  const has = (f) => fs.existsSync(path.join(repoDir, f));
  if (has('Cargo.toml')) return 'rust';
  if (has('Package.swift')) return 'swift';
  if (has('go.mod')) return 'go';
  if (has('package.json')) return 'node';
  if (has('pyproject.toml') || has('requirements.txt') || has('setup.py')) return 'python';
  if (has('CMakeLists.txt') || has('meson.build')) return 'cpp';
  return 'shell';
}

function hasLocalDocker() {
  try {
    execFileSync('docker', ['info'], { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

export function resolveSandboxMode(config) {
  const cfg = config.sandboxRunner || {};
  const mode = (cfg.mode || 'off').toLowerCase();
  if (mode === 'off') return { mode: 'off', reason: 'sandboxRunner.mode is off' };
  if (mode === 'local-docker') {
    return hasLocalDocker()
      ? { mode: 'local-docker' }
      : { mode: 'off', reason: 'local-docker requested but local docker daemon unavailable' };
  }
  if (mode === 'ssh-docker') {
    return cfg.sshHost
      ? { mode: 'ssh-docker', sshHost: cfg.sshHost }
      : { mode: 'off', reason: 'ssh-docker requested but sandboxRunner.sshHost is empty' };
  }
  // mode === 'auto'
  if (hasLocalDocker()) return { mode: 'local-docker' };
  if (cfg.sshHost) return { mode: 'ssh-docker', sshHost: cfg.sshHost };
  return { mode: 'off', reason: 'no local docker and no sandboxRunner.sshHost configured' };
}

function sanitizeCommands(cmds) {
  if (!Array.isArray(cmds)) return [];
  return cmds
    .map((c) => String(c || '').trim())
    .filter((c) => c.length > 0 && c.length <= 240)
    .filter((c) => !DANGEROUS_PATTERNS.some((re) => re.test(c)))
    .slice(0, 3);
}

function buildContainerScript(stack, repoDir, suggestedCmds) {
  const safeSuggested = sanitizeCommands(suggestedCmds);
  const steps = ['set -e'];

  if (stack === 'node') {
    const hasPkg = fs.existsSync(path.join(repoDir, 'package.json'));
    if (hasPkg) {
      steps.push('echo ">>> [node] installing dependencies (no-audit/no-fund)"');
      steps.push('npm install --no-audit --no-fund --loglevel=error || true');
    }
    if (safeSuggested.length > 0) {
      for (const c of safeSuggested) {
        steps.push(`echo ">>> [smoke] ${c.replace(/"/g, '\\"')}"`);
        steps.push(`(${c}) || echo "[exit=$?]"`);
      }
    } else {
      steps.push('echo ">>> [smoke] npm test"');
      steps.push('npm test || echo "[exit=$?]"');
    }
  } else if (stack === 'python') {
    steps.push('echo ">>> [python] checking environment"');
    steps.push('python --version');
    if (fs.existsSync(path.join(repoDir, 'requirements.txt'))) {
      steps.push('pip install --no-cache-dir -q -r requirements.txt || true');
    } else if (fs.existsSync(path.join(repoDir, 'pyproject.toml'))) {
      steps.push('pip install --no-cache-dir -q -e . || true');
    }
    if (safeSuggested.length > 0) {
      for (const c of safeSuggested) {
        steps.push(`echo ">>> [smoke] ${c.replace(/"/g, '\\"')}"`);
        steps.push(`(${c}) || echo "[exit=$?]"`);
      }
    } else {
      steps.push('pytest -q || python -m unittest discover || echo "[exit=$?]"');
    }
  } else if (stack === 'go') {
    steps.push('go version');
    if (safeSuggested.length > 0) {
      for (const c of safeSuggested) {
        steps.push(`echo ">>> [smoke] ${c.replace(/"/g, '\\"')}"`);
        steps.push(`(${c}) || echo "[exit=$?]"`);
      }
    } else {
      steps.push('go test ./... || go build ./... || echo "[exit=$?]"');
    }
  } else {
    if (safeSuggested.length > 0) {
      for (const c of safeSuggested) {
        steps.push(`echo ">>> [smoke] ${c.replace(/"/g, '\\"')}"`);
        steps.push(`(${c}) || echo "[exit=$?]"`);
      }
    } else {
      steps.push('ls -la');
    }
  }

  return steps.join('\n');
}

export function runInDockerSandbox(repoDir, repo, config, suggestedCmds = []) {
  const cfg = config.sandboxRunner || {};
  const resolved = resolveSandboxMode(config);
  const stack = detectStack(repoDir);

  if (resolved.mode === 'off') {
    return { executed: false, mode: 'off', stack, skippedReason: resolved.reason };
  }

  if (cfg.skipHeavyCompile !== false && HEAVY_STACKS.has(stack)) {
    return {
      executed: false,
      mode: resolved.mode,
      stack,
      skippedReason: `跳过重型原生编译/GUI 技术栈 (${stack})，避免小内存沙箱 OOM`,
    };
  }

  const defaultImages = {
    node: 'node:22-alpine',
    python: 'python:3.12-slim',
    go: 'golang:1.23-alpine',
    shell: 'alpine:3.20',
  };
  const images = { ...defaultImages, ...(cfg.images || {}) };
  const image = images[stack] || images.shell;
  const cpus = String(cfg.cpus || '1');
  const memory = String(cfg.memory || '900m');
  const pidsLimit = String(cfg.pidsLimit || 256);
  const timeoutSec = Number(cfg.timeoutSec || 120);
  const script = buildContainerScript(stack, repoDir, suggestedCmds);
  const scriptB64 = Buffer.from(script, 'utf8').toString('base64');

  const startMs = Date.now();

  if (resolved.mode === 'local-docker') {
    const args = [
      'run',
      '--rm',
      '--cpus',
      cpus,
      '--memory',
      memory,
      '--pids-limit',
      pidsLimit,
      '-v',
      `${repoDir}:/src:ro`,
      '-w',
      '/work',
      image,
      'sh',
      '-lc',
      `cp -a /src/. /work/ && echo "${scriptB64}" | base64 -d | sh`,
    ];
    const res = spawnSync('docker', args, {
      encoding: 'utf8',
      timeout: (timeoutSec + 60) * 1000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`.trim().slice(-8000);
    return {
      executed: true,
      mode: 'local-docker',
      stack,
      image,
      exitCode: res.status ?? (res.error ? 1 : 0),
      durationSec: Number(((Date.now() - startMs) / 1000).toFixed(1)),
      output: combined || (res.error ? res.error.message : '(no output)'),
    };
  }

  // mode === 'ssh-docker'
  const sshHost = resolved.sshHost;
  const remoteBase = (cfg.remoteWorkDir || '/tmp/trendshift-sandbox').replace(/\/+$/, '');
  const runId = `${Date.now()}_${repo.fullName.replace(/[^A-Za-z0-9_-]/g, '_')}`;
  const remoteDir = `${remoteBase}/${runId}`;
  const sshBaseArgs = ['-o', 'ConnectTimeout=10', '-o', 'BatchMode=yes', sshHost];
  const localTgz = path.join(path.dirname(repoDir), `.upload_${runId}.tar.gz`);

  try {
    // 1. Create compressed .tar.gz file on disk (avoids spawnSync maxBuffer OOM on large repos)
    const tarExe = process.platform === 'win32' ? 'tar.exe' : 'tar';
    const tarRes = spawnSync(
      tarExe,
      [
        '--exclude=.git',
        '--exclude=node_modules',
        '--exclude=target',
        '--exclude=dist',
        '--exclude=.venv',
        '--exclude=*.mp4',
        '--exclude=*.mov',
        '--exclude=*.zip',
        '--exclude=*.bin',
        '--exclude=*.onnx',
        '--exclude=*.safetensors',
        '-czf',
        localTgz,
        '-C',
        repoDir,
        '.',
      ],
      { encoding: 'utf8', timeout: 90000 },
    );
    if (tarRes.error || tarRes.status !== 0 || !fs.existsSync(localTgz)) {
      const detail = tarRes.error?.message || tarRes.stderr || tarRes.stdout || `exit=${tarRes.status}`;
      throw new Error(`tar failed: ${String(detail).slice(0, 300)}`);
    }

    const tgzBuf = fs.readFileSync(localTgz);
    const uploadRes = spawnSync(
      'ssh',
      [...sshBaseArgs, `mkdir -p '${remoteDir}' && tar -xzf - -C '${remoteDir}'`],
      { input: tgzBuf, encoding: 'utf8', timeout: 120000, maxBuffer: 4 * 1024 * 1024 },
    );
    if (uploadRes.error || uploadRes.status !== 0) {
      const detail = uploadRes.error?.message || uploadRes.stderr || uploadRes.stdout || `exit=${uploadRes.status}`;
      throw new Error(`SSH upload failed: ${String(detail).slice(0, 300)}`);
    }

    // 2. Execute disposable resource-capped Docker container on remote host
    const remoteCmd = [
      `timeout ${timeoutSec}s docker run --rm`,
      `--cpus=${cpus}`,
      `--memory=${memory}`,
      `--pids-limit=${pidsLimit}`,
      `-v '${remoteDir}:/work'`,
      `-w /work`,
      `'${image}'`,
      `sh -lc 'echo ${scriptB64} | base64 -d | sh'`,
    ].join(' ');

    const runRes = spawnSync('ssh', [...sshBaseArgs, remoteCmd], {
      encoding: 'utf8',
      timeout: (timeoutSec + 90) * 1000,
      maxBuffer: 4 * 1024 * 1024,
    });

    const combined = `${runRes.stdout || ''}\n${runRes.stderr || ''}`.trim().slice(-8000);
    return {
      executed: true,
      mode: 'ssh-docker',
      sshHost,
      stack,
      image,
      exitCode: runRes.status ?? (runRes.error ? 1 : 0),
      durationSec: Number(((Date.now() - startMs) / 1000).toFixed(1)),
      output: combined || (runRes.error ? runRes.error.message : '(no output)'),
    };
  } catch (err) {
    return {
      executed: false,
      mode: 'ssh-docker',
      sshHost,
      stack,
      image,
      durationSec: Number(((Date.now() - startMs) / 1000).toFixed(1)),
      skippedReason: `远程 Docker 沙箱执行失败: ${err.message}`,
    };
  } finally {
    // Always clean up local temp tarball and remote temp workspace
    try {
      if (fs.existsSync(localTgz)) fs.unlinkSync(localTgz);
    } catch {
      // ignore
    }
    try {
      spawnSync('ssh', [...sshBaseArgs, `rm -rf '${remoteDir}'`], {
        stdio: 'ignore',
        timeout: 15000,
      });
    } catch {
      // ignore cleanup error
    }
  }
}
