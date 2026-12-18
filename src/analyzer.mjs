import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { chatCompletion } from './llm.mjs';

const KEY_MANIFESTS = [
  'README.md',
  'readme.md',
  'package.json',
  'Cargo.toml',
  'pyproject.toml',
  'requirements.txt',
  'go.mod',
  'Makefile',
  'docker-compose.yml',
  'docker-compose.yaml',
  'Dockerfile',
];

function extractJsonBlock(text) {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text.trim();
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end === -1) {
    throw new Error(`Could not locate JSON object in response: ${text.slice(0, 300)}`);
  }
  return JSON.parse(candidate.slice(start, end + 1));
}

export function sumUsage(...usages) {
  let prompt_tokens = 0;
  let completion_tokens = 0;
  let total_tokens = 0;
  let hasAny = false;
  for (const u of usages) {
    if (!u) continue;
    hasAny = true;
    const p = Number(u.prompt_tokens || 0);
    const c = Number(u.completion_tokens || 0);
    const t = Number(u.total_tokens || p + c);
    prompt_tokens += p;
    completion_tokens += c;
    total_tokens += t;
  }
  return hasAny ? { prompt_tokens, completion_tokens, total_tokens } : null;
}

export async function pickBestRepo(gatewayUrl, model, candidates, interests) {
  const listing = candidates
    .map(
      (c, i) =>
        `${i + 1}. ${c.fullName} | ★ ${c.stars ?? '?'} | ${c.language || '?'} | topics: ${(c.topics || []).join(', ')} | desc: ${c.description || '(no description)'}`,
    )
    .join('\n');

  const prompt = `你是一个眼光毒辣的开源项目猎手。下面是今天 Trendshift.io 热门榜上尚未研究过的 GitHub 候选项目：

${listing}

筛选偏好：${interests || '不限领域，只要有创意、好玩、工程巧妙或开箱即用即可'}。

请从中选出**最值得深挖源码并做本地试玩 Demo 的 1 个项目**（避免纯资料链接合集 awesome-*），严格返回 JSON（不要多余解释）：
{
  "fullName": "owner/repo",
  "title": "一句话中文标题（吸引人、准确）",
  "reason": "为什么选它（2-3 句话）",
  "demoIdea": "最容易上手试玩的具体切入点"
}`;

  const res = await chatCompletion(gatewayUrl, {
    model,
    messages: [
      { role: 'system', content: 'You are a concise technical curator. Always output valid JSON.' },
      { role: 'user', content: prompt },
    ],
    temperature: 0.4,
  });

  const pick = extractJsonBlock(res.content);
  const matched =
    candidates.find((c) => c.fullName.toLowerCase() === (pick.fullName || '').toLowerCase()) ||
    candidates[0];

  return { repo: matched, pick, usage: res.usage };
}

