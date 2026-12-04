// Health rules: turn the latest readings into a list of problems.
// Pure functions (no Cloudflare APIs) so they can be tested with plain Node.

export const LIMITS = {
  agentSilentSec: 180,      // Linode has not reported for 3 minutes
  bcSlowMs: 2000,           // BasketballConnect slower than 2 s ...
  bcSlowRuns: 3,            // ... three checks in a row
  bcDownRuns: 2,            // two failed checks in a row
  siteDownRuns: 2,
  gameStaleSec: 180,        // a live game's fouls file not updated for 3 minutes (scraper loops every 45 s, 3 games at a time)
  gameStaleMaxSec: 4 * 3600,// the scraper's own 4-hour stale-game rule takes over after this
  diskPct: 85,
  memPct: 92,
  chromiumMb: 700,          // the scraper's cap is 800 MB
  scraperErrors10m: 10,
  certDays: 14,
  homelabChromiumMb: 2600,  // the dev scraper's unit allows 3 GB (carnival)
};

// Sites and feeds checked from Cloudflare. tier: 'prod' alerts loudly, 'dev' quietly, 'carnival'
// quietly except on carnival days (urgentDays) when the public carnival site depends on the homelab.
// every: minutes between checks (1 = every minute). expect: text the body must contain.
// anyStatus: anything under 500 counts as up (the fouls feeds have no home page, so / is a 404).
export const SITES = {
  'Lions Live': { url: 'https://lions.adamforb.es/', tier: 'prod' },
  'Settlers Live': { url: 'https://settlers.adamforb.es/', tier: 'prod' },
  // The Linode scraper and push alerts read these since the 4 Dec move to Cloudflare Pages.
  'Lions config': { url: 'https://lions.adamforb.es/config.js', tier: 'prod', every: 5, expect: 'foulsBase' },
  'Settlers config': { url: 'https://settlers.adamforb.es/config.js', tier: 'prod', every: 5, expect: 'foulsBase' },
  'Hoops Live': { url: 'https://hoops.adamforb.es/', tier: 'prod' },
  'Panthers Live': { url: 'https://panthers.adamforb.es/', tier: 'prod', every: 5 },
  'Hoops portal': { url: 'https://portal.adamforb.es/api/public/clubs', tier: 'prod', body: true },
  'Live fouls feed': { url: 'https://fouls.adamforb.es/events/settlers.json', tier: 'prod', body: true },
  'Lions dev': { url: 'https://lions-dev.adamforb.es/', tier: 'dev', every: 5 },
  'Settlers dev': { url: 'https://settlers-dev.adamforb.es/', tier: 'dev', every: 5 },
  'Carnival site': { url: 'https://carnival-dev.adamforb.es/', tier: 'carnival', every: 5 },
  'Dev fouls feed': { url: 'https://devfouls.adamforb.es/', tier: 'carnival', every: 5, anyStatus: true },
};

// Adelaide dates (inclusive) when homelab and carnival problems alert loudly.
// Woodville St Clair Christmas Carnival 10-13 Dec 2026, plus a day either side.
// Override with the Worker var URGENT_DAYS, e.g. "2026-12-09..2026-12-14,2027-01-08..2027-01-10".
export const URGENT_DAYS = '2026-12-09..2026-12-14';

export function adelaideDate(ms) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Australia/Adelaide', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
}
export function isUrgent(now, spec = URGENT_DAYS) {
  const d = adelaideDate(now);
  return String(spec || '').split(',').map((x) => x.trim()).filter(Boolean).some((r) => {
    const [a, b] = r.split('..').map((x) => x.trim());
    return d >= a && d <= (b || a);
  });
}
// Carnival tier is checked every minute on urgent days.
export function checkEvery(site, urgent) {
  return site.tier === 'carnival' && urgent ? 1 : site.every || 1;
}

// The fields the sites rely on in BasketballConnect's matches response.
export const MATCH_FIELDS = ['id', 'startTime', 'team1', 'team2', 'team1Score', 'team2Score', 'matchStatus', 'venueCourt', 'divisionId'];
export const ROUND_FIELDS = ['id', 'name', 'matches'];

export function missingFields(obj, fields) {
  if (!obj || typeof obj !== 'object') return fields.slice();
  return fields.filter((f) => !(f in obj));
}

