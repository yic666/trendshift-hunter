import { collectAllRawAccounts, readMagpieGatewayUrl } from './providers/index.mjs';

export { readMagpieGatewayUrl };

function classifyWindow(win) {
  const name = (win.name || '').toLowerCase();
  const secs = Number(win.resetSecs || 0);
  if (name.includes('month') || secs >= 2000000) return 'monthly';
  if (name.includes('7 day') || name.includes('week') || secs >= 500000) return 'weekly';
  if (name.includes('5 hour') || (secs > 0 && secs <= 36000)) return 'short';
  return 'other';
}

function evaluateAccountWindows(acc, { excluded, allowed, rules, hardStop, now }) {
  const provider = acc.provider.toLowerCase();
  const isExcluded = excluded.has(provider) || (allowed.size > 0 && !allowed.has(provider));

  let hardBlocked = false;
  const parsedWindows = (acc.windows || []).map((w) => {
    const kind = w.kind || classifyWindow(w);
    const used = Number(w.used ?? 0);
    const resetsAtDate = w.resetsAt ? new Date(w.resetsAt) : null;
    const hoursLeft =
      resetsAtDate && !Number.isNaN(resetsAtDate.getTime())
        ? (resetsAtDate.getTime() - now.getTime()) / 3600000
        : null;
    if (hoursLeft !== null && hoursLeft > 0 && used >= hardStop) {
      hardBlocked = true;
    }
    return {
      name: w.name,
      pool: w.pool || '',
      kind,
      used,
      remaining: Math.max(0, Number((100 - used).toFixed(1))),
      resetsAt: w.resetsAt || null,
      hoursLeft: hoursLeft !== null ? Number(hoursLeft.toFixed(2)) : null,
    };
  });

  const accountSummary = {
    key: acc.key,
    provider,
    plan: acc.plan || '',
    readAt: acc.readAt || null,
    backend: acc.backend || 'magpie',
    direct: Boolean(acc.direct || acc.backend !== 'magpie'),
    excluded: isExcluded,
    hardBlocked,
    windows: parsedWindows,
  };

  const triggers = [];
  if (!isExcluded && !hardBlocked) {
    for (const w of parsedWindows) {
      if (w.hoursLeft === null || w.hoursLeft <= 0) continue;

      let shouldTrigger = false;
      let reason = '';

      if (w.kind === 'weekly') {
        const maxHrs = rules.weeklyTriggerHoursBeforeReset ?? 24;
        const maxUsed = rules.weeklyMaxUsedPercent ?? 70;
        if (w.hoursLeft <= maxHrs && w.used <= maxUsed) {
          shouldTrigger = true;
          reason = `7天窗口仅剩 ${w.hoursLeft}h 重置，当前仅用 ${w.used}%（剩余 ${w.remaining}%）`;
        }
      } else if (w.kind === 'monthly') {
        const maxHrs = rules.monthlyTriggerHoursBeforeReset ?? 72;
        const maxUsed = rules.monthlyMaxUsedPercent ?? 80;
        if (w.hoursLeft <= maxHrs && w.used <= maxUsed) {
          shouldTrigger = true;
          reason = `月度窗口仅剩 ${w.hoursLeft}h 重置，当前仅用 ${w.used}%（剩余 ${w.remaining}%）`;
        }
      }

      if (shouldTrigger) {
        const urgency = Number((w.remaining / Math.max(w.hoursLeft, 0.5)).toFixed(2));
        triggers.push({
          key: acc.key,
          provider,
          backend: acc.backend || 'magpie',
          direct: Boolean(acc.direct || acc.backend !== 'magpie'),
          windowName: w.name,
          kind: w.kind,
          used: w.used,
          remaining: w.remaining,
          hoursLeft: w.hoursLeft,
          resetsAt: w.resetsAt,
          urgency,
          reason,
        });
      }
    }
  }

  return { accountSummary, triggers };
}

export function evaluateQuotas(config, now = new Date(), { agyCacheTtlMs = 0 } = {}) {
  const excluded = new Set((config.excludedProviders || []).map((s) => s.toLowerCase()));
  const allowed = new Set((config.allowedProviders || []).map((s) => s.toLowerCase()));
  const rules = config.quotaRules || {};
  const hardStop = rules.hardStopUsedPercent ?? 80;

  const { accounts: rawAccounts, agyError, magpieActive, gatewayUrl } = collectAllRawAccounts(config, {
    agyCacheTtlMs,
  });

  const accounts = [];
  const triggers = [];

  for (const acc of rawAccounts) {
    const { accountSummary, triggers: t } = evaluateAccountWindows(acc, {
      excluded,
      allowed,
      rules,
      hardStop,
      now,
    });
    accounts.push(accountSummary);
    triggers.push(...t);
  }

  triggers.sort((a, b) => b.urgency - a.urgency);

  return {
    now: now.toISOString(),
    magpieActive,
    gatewayUrl,
    accounts,
    triggers,
    agyError,
  };
}
