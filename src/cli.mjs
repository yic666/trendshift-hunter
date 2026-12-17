import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateQuotas, readMagpieGatewayUrl } from './quota.mjs';
import { fetchTrendshiftCandidates } from './trendshift.mjs';
import { resolveModelForProvider, setLlmConfig } from './llm.mjs';
import {
  cloneAndCollectContext,
  crossReviewReport,
  expandDeepInspection,
  generateReportAndDemo,
  generateWeeklyDigest,
  pickBestRepo,
  planDeepInspection,
  readSelectedSourceFiles,
  suggestSandboxFix,
  sumUsage,
} from './analyzer.mjs';
import { runInDockerSandbox } from './sandbox-runner.mjs';
import { syncReportToDrive } from './sync.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const STATE_DIR = path.join(ROOT, 'state');
const REPORTS_DIR = path.join(ROOT, 'reports');
const SANDBOX_DIR = path.join(ROOT, 'sandbox');

function loadConfig() {
  const cfgPath = path.join(ROOT, 'config.json');
  const fallbackPath = path.join(ROOT, 'config.example.json');
  const target = fs.existsSync(cfgPath) ? cfgPath : fallbackPath;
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

function writeJson(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
}

function parseArgs(argv) {
  const cmd = argv[0] || 'status';
  const flags = {};
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    }
  }
  return { cmd, flags };
}

function printStatus(config) {
  const res = evaluateQuotas(config);
  console.log(`Magpie Gateway: ${res.magpieActive ? res.gatewayUrl : '(not detected / disabled — standalone mode)'}`);
  console.log(`Checked At:     ${res.now}`);
  console.log(`Excluded:       ${(config.excludedProviders || []).join(', ') || '(none)'}\n`);

  for (const acc of res.accounts) {
    const tag = acc.excluded
      ? '[EXCLUDED]'
      : acc.hardBlocked
        ? '[HARD-STOP >=80%]'
        : acc.backend === 'cli'
          ? '[OFFICIAL-CLI]'
          : acc.backend === 'openai-api'
            ? '[OPENAI-API]'
            : '[MAGPIE]';
    console.log(`${tag} ${acc.provider} (${acc.plan || 'default'}) | readAt=${acc.readAt || 'n/a'}`);
    for (const w of acc.windows) {
      if (w.kind === 'weekly' || w.kind === 'monthly' || w.kind === 'short' || acc.windows.length <= 4) {
        const hrs = w.hoursLeft !== null ? `${w.hoursLeft}h left` : 'n/a';
        console.log(`   - ${w.name}${w.pool ? ` (${w.pool})` : ''}: used=${w.used}% | ${hrs} | resetsAt=${w.resetsAt || 'n/a'}`);
      }
    }
  }

  console.log('\n=== Trigger Candidates ===');
  if (res.triggers.length === 0) {
    console.log('None right now (no eligible window near reset with surplus quota).');
  } else {
    for (const t of res.triggers) {
      console.log(`- [${t.provider}] urgency=${t.urgency} | ${t.reason}`);
    }
  }
}

async function cmdFetch(config) {
  const repos = await fetchTrendshiftCandidates(config);
  console.log(`Fetched ${repos.length} repositories from Trendshift:\n`);
  repos.forEach((r, idx) => {
    console.log(
      `${String(idx + 1).padStart(2, ' ')}. ${r.fullName} (★ ${r.stars ?? '?'}, ${r.language || '?'}) - ${r.description || ''}`,
    );
  });
}