// Problems are { k, level: 'warn'|'bad', title, detail }.
// `s` = { now, agent: {ts, data} | null, homelab: {ts, data} | null, checks: { name: [latest..older results] }, schema, urgentDays }
// A problem with quiet: true is sent to the phone without sound.
export function evaluate(s) {
  const out = [];
  const now = s.now;
  const add = (k, level, title, detail, quiet) => out.push(Object.assign({ k, level, title, detail: detail || '' }, quiet ? { quiet: true } : {}));

  // Linode heartbeat
  if (!s.agent) add('agent_silent', 'bad', 'Linode has never reported', 'Install the ops agent on the Linode.');
  else {
    const age = Math.round((now - s.agent.ts) / 1000);
    if (age > LIMITS.agentSilentSec) add('agent_silent', 'bad', 'Linode has gone quiet', 'No report for ' + fmtAge(age) + '. The server, its network or the agent may be down.');
  }

  // BasketballConnect
  const bc = s.checks.bc_api || [];
  if (bc.length >= LIMITS.bcDownRuns && bc.slice(0, LIMITS.bcDownRuns).every((r) => !r.ok)) {
    add('bc_down', 'bad', 'BasketballConnect is not answering', bc[0].error || ('HTTP ' + bc[0].status));
  } else if (bc.length >= LIMITS.bcSlowRuns && bc.slice(0, LIMITS.bcSlowRuns).every((r) => r.ok && r.ms > LIMITS.bcSlowMs)) {
    add('bc_slow', 'warn', 'BasketballConnect is slow', (bc[0].ms / 1000).toFixed(1) + ' s per request (normal is under 1 s).');
  }
  const page = s.checks.bc_site || [];
  if (page.length >= LIMITS.bcDownRuns && page.slice(0, LIMITS.bcDownRuns).every((r) => !r.ok)) {
    add('bc_site_down', 'bad', 'BasketballConnect website is down', 'The scraper reads its match pages. ' + (page[0].error || 'HTTP ' + page[0].status));
  }
  if (s.schema && s.schema.missing && s.schema.missing.length) {
    add('bc_schema', 'bad', 'BasketballConnect data has changed', 'Missing: ' + s.schema.missing.join(', ') + '. The sites may show gaps.');
  }

  // Websites
  const urgent = isUrgent(now, s.urgentDays);
  for (const [name, rows] of Object.entries(s.checks)) {
    if (!name.startsWith('site:')) continue;
    if (rows.length >= LIMITS.siteDownRuns && rows.slice(0, LIMITS.siteDownRuns).every((r) => !r.ok && !r.unknown)) {
      const site = SITES[name.slice(5)] || { tier: 'prod' };
      const loud = site.tier === 'prod' || (site.tier === 'carnival' && urgent);
      const why = rows[0].error || ('HTTP ' + rows[0].status);
      add('site_down:' + name.slice(5), loud ? 'bad' : 'warn', name.slice(5) + ' is down', why, !loud);
    }
  }

  // Linode: everything below needs a fresh report
  const d = s.agent && (now - s.agent.ts) / 1000 <= LIMITS.agentSilentSec ? s.agent.data : null;
  if (d) hostRules(add, d, now, { prefix: '', label: 'Linode', chromiumMb: LIMITS.chromiumMb, chromiumCap: '800 MB', games: true, quiet: false });

  // Homelab (dev VM): the dev scraper behind devfouls.adamforb.es, which the carnival site reads.
  // Not installed yet = nothing to say. Quiet alerts except on carnival days.
  const h = s.homelab;
  if (h) {
    const quiet = !urgent;
    const age = Math.round((now - h.ts) / 1000);
    if (age > LIMITS.agentSilentSec) add('homelab:agent_silent', urgent ? 'bad' : 'warn', 'Homelab has gone quiet', 'No report for ' + fmtAge(age) + '. The dev VM, its network or the agent may be down.', quiet);
    else hostRules(add, h.data, now, { prefix: 'homelab:', label: 'Homelab', chromiumMb: LIMITS.homelabChromiumMb, chromiumCap: '3 GB', games: false, quiet, levelCap: urgent ? null : 'warn' });
  }
  return out;
}