function listTree(dir, depth = 0, maxDepth = 4, prefix = '', maxLines = 280) {
  if (depth > maxDepth) return [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const lines = [];
  for (const e of entries) {
    if (
      e.name === '.git' ||
      e.name === 'node_modules' ||
      e.name === 'target' ||
      e.name === 'dist' ||
      e.name === '.venv' ||
      e.name === '__pycache__' ||
      e.name === '.next'
    ) {
      continue;
    }
    lines.push(`${prefix}${e.name}${e.isDirectory() ? '/' : ''}`);
    if (e.isDirectory() && depth < maxDepth) {
      lines.push(...listTree(path.join(dir, e.name), depth + 1, maxDepth, `${prefix}  `, maxLines - lines.length));
    }
    if (lines.length >= maxLines) break;
  }
  return lines;
}

export function cloneAndCollectContext(repo, sandboxRoot, config) {
  const safeName = repo.fullName.replace('/', '__');
  const repoDir = path.join(sandboxRoot, safeName);
  fs.mkdirSync(sandboxRoot, { recursive: true });

  const enableClone = config.demo?.enableClone !== false;
  let cloned = false;

  if (enableClone) {
    if (!fs.existsSync(repoDir)) {
      const depth = String(config.demo?.shallowDepth ?? 1);
      execFileSync('git', ['clone', '--depth', depth, repo.cloneUrl, repoDir], {
        encoding: 'utf8',
        timeout: 120000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      cloned = true;
    } else {
      cloned = true;
    }
  }

  const maxChars = config.demo?.maxContextChars ?? 36000;
  const parts = [];
  let treeText = '';

  if (cloned && fs.existsSync(repoDir)) {
    const tree = listTree(repoDir, 0, 4, '', 280);
    treeText = tree.join('\n');
    parts.push(`## Repository Tree\n\`\`\`\n${treeText}\n\`\`\``);

    let budget = Math.min(maxChars, 26000) - parts[0].length;
    for (const fileName of KEY_MANIFESTS) {
      if (budget <= 500) break;
      const fullPath = path.join(repoDir, fileName);
      if (!fs.existsSync(fullPath)) continue;
      try {
        const content = fs.readFileSync(fullPath, 'utf8');
        const slice = content.slice(0, Math.min(content.length, Math.min(budget, 12000)));
        parts.push(`## File: ${fileName}\n\`\`\`\n${slice}\n\`\`\``);
        budget -= slice.length;
      } catch {
        // skip unreadable file
      }
    }
  }

  return {
    repoDir: cloned ? repoDir : null,
    treeText,
    contextText: parts.join('\n\n'),
  };
}

/**
 * Pass 1: Pick initial core source files + safe smoke commands.
 */
export async function planDeepInspection(gatewayUrl, model, repo, contextText, maxFiles = 6) {
  const prompt = `你正在对开源仓库 ${repo.fullName} 进行源码级深度拆解。
下面是仓库的目录树、README 和构建清单：

${contextText}

请挑出 **4 到 ${maxFiles} 个最能体现核心架构与实现细节的源码文件**（必须是上面目录树里真实存在的相对路径，优先选入口、核心引擎/调度、关键模块或单测），并给出 **1 到 2 条安全、非破坏性的 Linux 容器内冒烟验证命令**（例如跑单测、构建检查或 --help）。

严格返回 JSON：
{
  "files": ["src/index.ts", "..."],
  "smokeCommands": ["npm test", "..."]
}`;

  try {
    const res = await chatCompletion(gatewayUrl, {
      model,
      messages: [
        { role: 'system', content: 'You are a senior engineer planning a deep code review. Output valid JSON only.' },
        { role: 'user', content: prompt },
      ],
      temperature: 0.2,
      timeoutMs: 120000,
    });
    const parsed = extractJsonBlock(res.content);
    return {
      files: Array.isArray(parsed.files) ? parsed.files.slice(0, maxFiles) : [],
      smokeCommands: Array.isArray(parsed.smokeCommands) ? parsed.smokeCommands.slice(0, 2) : [],
      usage: res.usage,
    };
  } catch {
    return { files: [], smokeCommands: [], usage: null };
  }
}

/**
 * Pass 2 (Deep Mode): After reading Round 1 files, follow imports/references to pick 4-6 deeper files.
 */
export async function expandDeepInspection(
  gatewayUrl,
  model,
  repo,
  treeText,
  round1Files,
  round1SourceText,
  maxFiles = 6,
) {
  const prompt = `你已经第一轮抽读了 ${repo.fullName} 的以下文件：${round1Files.join(', ')}。

=== 第一轮源码摘录 ===
${round1SourceText.slice(0, 22000)}

=== 完整目录树 ===
${treeText}

为了把核心算法、关键数据结构、边界处理和真实可玩 Demo 彻底搞透，请沿着第一轮代码里的 import / 模块引用，再挑出 **最多 ${maxFiles} 个尚未读过的更深层源码或测试/示例文件**（必须是目录树中真实存在的相对路径，且不要重复第一轮已读文件）。

严格返回 JSON：
{
  "files": ["path/to/deeper_file", "..."]
}`;

  try {
    const res = await chatCompletion(gatewayUrl, {
      model,
      messages: [
        { role: 'system', content: 'You are a senior engineer tracing core code paths. Output valid JSON only.' },
        { role: 'user', content: prompt },
      ],
      temperature: 0.2,
      timeoutMs: 120000,
    });
    const parsed = extractJsonBlock(res.content);
    const already = new Set(round1Files.map((f) => f.toLowerCase()));
    const files = (Array.isArray(parsed.files) ? parsed.files : [])
      .filter((f) => !already.has(String(f || '').toLowerCase()))
      .slice(0, maxFiles);
    return { files, usage: res.usage };
  } catch {
    return { files: [], usage: null };
  }
}

/**
 * Diagnose a failed Docker sandbox run and propose refined smoke commands for retry.
 */
export async function suggestSandboxFix(gatewayUrl, model, repo, prevCommands, sandboxResult, contextText) {
  const prompt = `在一次性 Linux Docker 容器（镜像 ${sandboxResult.image}，技术栈 ${sandboxResult.stack}）中试跑 ${repo.fullName} 失败（退出码 ${sandboxResult.exitCode}）。

上次尝试的命令：${JSON.stringify(prevCommands)}
容器真实输出：
\`\`\`
${(sandboxResult.output || '').slice(-4000)}
\`\`\`

仓库清单摘要：
${contextText.slice(0, 8000)}

请分析失败原因，并给出 **1 到 2 条修正后的安全容器内验证命令**（例如先 build 再测、换更轻量的子命令/单测文件、或改用 --help 验证 CLI）；如果确实因为缺少外部 API Key / GPU / GUI 而在无头容器里无法继续，请返回空数组并说明原因。

严格返回 JSON：
{
  "diagnosis": "一句话失败归因",
  "retryCommands": ["..."]
}`;

  try {
    const res = await chatCompletion(gatewayUrl, {
      model,
      messages: [
        { role: 'system', content: 'You are a pragmatic DevOps engineer debugging a container smoke test. Output valid JSON only.' },
        { role: 'user', content: prompt },
      ],
      temperature: 0.2,
      timeoutMs: 90000,
    });
    const parsed = extractJsonBlock(res.content);
    return {
      diagnosis: parsed.diagnosis || '',
      retryCommands: Array.isArray(parsed.retryCommands) ? parsed.retryCommands.slice(0, 2) : [],
      usage: res.usage,
    };
  } catch {
    return { diagnosis: '', retryCommands: [], usage: null };
  }
}

export function readSelectedSourceFiles(repoDir, relPaths, maxTotalChars = 36000, perFileMax = 7000) {
  if (!repoDir || !Array.isArray(relPaths) || relPaths.length === 0) return { text: '', readFiles: [] };
  const rootResolved = path.resolve(repoDir);
  const chunks = [];
  const readFiles = [];
  let budget = maxTotalChars;

  for (const rel of relPaths) {
    if (budget <= 400) break;
    const cleanRel = String(rel || '').replace(/^\/+/, '');
    const full = path.resolve(rootResolved, cleanRel);
    // Strict containment check against path traversal
    if (!full.startsWith(rootResolved + path.sep)) continue;
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue;
    try {
      const content = fs.readFileSync(full, 'utf8');
      if (content.includes('\u0000')) continue; // skip binary
      const slice = content.slice(0, Math.min(content.length, Math.min(budget, perFileMax)));
      chunks.push(`### Source: ${cleanRel}\n\`\`\`\n${slice}\n\`\`\``);
      readFiles.push(cleanRel);
      budget -= slice.length;
    } catch {
      // ignore unreadable file
    }
  }

  return { text: chunks.join('\n\n'), readFiles };
}

function formatSandboxRuns(sandboxRuns) {
  if (!Array.isArray(sandboxRuns) || sandboxRuns.length === 0) {
    return '(未配置 Docker 沙箱实跑)';
  }
  return sandboxRuns
    .map((r, idx) => {
      if (!r.executed) {
        return `### Attempt ${idx + 1}: 未执行（原因：${r.skippedReason || 'skipped'}，技术栈：${r.stack || 'unknown'}）`;
      }
      return [
        `### Attempt ${idx + 1}: ${r.mode}${r.sshHost ? ` (${r.sshHost})` : ''} | ${r.stack} / ${r.image} | exit=${r.exitCode} | ${r.durationSec}s`,
        r.diagnosisBefore ? `- 上轮失败诊断：${r.diagnosisBefore}` : null,
        `- 真实输出：\n\`\`\`\n${r.output}\n\`\`\``,
      ]
        .filter(Boolean)
        .join('\n');
    })
    .join('\n\n');
}

function parseReportAndDemo(text) {
  const reportMatch = text.match(/===REPORT_START===([\s\S]*?)===REPORT_END===/);
  const demoMatch = text.match(/===DEMO_PS1_START===([\s\S]*?)===DEMO_PS1_END===/);

  const reportMd = (reportMatch ? reportMatch[1] : text).trim() + '\n';
  let demoPs1 = demoMatch ? demoMatch[1].trim() : '';
  if (!demoPs1) {
    const psBlocks = [...text.matchAll(/```(?:powershell|ps1)\r?\n([\s\S]*?)```/gi)];
    if (psBlocks.length > 0) {
      demoPs1 = psBlocks[psBlocks.length - 1][1].trim();
    }
  }
  demoPs1 = demoPs1.replace(/^```(?:powershell|ps1)?\r?\n/i, '').replace(/\r?\n```$/, '').trim();
  return { reportMd, demoPs1 };
}

export async function generateReportAndDemo(
  gatewayUrl,
  model,
  repo,
  pick,
  contextText,
  deepSourceText,
  sandboxRuns,
  meta,
) {
  const sandboxBlock = formatSandboxRuns(sandboxRuns);

  const prompt = `你正在为用户撰写一份**深度、硬核、真正读过源码并实测过**的开源项目拆解报告，并准备一份可在 Windows 11 PowerShell 5.1 上直接试玩的 Demo 脚本。

项目：${repo.fullName}
地址：${repo.url}
语言：${repo.language || 'Unknown'} | Stars: ${repo.stars ?? '?'} | License: ${repo.license || '?'}
简介：${repo.description || '(无)'}
入选理由：${pick.reason || ''}
试玩方向：${pick.demoIdea || ''}
已深入读取的源码文件（${meta.readFiles.length} 个）：${meta.readFiles.join(', ') || '(无)'}

=== 仓库目录与清单 ===
${contextText || '(未克隆本地源码)'}

=== 两轮深度抽读的核心源码 ===
${deepSourceText || '(无额外抽读源码)'}

=== Docker 沙箱实跑记录（含自动纠错重试） ===
${sandboxBlock}

请按以下两个清晰分隔块输出（使用中文，严禁编造未在源码或实跑输出中出现的文件、函数名或结果）：

===REPORT_START===
# ${pick.title || repo.fullName}

> 来源：Trendshift.io | 仓库：${repo.url} | 主分析模型：${model} | 触发原因：${meta.triggerReason} | 深度模式：已读 ${meta.readFiles.length} 个源码文件

## 1. 一句话定位与核心亮点
...
## 2. 核心架构与源码级深度拆解
（结合上面真实读到的源码文件、关键数据结构、核心函数与完整调用链路展开，画出清晰的文本架构/数据流图，不要浮于 README 表面）
...
## 3. Docker 沙箱实跑与踩坑记录
（如实还原每一次容器实跑命令、耗时、成功现象或真实报错与纠错过程；若跳过则说明原因）
...
## 4. 为什么有趣 / 进阶怎么玩
...
## 5. 潜在坑点、安全与工程局限
...
## 6. Windows 11 本机快速试玩步骤
...
===REPORT_END===

===DEMO_PS1_START===
# 仅输出可直接保存为 RUN_DEMO.ps1 的 PowerShell 5.1 安全试玩脚本（带中文注释、环境依赖检测、完整可玩示例、禁止破坏性操作）
===DEMO_PS1_END===`;

  const res = await chatCompletion(gatewayUrl, {
    model,
    messages: [
      {
        role: 'system',
        content:
          'You are a principal systems engineer writing deep, grounded, code-level Chinese technical teardowns with real sandbox verification evidence and safe Windows PowerShell 5.1 demo scripts. Never invent files, symbols, or execution results.',
      },
      { role: 'user', content: prompt },
    ],
    temperature: 0.3,
    timeoutMs: 420000,
  });

  const { reportMd, demoPs1 } = parseReportAndDemo(res.content);
  return { reportMd, demoPs1, usage: res.usage };
}

/**
 * Adversarial Cross-Review Pass: audit draft report & RUN_DEMO.ps1 against actual source & sandbox evidence.
 */
export async function crossReviewReport(
  gatewayUrl,
  reviewerModel,
  repo,
  draftReportMd,
  draftDemoPs1,
  deepSourceText,
  sandboxRuns,
) {
  const sandboxBlock = formatSandboxRuns(sandboxRuns);
  const prompt = `你是一名极其挑剔的技术审稿人（Adversarial Reviewer）。
另一位工程师刚刚基于源码和沙箱输出，为 ${repo.fullName} 写了下面这份初稿报告和 PowerShell 5.1 试玩脚本。

请你对照真实源码与沙箱日志，做一次严格的事实核查与质量升级：
1. 纠正任何与真实源码/沙箱输出不符的断言、夸大或幻觉 API；
2. 把写得太笼统的架构段落补充得更具体、更有代码依据；
3. 检查 RUN_DEMO.ps1 在 Windows PowerShell 5.1 下的语法兼容性（例如不能用 &&、三元运算符、PowerShell 7 专有参数，路径引号要安全）；
4. 在报告末尾补一小节「## 7. 交叉评审修订要点（Reviewer: ${reviewerModel}）」简明列出你发现并修正的 2–4 个关键问题。

=== 真实源码证据（节选） ===
${deepSourceText.slice(0, 26000)}

=== 真实沙箱日志 ===
${sandboxBlock}

=== 初稿报告 ===
${draftReportMd}

=== 初稿 RUN_DEMO.ps1 ===
${draftDemoPs1 || '(无)'}

请输出修订后的完整终稿（保持相同分隔块格式）：

===REPORT_START===
...修订后的完整 Markdown 报告...
===REPORT_END===

===DEMO_PS1_START===
...修订后的完整 RUN_DEMO.ps1...
===DEMO_PS1_END===`;

  const res = await chatCompletion(gatewayUrl, {
    model: reviewerModel,
    messages: [
      {
        role: 'system',
        content:
          'You are a strict adversarial technical reviewer. Verify every claim against the provided source code and sandbox logs, fix PowerShell 5.1 incompatibilities, and output the improved final report and script.',
      },
      { role: 'user', content: prompt },
    ],
    temperature: 0.2,
    timeoutMs: 420000,
  });

  const { reportMd, demoPs1 } = parseReportAndDemo(res.content);
  return {
    reportMd: reportMd || draftReportMd,
    demoPs1: demoPs1 || draftDemoPs1,
    usage: res.usage,
  };
}

/**
 * Synthesize a curated, no-fluff Top 3 Weekly Digest from recent reports.
 */
export async function generateWeeklyDigest(gatewayUrl, model, reportSummaries, days) {
  const catalog = reportSummaries
    .map(
      (r, idx) =>
        `### ${idx + 1}. ${r.repo} (${r.date} | ${r.provider || '?'} | Docker实跑: ${r.sandboxExecuted ? '是' : '否'} | 文件: ${r.file})\n标题：${r.title}\n摘录：\n${r.excerpt}`,
    )
    .join('\n\n');

  const prompt = `你是一名挑剔的开源项目毒舌主编。下面是过去 ${days} 天里自动生成的 ${reportSummaries.length} 份 Trendshift 开源项目拆解报告摘录。

用户平时没时间逐篇翻完这 ${reportSummaries.length} 份报告，请你帮他做一次**高密度、去水分的 Top 3 精选周报**（控制在 3 分钟可读完）：

1. **本期 Top 3 必看/必玩推荐**：选出最值得动手试玩的 3 个项目，说明为什么它比其他项目更有意思/更有工程含金量，以及一句话上手切入点；
2. **其余项目一句话速览表**：把剩下项目按主题归类，每个一句话概括+标注「值得留存 / 可跳过」；
3. **避坑与观察**：指出本期里哪些项目雷声大雨点小、或者只是早期概念/未在沙箱跑通，以及本周 Trendshift 的 1–2 个技术风向。

=== 报告素材 ===
${catalog}

请直接输出结构清晰的中文 Markdown 周报（以 \`# Trendshift 精选周报\` 开头，不要多余开场白）。`;

  const res = await chatCompletion(gatewayUrl, {
    model,
    messages: [
      {
        role: 'system',
        content: 'You are a sharp, concise Chinese open-source newsletter editor. No fluff, grounded only in the provided report excerpts.',
      },
      { role: 'user', content: prompt },
    ],
    temperature: 0.35,
    timeoutMs: 180000,
  });

  return {
    digestMd: res.content.trim() + '\n',
    usage: res.usage,
  };
}
