import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, overall } from '../src/rules.js';

const now = Date.parse('2026-11-28T00:12:00Z');
const okCheck = (ms = 500) => ({ ok: true, status: 200, ms });
const agent = (over = {}) => ({ ts: now - 30000, data: Object.assign({
  cpu: 20, mem: { pct: 50 }, disk: { pct: 59, free: 1e10 }, chromiumMb: 200,
  services: [{ unit: 'foul-scraper.service', active: 'active', restarts10m: 0, since: now - 86400000 }],
  logs: { errors10m: 0, scraperLastLoop: now - 60000 }, games: [], certs: [], os: {},
}, over) });
const base = (o = {}) => Object.assign({ now, agent: agent(), checks: { bc_api: [okCheck(), okCheck(), okCheck()], 'site:Lions Live': [okCheck(), okCheck()] }, schema: { ok: true, missing: [] } }, o);

test('all good', () => { assert.deepEqual(evaluate(base()), []); assert.equal(overall([]), 'ok'); });

test('Linode silent after 3 minutes', () => {
  const p = evaluate(base({ agent: { ts: now - 200000, data: agent().data } }));
  assert.deepEqual(p.map((x) => x.k), ['agent_silent']);
  assert.equal(overall(p), 'bad');
});

test('BC slow only after 3 slow checks', () => {
  assert.equal(evaluate(base({ checks: { bc_api: [okCheck(2500), okCheck(2500), okCheck(400)] } })).length, 0);
  assert.equal(evaluate(base({ checks: { bc_api: [okCheck(2500), okCheck(2600), okCheck(2400)] } }))[0].k, 'bc_slow');
});

test('BC down after 2 failures', () => {
  const bad = { ok: false, status: 502, ms: 100 };
  assert.equal(evaluate(base({ checks: { bc_api: [bad, bad] } }))[0].k, 'bc_down');
});

test('schema change', () => {
  assert.equal(evaluate(base({ schema: { ok: false, missing: ['match.matchStatus'] } }))[0].k, 'bc_schema');
});

test('site down needs 2 failures and ignores 1042 unknowns', () => {
  const bad = { ok: false, status: 0, error: 'Timed out' };
  assert.equal(evaluate(base({ checks: { 'site:Lions Live': [bad, okCheck()] } })).length, 0);
  assert.equal(evaluate(base({ checks: { 'site:Lions Live': [bad, bad] } }))[0].k, 'site_down:Lions Live');
  const unk = { ok: false, status: 403, unknown: true };
  assert.equal(evaluate(base({ checks: { 'site:Hoops Live': [unk, unk] } })).length, 0);
});

test('live game stale, but not past the 4-hour rule, and finals ignored', () => {
  const games = [
    { id: 1, live: true, updatedAt: new Date(now - 300000).toISOString() },
    { id: 2, live: true, updatedAt: new Date(now - 30000).toISOString() },
    { id: 3, live: true, updatedAt: new Date(now - 5 * 3600000).toISOString() },
    { id: 4, live: false, updatedAt: new Date(now - 300000).toISOString() },
  ];
  assert.deepEqual(evaluate(base({ agent: agent({ games }) })).map((x) => x.k), ['game_stale:1']);
});

test('service down, disk, reboot, cert', () => {
  const p = evaluate(base({ agent: agent({
    services: [{ unit: 'push-alerts.service', active: 'failed', sub: 'failed', restarts10m: 0 }],
    disk: { pct: 90, free: 1e9 }, os: { rebootRequired: true },
    certs: [{ host: 'fouls.adamforb.es', validTo: new Date(now + 5 * 86400000).toISOString() }],
  }) })).map((x) => x.k).sort();
  assert.deepEqual(p, ['cert:fouls.adamforb.es', 'disk', 'reboot', 'svc:push-alerts.service']);
});

test('scraper stalled when running but no loop logged', () => {
  const p = evaluate(base({ agent: agent({ logs: { errors10m: 0, scraperLastLoop: null } }) }));
  assert.deepEqual(p.map((x) => x.k), ['scraper_stalled']);
});

test('no Linode checks on stale agent data', () => {
  const p = evaluate(base({ agent: { ts: now - 600000, data: agent({ disk: { pct: 99 } }).data } }));
  assert.deepEqual(p.map((x) => x.k), ['agent_silent']);
});

test('scraper quiet is fine during overnight quiet hours', () => {
  const at = (iso) => evaluate(base({ now: Date.parse(iso), agent: { ts: Date.parse(iso) - 30000, data: agent({ logs: { errors10m: 0, scraperLastLoop: null } }).data } })).map((x) => x.k);
  assert.deepEqual(at('2026-11-28T17:34:00Z'), []);                 // 4:04am Adelaide (the false alarm)
  assert.deepEqual(at('2026-11-28T11:31:00Z'), []);                 // 10:01pm
  assert.deepEqual(at('2026-11-28T19:44:00Z'), []);                 // 6:14am, still waking
  assert.deepEqual(at('2026-11-28T19:46:00Z'), ['scraper_stalled']); // 6:16am
  assert.deepEqual(at('2026-11-28T11:29:00Z'), ['scraper_stalled']); // 9:59pm
});

test('scraper quiet uses the sleep line when the agent reports it', () => {
  const t = Date.parse('2026-11-28T13:00:00Z'); // 11:30pm Adelaide
  const run = (logs) => evaluate(base({ now: t, agent: { ts: t - 30000, data: agent({ logs }).data } })).map((x) => x.k);
  assert.deepEqual(run({ errors10m: 0, scraperLastLoop: null, scraperSleepingSince: t - 3600000 }), []);
  // awake past 10pm for a late game, then stuck: alert even in the night window
  assert.deepEqual(run({ errors10m: 0, scraperLastLoop: null, scraperSleepingSince: null }), ['scraper_stalled']);
  // a sleep line from before the last restart doesn't count
  assert.deepEqual(evaluate(base({ now: t, agent: { ts: t - 30000, data: agent({ logs: { errors10m: 0, scraperLastLoop: null, scraperSleepingSince: t - 3 * 86400000 } }).data } })).map((x) => x.k), ['scraper_stalled']);
});