// Health of one server running the scraper (Linode or homelab). `o.prefix` keeps the Linode's
// alert keys as they were; `o.quiet` sends the ntfy alert without sound.
function hostRules(add0, d, now, o) {
  const name = o.label;
  const add = (k, level, title, detail) => add0(o.prefix + k, o.levelCap === 'warn' ? 'warn' : level, o.prefix && !title.startsWith(name) ? name + ': ' + title : title, detail, o.quiet);
  if (d.disk && d.disk.pct >= LIMITS.diskPct) add('disk', 'warn', name + ' disk is ' + d.disk.pct + '% full', fmtBytes(d.disk.free) + ' free.');
  if (d.mem && d.mem.pct >= LIMITS.memPct) add('mem', 'warn', name + ' memory is ' + d.mem.pct + '% used', 'Chromium ' + (d.chromiumMb || 0) + ' MB.');
  if (d.chromiumMb >= o.chromiumMb) add('chromium', 'warn', 'Chromium is using ' + d.chromiumMb + ' MB', 'The scraper restarts at ' + o.chromiumCap + '.');
  for (const sv of d.services || []) {
    if (sv.active !== 'active') add('svc:' + sv.unit, 'bad', sv.unit + ' is ' + (sv.active || 'missing'), sv.sub || '');
    else if (sv.restarts10m >= 3) add('svc_flap:' + sv.unit, 'warn', sv.unit + ' keeps restarting', sv.restarts10m + ' restarts in 10 minutes.');
  }
  const scraper = (d.services || []).find((x) => x.unit === 'foul-scraper.service');
  if (scraper && scraper.active === 'active' && d.logs && !d.logs.scraperLastLoop && scraper.since && now - scraper.since > 15 * 60000 && !scraperAsleep(now, d.logs, scraper.since)) {
    add('scraper_stalled', 'warn', 'Foul scraper has gone quiet', 'Running, but no "matches list" log line for 10 minutes. It may be stuck.');
  }
  if (d.logs && d.logs.noEvents15m > 0) add('scraper_no_events', 'bad', "Scraper can't read BasketballConnect's action log", 'Games have a score but the scraper found no events, so fouls have stopped updating. BC has probably changed its page. ' + (d.logs.noEventsLatest || ''));
  if (d.logs && d.logs.errors10m >= LIMITS.scraperErrors10m) add('scraper_errors', 'warn', 'Scraper is logging errors', d.logs.errors10m + ' in the last 10 minutes. Latest: ' + ((d.logs.recent || [])[0] || ''));
  // The homelab scrapes carnival games only while someone is watching, so an unwatched game going
  // stale there is normal: only the Linode gets this rule.
  if (o.games) for (const g of (d.games || [])) {
    if (!g.live) continue;
    const age = g.updatedAt ? (now - Date.parse(g.updatedAt)) / 1000 : Infinity;
    if (age > LIMITS.gameStaleSec && age < LIMITS.gameStaleMaxSec) add('game_stale:' + g.id, 'warn', 'Fouls not updating for ' + gameName(g), 'Last update ' + fmtAge(Math.round(age)) + ' ago.');
  }
  for (const c of (d.certs || [])) {
    if (c.error) continue;
    const days = Math.floor((Date.parse(c.validTo) - now) / 86400000);
    if (days < LIMITS.certDays) add('cert:' + c.host, days < 3 ? 'bad' : 'warn', 'Certificate for ' + c.host + ' expires in ' + days + ' days', 'It should renew on its own; check it has.');
  }
  if (d.os && d.os.rebootRequired) add('reboot', 'warn', name + ' needs a reboot', 'Security updates are waiting for one. Pick a time with no games.');
}

// The scraper sleeps overnight (10pm-6am Adelaide, but only once no game is live) and
// logs nothing while asleep. Newer agents report when it went to sleep
// (logs.scraperSleepingSince, null when awake); older ones don't, so fall back to the clock.
export function scraperAsleep(now, logs, since) {
  if (logs && 'scraperSleepingSince' in logs) {
    const t = logs.scraperSleepingSince;
    return !!t && (!since || t >= since) && now - t < 9 * 3600000;
  }
  const parts = new Intl.DateTimeFormat('en-AU', { timeZone: 'Australia/Adelaide', hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).formatToParts(new Date(now));
  const get = (t) => Number((parts.find((x) => x.type === t) || {}).value);
  const mins = get('hour') * 60 + get('minute');
  return mins >= 22 * 60 || mins < 6 * 60 + 15;
}

export function overall(problems) {
  if (problems.some((p) => p.level === 'bad')) return 'bad';
  if (problems.length) return 'warn';
  return 'ok';
}

export function gameName(g) {
  if (g.team1 && g.team2) return g.team1 + ' v ' + g.team2;
  return 'game ' + g.id;
}
export function fmtAge(sec) {
  if (sec < 90) return sec + ' s';
  if (sec < 5400) return Math.round(sec / 60) + ' min';
  if (sec < 172800) return Math.round(sec / 3600) + ' h';
  return Math.round(sec / 86400) + ' days';
}
export function fmtBytes(b) {
  if (!b && b !== 0) return '?';
  const u = ['B', 'KB', 'MB', 'GB', 'TB']; let i = 0;
  while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
  return b.toFixed(i >= 3 ? 1 : 0) + ' ' + u[i];
}
