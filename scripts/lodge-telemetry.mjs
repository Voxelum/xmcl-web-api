// Offline only: node scripts/lodge-telemetry.mjs < sanitized.json
// {host, sampled, truncated, limit?, events:[{kind:'entry'|'upstream',
// url, method, status?, requestId?, spanId?, eventId?}]}. Use pseudonymous IDs.
// Project ONLY the current row's own HTTP fields; never inherit trace context.
// entry = worker fetch invocation; upstream = outbound HTTP span.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

function route(path) {
  if (/^\/v1\/webhooks\/waffo\/?$/.test(path)) return 'waffoWebhook';
  if (/^\/v1\/public\/dedicated-funding\/[^/]+\/orders\/?$/.test(path)) return 'fundingOrder';
  if (/^\/v1\/billing\/waffo\/dedicated\/starter-pack\/?$/.test(path)) return 'starterPack';
  if (/^\/v1\/dedicated-rental(?:\/|$)/.test(path)) return 'dedicated';
  if (/^\/v1\/billing\/waffo\/together-home\/checkout\/?$/.test(path)) return 'checkout';
  if (/^\/v1\/billing(?:\/|$)/.test(path)) return 'billing';
}

export function summarize({ host, sampled, truncated, limit, events }) {
  if (!host || !Array.isArray(events)) throw Error('Invalid input');
  const report = {
    observedOnly: true, sampled: typeof sampled === 'boolean' ? sampled : null,
    truncated: limit > 0 && events.length >= limit ? 'possible' : null,
    rows: events.length, excluded: 0, duplicates: 0, unidentified: 0, conflicts: 0,
    entry: {}, upstream: {}, checkoutPostAttempts: 0, conversions: null,
  };
  if (truncated === true || (truncated === false && !report.truncated)) report.truncated = truncated;
  const seen = new Map();
  for (const row of events) {
    const { kind, method, status, requestId, spanId, eventId } = row ?? {};
    let url;
    try { url = new URL(row.url); } catch { report.excluded++; continue; }
    const group = route(url.pathname);
    if (!group || !['entry', 'upstream'].includes(kind) || url.protocol !== 'https:' ||
        (kind === 'entry' && url.host !== host) || !/^(GET|POST|PUT|PATCH|DELETE|OPTIONS|HEAD)$/.test(method)) {
      report.excluded++; continue;
    }
    const code = /^[1-5]\d\d$/.test(String(status)) ? String(status) : 'unknown';
    const id = kind === 'entry' ? requestId : spanId;
    const key = id ? JSON.stringify([kind, requestId, id]) : eventId ? JSON.stringify([kind, eventId]) : Symbol();
    if (!id && !eventId) report.unidentified++;
    const previous = seen.get(key);
    if (!previous) {
      seen.set(key, { kind, group, method, code, path: url.pathname });
      continue;
    }
    report.duplicates++;
    if (previous.conflict) continue;
    if (previous.path !== url.pathname || previous.method !== method ||
        (previous.code !== 'unknown' && code !== 'unknown' && previous.code !== code)) {
      previous.conflict = true;
      report.conflicts++;
    } else if (code !== 'unknown') previous.code = code;
  }
  for (const { kind, group, method, code, conflict } of seen.values()) {
    if (conflict) continue;
    const bucket = report[kind][`${method} ${group}`] ??= { total: 0, statuses: {} };
    bucket.total++;
    bucket.statuses[code] = (bucket.statuses[code] ?? 0) + 1;
    if (kind === 'entry' && group === 'checkout' && method === 'POST') report.checkoutPostAttempts++;
  }
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { console.log(JSON.stringify(summarize(JSON.parse(readFileSync(0, 'utf8'))), null, 2)); }
  catch { console.error('Invalid sanitized telemetry JSON'); process.exitCode = 1; }
}