async function cmdHunt(config, flags) {
  const gw = readMagpieGatewayUrl(config);
  const quotaResult = evaluateQuotas(config);
  const historyPath = path.join(STATE_DIR, 'run-history.json');
  const seenPath = path.join(STATE_DIR, 'seen.json');
  const history = readJson(historyPath, []);
  const seen = readJson(seenPath, {});

  // Cooldown check
  const minHours = config.quotaRules?.minHoursBetweenRuns ?? 4;
  if (!flags.force && history.length > 0) {
    const last = history[history.length - 1];
    const elapsedHrs = (Date.now() - new Date(last.at).getTime()) / 3600000;
    if (elapsedHrs < minHours) {
      console.log(`Cooldown active: last run was ${elapsedHrs.toFixed(2)}h ago (min ${minHours}h). Use --force to override.`);
      return;
    }
  }

  // Pick provider
  let chosenTrigger = null;
  if (flags.provider) {
    const p = String(flags.provider).toLowerCase();
    if ((config.excludedProviders || []).map((x) => x.toLowerCase()).includes(p)) {
      throw new Error(`Provider "${p}" is in excludedProviders (safety guardrail).`);
    }
    chosenTrigger =
      quotaResult.triggers.find((t) => t.provider === p) || {
        provider: p,
        reason: `手动指定 --provider ${p}`,
      };
  } else if (quotaResult.triggers.length > 0) {
    chosenTrigger = quotaResult.triggers[0];
  } else if (flags.force) {
    const fallbackProvider = (config.allowedProviders || ['codex'])[0];
    chosenTrigger = {
      provider: fallbackProvider,
      reason: `手动 --force 触发（默认使用 ${fallbackProvider}）`,
    };
  } else {
    console.log('No expiring surplus quota window meets trigger criteria. Exiting cleanly.');
    return;
  }

  const model = await resolveModelForProvider(gw, chosenTrigger.provider, config, flags.model);
  console.log(`Selected provider: ${chosenTrigger.provider} | model: ${model}`);
  console.log(`Trigger reason:    ${chosenTrigger.reason}`);

  const deepCfg = config.deepMode || {};
  const deepEnabled = deepCfg.enabled !== false && !flags['shallow'];
  const maxFilesPerRound = Number(deepCfg.maxFilesPerRound || 6);
  const maxSourceChars = Number(deepCfg.maxSourceChars || 68000);
  const maxSandboxRetries = deepEnabled ? Number(deepCfg.maxSandboxRetries ?? 2) : 0;
  const usageList = [];

  let repo = null;
  let pick = null;

  if (flags.repo) {
    const cleanRepo = String(flags.repo).trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/, '').replace(/\/+$/, '');
    const parts = cleanRepo.split('/');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new Error(`Invalid --repo format "${flags.repo}". Expected owner/repo.`);
    }
    const [owner, repoName] = parts;
    console.log(`\n1/7 Targeted re-hunt requested for ${cleanRepo}...`);
    let ghMeta = {};
    try {
      const headers = { 'User-Agent': 'trendshift-hunter/0.1', Accept: 'application/vnd.github+json' };
      if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
      const res = await fetch(`https://api.github.com/repos/${cleanRepo}`, { headers, signal: AbortSignal.timeout(10000) });
      if (res.ok) {
        const d = await res.json();
        ghMeta = {
          description: d.description || '',
          stars: d.stargazers_count ?? null,
          language: d.language || 'Unknown',
          topics: Array.isArray(d.topics) ? d.topics : [],
          license: d.license?.spdx_id || '',
        };
      }
    } catch {
      // continue without GitHub metadata
    }
    repo = {
      owner,
      repo: repoName,
      fullName: cleanRepo,
      url: `https://github.com/${cleanRepo}`,
      cloneUrl: `https://github.com/${cleanRepo}.git`,
      ...ghMeta,
    };
    pick = {
      fullName: cleanRepo,
      title: `${cleanRepo} 深度拆解与实测`,
      reason: `用户指定深度重跑/深挖 ${cleanRepo}`,
      demoIdea: '在沙箱验证构建与核心功能，并生成 Windows 11 一键试玩脚本',
    };
    if (flags['dry-run']) {
      console.log(`[DRY RUN] Would run Deep Mode re-hunt on ${repo.fullName} (★ ${repo.stars ?? '?'}, ${repo.language || '?'})`);
      return;
    }
  } else {
    const allCandidates = await fetchTrendshiftCandidates(config);
    const unseen = allCandidates.filter((r) => !seen[r.fullName.toLowerCase()]);
    if (unseen.length === 0) {
      console.log('All current Trendshift candidates have already been processed.');
      return;
    }

    console.log(`Candidates: ${allCandidates.length} total, ${unseen.length} unseen.`);

    if (flags['dry-run']) {
      console.log('\n[DRY RUN] Would call provider to pick from top unseen repos:');
      unseen.slice(0, 8).forEach((r, i) => {
        console.log(`  ${i + 1}. ${r.fullName} (★ ${r.stars ?? '?'}, ${r.language || '?'}) - ${r.description || ''}`);
      });
      return;
    }

    console.log('\n1/7 Selecting most interesting project...');
    const picked = await pickBestRepo(gw, model, unseen, config.trendshift?.interests);
    repo = picked.repo;
    pick = picked.pick;
    usageList.push(picked.usage);
    console.log(`Picked: ${repo.fullName} — ${pick.title || ''}`);
  }

  const runConfig = flags['no-clone']
    ? { ...config, demo: { ...config.demo, enableClone: false } }
    : config;

  console.log('2/7 Cloning repository into sandbox & collecting manifest context...');
  const { repoDir, treeText, contextText } = cloneAndCollectContext(repo, SANDBOX_DIR, runConfig);
  if (repoDir) {
    console.log(`Sandbox dir: ${repoDir}`);
  }

  let deepSourceText = '';
  let allReadFiles = [];
  let smokeCommands = [];
  if (repoDir) {
    console.log('3/7 Planning deep source inspection (Pass 1)...');
    const plan1 = await planDeepInspection(gw, model, repo, contextText, maxFilesPerRound);
    usageList.push(plan1.usage);
    smokeCommands = plan1.smokeCommands;
    if (plan1.files.length > 0) {
      const r1 = readSelectedSourceFiles(repoDir, plan1.files, Math.floor(maxSourceChars * 0.55));
      allReadFiles.push(...r1.readFiles);
      deepSourceText = r1.text;
      console.log(`Pass 1 read ${r1.readFiles.length} files: ${r1.readFiles.join(', ')}`);

      if (deepEnabled && (deepCfg.maxSourceRounds ?? 2) >= 2 && r1.readFiles.length > 0) {
        console.log('3.5/7 Expanding deeper source inspection (Pass 2)...');
        const plan2 = await expandDeepInspection(gw, model, repo, treeText, r1.readFiles, r1.text, maxFilesPerRound);
        usageList.push(plan2.usage);
        if (plan2.files.length > 0) {
          const r2 = readSelectedSourceFiles(repoDir, plan2.files, Math.floor(maxSourceChars * 0.45));
          if (r2.readFiles.length > 0) {
            allReadFiles.push(...r2.readFiles);
            deepSourceText = `${deepSourceText}\n\n${r2.text}`;
            console.log(`Pass 2 read ${r2.readFiles.length} deeper files: ${r2.readFiles.join(', ')}`);
          }
        }
      }
    }
  }

  const sandboxRuns = [];
  if (repoDir && !flags['no-sandbox']) {
    console.log('4/7 Running disposable Docker sandbox verification...');
    let currentCmds = smokeCommands;
    for (let attempt = 0; attempt <= maxSandboxRetries; attempt++) {
      const res = runInDockerSandbox(repoDir, repo, runConfig, currentCmds);
      sandboxRuns.push(res);
      if (!res.executed) {
        console.log(`Sandbox skipped: ${res.skippedReason}`);
        break;
      }
      console.log(
        `Sandbox attempt ${attempt + 1} (${res.mode}, ${res.image}): exit=${res.exitCode}, ${res.durationSec}s`,
      );
      if (res.exitCode === 0 || attempt >= maxSandboxRetries) {
        break;
      }
      console.log(`Sandbox attempt ${attempt + 1} failed; diagnosing & proposing fix...`);
      const fix = await suggestSandboxFix(gw, model, repo, currentCmds, res, contextText);
      usageList.push(fix.usage);
      if (!fix.retryCommands || fix.retryCommands.length === 0) {
        console.log(`No viable retry command (${fix.diagnosis || 'unfixable in headless container'}). Stopping retries.`);
        break;
      }
      console.log(`Retrying sandbox with: ${fix.retryCommands.join(' ; ')}`);
      currentCmds = fix.retryCommands;
      sandboxRuns[sandboxRuns.length - 1].diagnosisAfter = fix.diagnosis;
    }
  }

  console.log('5/7 Generating code-level deep report and Windows demo script (Draft)...');
  let { reportMd, demoPs1, usage: draftUsage } = await generateReportAndDemo(
    gw,
    model,
    repo,
    pick,
    contextText,
    deepSourceText,
    sandboxRuns,
    { triggerReason: chosenTrigger.reason, readFiles: allReadFiles },
  );
  usageList.push(draftUsage);

  let reviewerModelUsed = null;
  if (deepEnabled && deepCfg.enableCrossReview !== false && !flags['no-review']) {
    let reviewerModel = model;
    const revProv = deepCfg.reviewerProvider;
    if (revProv && revProv !== 'auto' && revProv !== 'same') {
      try {
        reviewerModel = await resolveModelForProvider(gw, revProv, config);
      } catch {
        reviewerModel = model;
      }
    } else if (revProv === 'auto') {
      // Prefer a different active non-excluded, non-hardBlocked provider if another is available
      const alt = quotaResult.accounts.find(
        (a) =>
          !a.excluded &&
          !a.hardBlocked &&
          a.provider !== chosenTrigger.provider &&
          a.backend === 'magpie' &&
          a.windows.some((w) => w.hoursLeft > 0 && w.used <= 70),
      );
      if (alt) {
        try {
          reviewerModel = await resolveModelForProvider(gw, alt.provider, config);
        } catch {
          reviewerModel = model;
        }
      }
    }
    console.log(`6/7 Running adversarial cross-review (${reviewerModel})...`);
    try {
      const reviewed = await crossReviewReport(gw, reviewerModel, repo, reportMd, demoPs1, deepSourceText, sandboxRuns);
      reportMd = reviewed.reportMd;
      demoPs1 = reviewed.demoPs1;
      usageList.push(reviewed.usage);
      reviewerModelUsed = reviewerModel;
    } catch (err) {
      console.log(`Cross-review skipped due to error: ${err.message}`);
    }
  }

  const totalUsage = sumUsage(...usageList);

  const dateTag = new Date().toISOString().slice(0, 10);
  const safeName = repo.fullName.replace('/', '__');
  fs.mkdirSync(REPORTS_DIR, { recursive: true });
  const reportPath = path.join(REPORTS_DIR, `${dateTag}_${safeName}.md`);
  fs.writeFileSync(reportPath, reportMd, 'utf8');
  console.log(`Report saved: ${reportPath}`);

  let demoPath = null;
  if (repoDir && demoPs1) {
    demoPath = path.join(repoDir, 'RUN_DEMO.ps1');
    // Write UTF-8 with BOM so Windows PowerShell 5.1 parses Chinese strings/comments cleanly
    fs.writeFileSync(demoPath, `\uFEFF${demoPs1}\n`, 'utf8');
    console.log(`Demo script saved: ${demoPath}`);
  }

  let syncRes = { synced: false, reason: 'skipped via --no-sync' };
  if (!flags['no-sync']) {
    console.log('7/7 Syncing report to Google Drive / local export...');
    syncRes = syncReportToDrive(reportPath, config);
    console.log(syncRes.synced ? `Synced to ${syncRes.remote}` : `Sync skipped/failed: ${syncRes.reason}`);
  }

  const sandboxExecuted = sandboxRuns.some((r) => r.executed);

  seen[repo.fullName.toLowerCase()] = {
    at: new Date().toISOString(),
    provider: chosenTrigger.provider,
    model,
    reviewerModel: reviewerModelUsed,
    readFilesCount: allReadFiles.length,
    reportPath,
    repoDir,
    demoPath,
    sandboxExecuted,
  };
  writeJson(seenPath, seen);

  history.push({
    at: new Date().toISOString(),
    provider: chosenTrigger.provider,
    model,
    reviewerModel: reviewerModelUsed,
    readFilesCount: allReadFiles.length,
    triggerReason: chosenTrigger.reason,
    repo: repo.fullName,
    reportPath,
    demoPath,
    synced: syncRes.synced,
    sandboxExecuted,
    sandboxAttempts: sandboxRuns.length,
    usage: totalUsage,
  });
  writeJson(historyPath, history);

  console.log('\nDone!');
}