test('scraper finds no action-log events', () => {
  const logs = { errors10m: 0, scraperLastLoop: now - 60000, noEvents15m: 2, noEventsLatest: '[warn] match 1 NO EVENTS FOUND but score=9:21' };
  const p = evaluate(base({ agent: agent({ logs }) }));
  assert.deepEqual(p.map((x) => x.k), ['scraper_no_events']);
  assert.equal(overall(p), 'bad');
  assert.equal(evaluate(base({ agent: agent({ logs: Object.assign({}, logs, { noEvents15m: 0 }) }) })).length, 0);
});

// ---------- 4 Dec 2026: dev sites, config.js, homelab ----------
import { isUrgent, checkEvery, SITES } from '../src/rules.js';
const bad = { ok: false, status: 530, ms: 100 };

test('urgent days are Adelaide dates', () => {
  assert.equal(isUrgent(Date.parse('2026-12-08T13:29:00Z')), false); // 11:59pm 8 Dec Adelaide
  assert.equal(isUrgent(Date.parse('2026-12-08T13:31:00Z')), true);  // 12:01am 9 Dec
  assert.equal(isUrgent(Date.parse('2026-12-14T13:29:00Z')), true);  // 11:59pm 14 Dec
  assert.equal(isUrgent(Date.parse('2026-12-14T13:31:00Z')), false);
  assert.equal(isUrgent(Date.parse('2027-01-09T02:00:00Z'), '2027-01-08..2027-01-10, 2027-02-01'), true);
  assert.equal(isUrgent(Date.parse('2027-02-01T02:00:00Z'), '2027-01-08..2027-01-10, 2027-02-01'), true);
});

test('carnival checks every minute only on urgent days', () => {
  assert.equal(checkEvery(SITES['Dev fouls feed'], false), 5);
  assert.equal(checkEvery(SITES['Dev fouls feed'], true), 1);
  assert.equal(checkEvery(SITES['Lions dev'], true), 5);
  assert.equal(checkEvery(SITES['Lions Live'], false), 1);
});

test('dev site down is a quiet warning; carnival is loud on carnival days', () => {
  const p = evaluate(base({ checks: { 'site:Lions dev': [bad, bad], 'site:Dev fouls feed': [bad, bad] } }));
  assert.deepEqual(p.map((x) => [x.k, x.level, !!x.quiet]), [['site_down:Lions dev', 'warn', true], ['site_down:Dev fouls feed', 'warn', true]]);
  const t = Date.parse('2026-12-12T00:00:00Z');
  const q = evaluate(base({ now: t, agent: { ts: t - 30000, data: agent().data }, checks: { 'site:Lions dev': [bad, bad], 'site:Dev fouls feed': [bad, bad] } }));
  assert.deepEqual(q.map((x) => [x.k, x.level, !!x.quiet]), [['site_down:Lions dev', 'warn', true], ['site_down:Dev fouls feed', 'bad', false]]);
  // prod config.js is loud
  assert.deepEqual(evaluate(base({ checks: { 'site:Lions config': [bad, bad] } })).map((x) => [x.level, !!x.quiet]), [['bad', false]]);
});

const homelab = (over = {}, ts = now - 30000) => ({ ts, data: agent(over).data });

test('homelab not installed says nothing; healthy homelab says nothing', () => {
  assert.deepEqual(evaluate(base({ homelab: null })), []);
  assert.deepEqual(evaluate(base({ homelab: homelab() })), []);
});

test('homelab silent: quiet warning, loud on carnival days', () => {
  const p = evaluate(base({ homelab: homelab({}, now - 600000) }));
  assert.deepEqual(p.map((x) => [x.k, x.level, !!x.quiet]), [['homelab:agent_silent', 'warn', true]]);
  const t = Date.parse('2026-12-11T09:00:00Z');
  const q = evaluate(base({ now: t, agent: { ts: t - 30000, data: agent().data }, homelab: { ts: t - 600000, data: agent().data } }));
  assert.deepEqual(q.map((x) => [x.k, x.level, !!x.quiet]), [['homelab:agent_silent', 'bad', false]]);
});

test('homelab problems get their own keys and titles, Linode keys unchanged', () => {
  const sick = { services: [{ unit: 'cloudflared.service', active: 'failed', sub: 'failed' }], disk: { pct: 90, free: 1e9 }, chromiumMb: 900 };
  const p = evaluate(base({ agent: agent({ chromiumMb: 900 }), homelab: homelab(sick) }));
  assert.deepEqual(p.map((x) => x.k).sort(), ['chromium', 'homelab:disk', 'homelab:svc:cloudflared.service']);
  const svc = p.find((x) => x.k === 'homelab:svc:cloudflared.service');
  assert.equal(svc.title, 'Homelab: cloudflared.service is failed');
  assert.equal(svc.level, 'warn'); // capped outside carnival days
  assert.equal(p.find((x) => x.k === 'homelab:disk').title, 'Homelab disk is 90% full');
  assert.equal(p.find((x) => x.k === 'chromium').quiet, undefined);
});

test('homelab: unwatched carnival games going stale is normal', () => {
  const games = [{ id: 9, live: true, updatedAt: new Date(now - 900000).toISOString() }];
  assert.deepEqual(evaluate(base({ homelab: homelab({ games }) })), []);
});
