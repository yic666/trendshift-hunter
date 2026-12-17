import { execFileSync } from 'node:child_process';

const IGNORED_OWNERS = new Set([
  'sponsors',
  'features',
  'topics',
  'trending',
  'marketplace',
  'explore',
  'orgs',
  'apps',
  'site',
  'about',
  'pricing',
  'login',
  'signup',
  'trendshift',
]);

async function fetchHtml(url) {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        Accept: 'text/html,application/xhtml+xml',
      },
      signal: AbortSignal.timeout(20000),
    });
    if (res.ok) {
      return await res.text();
    }
  } catch {
    // fallback to curl.exe (uses Windows/system proxy cleanly)
  }

  return execFileSync(
    'curl.exe',
    ['-sSL', '--compressed', '--max-time', '20', '-A', 'Mozilla/5.0', url],
    { encoding: 'utf8', maxBuffer: 10 * 1024 * 1024 },
  );
}

export function extractReposFromHtml(html) {
  const re = /https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/g;
  const seen = new Set();
  const repos = [];
  let match;
  while ((match = re.exec(html)) !== null) {
    const owner = match[1];
    let repo = match[2].replace(/\.git$/, '').replace(/[),.;'"]+$/, '');
    if (IGNORED_OWNERS.has(owner.toLowerCase())) continue;
    if (!repo || repo.includes('\\') || repo.length > 100) continue;
    const fullName = `${owner}/${repo}`;
    const key = fullName.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    repos.push({
      owner,
      repo,
      fullName,
      url: `https://github.com/${fullName}`,
      cloneUrl: `https://github.com/${fullName}.git`,
    });
  }
  return repos;
}

async function enrichRepoFromGitHub(item) {
  const headers = {
    'User-Agent': 'trendshift-hunter/0.1',
    Accept: 'application/vnd.github+json',
  };
  if (process.env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  try {
    const res = await fetch(`https://api.github.com/repos/${item.fullName}`, {
      headers,
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return item;
    const data = await res.json();
    return {
      ...item,
      description: data.description || '',
      stars: data.stargazers_count ?? null,
      language: data.language || 'Unknown',
      topics: Array.isArray(data.topics) ? data.topics : [],
      defaultBranch: data.default_branch || 'main',
      license: data.license?.spdx_id || '',
      archived: Boolean(data.archived),
      pushedAt: data.pushed_at || null,
    };
  } catch {
    return item;
  }
}

export async function fetchTrendshiftCandidates(config) {
  const url = config.trendshift?.url || 'https://trendshift.io/';
  const maxCandidates = config.trendshift?.maxCandidates ?? 20;

  const html = await fetchHtml(url);
  const rawRepos = extractReposFromHtml(html).slice(0, maxCandidates);

  // Enrich in small parallel batches to be polite to GitHub API
  const enriched = [];
  const batchSize = 5;
  for (let i = 0; i < rawRepos.length; i += batchSize) {
    const slice = rawRepos.slice(i, i + batchSize);
    const results = await Promise.all(slice.map(enrichRepoFromGitHub));
    enriched.push(...results);
  }

  return enriched.filter((r) => !r.archived);
}