async function cmdDigest(config, flags) {
  const days = Number(flags.days || 7);
  const gw = readMagpieGatewayUrl(config);
  const quotaResult = evaluateQuotas(config);
  const history = readJson(path.join(STATE_DIR, 'run-history.json'), []);
  const byRepo = new Map();
  for (const h of history) {
    if (h.repo) byRepo.set(h.repo.toLowerCase(), h);
  }

  if (!fs.existsSync(REPORTS_DIR)) {
    throw new Error('No reports directory found yet.');
  }

  const cutoffMs = Date.now() - days * 24 * 3600 * 1000;
  const allFiles = fs
    .readdirSync(REPORTS_DIR)
    .filter((f) => f.endsWith('.md') && !f.includes('WEEKLY_DIGEST'))
    .sort()
    .reverse();

  const selected = allFiles.filter((f) => {
    const stat = fs.statSync(path.join(REPORTS_DIR, f));
    return stat.mtimeMs >= cutoffMs;
  });
  const targetFiles = (selected.length > 0 ? selected : allFiles).slice(0, 30);
  if (targetFiles.length === 0) {
    throw new Error('No project reports found to summarize.');
  }

  let provider = flags.provider ? String(flags.provider).toLowerCase() : null;
  if (!provider) {
    if (quotaResult.triggers.length > 0) {
      provider = quotaResult.triggers[0].provider;
    } else {
      const active = quotaResult.accounts.find((a) => !a.excluded && !a.hardBlocked);
      provider = active ? active.provider : (config.allowedProviders || ['codex'])[0];
    }
  }
  const model = await resolveModelForProvider(gw, provider, config, flags.model);
  console.log(`Generating Top 3 Weekly Digest (${targetFiles.length} reports, last ${days}d) via ${provider} / ${model}...`);

  const summaries = targetFiles.map((file) => {
    const raw = fs.readFileSync(path.join(REPORTS_DIR, file), 'utf8');
    const lines = raw.split(/\r?\n/);
    const title = (lines.find((l) => l.startsWith('# ')) || file).replace(/^#\s+/, '');
    const m = file.match(/^(\d{4}-\d{2}-\d{2})_(.+)__(.+)\.md$/);
    const date = m ? m[1] : '';
    const repo = m ? `${m[2]}/${m[3]}` : file;
    const meta = byRepo.get(repo.toLowerCase()) || {};
    return {
      file,
      date,
      repo,
      title,
      provider: meta.provider || '?',
      sandboxExecuted: Boolean(meta.sandboxExecuted),
      excerpt: raw.slice(0, 1400),
    };
  });

  const { digestMd } = await generateWeeklyDigest(gw, model, summaries, days);
  const dateTag = new Date().toISOString().slice(0, 10);
  const digestPath = path.join(REPORTS_DIR, `${dateTag}_WEEKLY_DIGEST.md`);
  fs.writeFileSync(digestPath, digestMd, 'utf8');
  console.log(`Weekly Digest saved: ${digestPath}`);

  if (!flags['no-sync']) {
    const syncRes = syncReportToDrive(digestPath, config);
    console.log(syncRes.synced ? `Synced digest to ${syncRes.remote}` : `Sync skipped/failed: ${syncRes.reason}`);
  }
  console.log('\nDone!');
}

async function main() {
  const { cmd, flags } = parseArgs(process.argv.slice(2));
  const config = loadConfig();
  setLlmConfig(config);

  if (cmd === 'status') {
    printStatus(config);
  } else if (cmd === 'fetch') {
    await cmdFetch(config);
  } else if (cmd === 'hunt') {
    await cmdHunt(config, flags);
  } else if (cmd === 'digest') {
    await cmdDigest(config, flags);
  } else {
    console.error(`Unknown command: ${cmd}. Use: status | fetch | hunt | digest`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(`[trendshift-hunter] Error: ${err.message}`);
  process.exit(1);
});
