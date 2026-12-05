/* Team stat tracker (Plus): a phone page where a coach or a parent taps team stats live.
   Team totals only, no player names. Coaches unlock with the team's 4-digit PIN; a scorer
   opens the coach's link (game id + key) with no login. Every tap is kept on the phone and
   sent in batches, so poor reception at the venue does not lose anything. */
(function () {
  'use strict';
  const app = document.getElementById('app');
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* private mode: still works for this visit */ } },
    del(k) { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } }
  };
  const COLOURS = ['#C53030', '#2F855A', '#2B6CB0', '#6B46C1'];
  const QNAME = (q) => (q <= 4 ? 'Q' + q : q === 5 ? 'OT' : 'OT' + (q - 4));
  let CAT = null;          // metric catalogue from the server
  let CLUBS = null;        // club branding
  let timer = null;        // sync loop for the scoring screen
  let view = '';           // current route, so stale async renders are dropped

  /* ---------- helpers ---------- */
  function rid() { const a = new Uint8Array(8); crypto.getRandomValues(a); return [...a].map((x) => x.toString(16).padStart(2, '0')).join(''); }
  function toast(msg) { const t = document.createElement('div'); t.className = 'toast'; t.textContent = msg; document.body.appendChild(t); setTimeout(() => t.remove(), 2200); }
  const nextKey = (club, team) => 'trk.next.' + club + '|' + team;
  function nextGame(club, team) {
    try { const n = JSON.parse(sessionStorage.getItem(nextKey(club, team)) || 'null'); const today = new Date(Date.now() + 10.5 * 3600e3).toISOString().slice(0, 10); return n && n.opp && (!n.d || n.d >= today) ? n : null; } catch (e) { return null; }
  }
  // Where the coach came from on the club site, so the PIN and team screens can link back to it.
  const backKey = (club, team) => 'trk.back.' + club + '|' + team;
  const safeUrl = (u) => { try { const x = new URL(u); return /^https?:$/.test(x.protocol) ? x.href : null; } catch (e) { return null; } };
  function siteBack(club, team) {
    const u = store.get(backKey(club, team));
    if (u) return [u, 'Team page'];
    // Older links carry no back address: step back in this tab if we came from somewhere.
    if (document.referrer && history.length > 1) return ['javascript:history.back()', 'Back'];
    // Opened from the home-screen icon with nothing saved yet: on a club's own domain
    // (e.g. lions.adamforb.es/track/) the club site is the root of the same site.
    if (!/^portal\./.test(location.hostname)) return [location.origin + '/', 'Club site'];
    return null;
  }
  /* ---------- past games from BasketballConnect (for recording from video) ---------- */
  // The club site's Coach button sends the team's BasketballConnect team and competition ids. They are kept
  // on the phone, so the tracker can list the team's played games even when opened from the home screen.
  const BC_API = 'https://api-basketball.squadi.com';
  const srcKey = (club, team) => 'trk.src.' + club + '|' + team;
  const oppName = (n) => String(n || '').trim().replace(/\s+/g, ' ').replace(/^(U\d+|S|R)[BGMW]\s+/, '');
  async function pastGames(club, team) {
    const src = store.get(srcKey(club, team));
    if (!src || !src.tid || !src.c) return null;
    const ck = 'trk.past.' + club + '|' + team;
    try { const c = JSON.parse(sessionStorage.getItem(ck) || 'null'); if (c && c.at > Date.now() - 5 * 60e3 && c.tid === src.tid) return c.games; } catch (e) { /* refetch */ }
    const res = await fetch(BC_API + '/livescores/round/matches?competitionId=' + encodeURIComponent(src.c) + '&divisionId=&teamIds=[' + encodeURIComponent(src.tid) + ']&ignoreStatuses=[1]', { cache: 'no-store' });
    if (!res.ok) throw new Error('BasketballConnect didn\'t respond (' + res.status + '). Try again in a minute.');
    const j = await res.json();
    const games = [];
    (j.rounds || []).forEach((rd) => (rd.matches || []).forEach((m) => {
      const home = m.team1 && m.team1.id === src.tid, us = home ? m.team1 : m.team2, them = home ? m.team2 : m.team1;
      if (!us || us.id !== src.tid || !them || /^bye$/i.test((them.name || '').trim())) return;
      if (String(m.matchStatus || '').toUpperCase() !== 'ENDED') return;              // played and finalised only
      const su = home ? m.team1Score : m.team2Score, st = home ? m.team2Score : m.team1Score;
      if (!(su || 0) && !(st || 0)) return;                                           // abandoned / forfeit, no result
      const d = new Date(m.startTime);
      if (!(d < new Date())) return;
      games.push({ m: m.id, opp: oppName(them.name), d: new Date(d.getTime() + 10.5 * 3600e3).toISOString().slice(0, 10), r: rd.name || '', home, us: su || 0, them: st || 0, t: d.getTime() });
    }));
    games.sort((a, b) => b.t - a.t);
    try { sessionStorage.setItem(ck, JSON.stringify({ at: Date.now(), tid: src.tid, games })); } catch (e) { /* fine */ }
    return games;
  }
  // Which tracker game (if any) belongs to a BasketballConnect game. Older games have no match id: same day counts.
  function trackedFor(pg, games) {
    return games.find((g) => g.matchId === pg.m) || games.find((g) => !g.matchId && g.date === pg.d) || null;
  }
  const resultText = (us, them, long) => (us > them ? (long ? 'Won ' : 'W ') : us < them ? (long ? 'Lost ' : 'L ') : (long ? 'Drew ' : 'D ')) + us + '-' + them;
  const partDone = (g) => g.mode === 'video' && g.status === 'live';
  const tokKey = (club, team) => 'trk.tok.' + club + '|' + team;
  function token(club, team) { const t = store.get(tokKey(club, team)); return t && t.expires > Date.now() ? t.token : null; }
  async function api(path, opts) {
    opts = opts || {};
    const headers = { 'Content-Type': 'application/json' };
    if (opts.token) headers.Authorization = 'Bearer ' + opts.token;
    if (opts.key) headers['X-Scorer-Key'] = opts.key;
    const res = await fetch('/api/tracker' + path, { method: opts.method || 'GET', headers, body: opts.body ? JSON.stringify(opts.body) : undefined, cache: 'no-store' });
    const j = await res.json().catch(() => ({}));
    if (!res.ok) { const e = new Error(j.error || 'Something went wrong (' + res.status + ')'); e.status = res.status; throw e; }
    return j;
  }
  async function catalogue() {
    if (CAT) return CAT;
    CAT = await api('/metrics');
    CAT.byId = Object.fromEntries(CAT.metrics.map((m) => [m.id, m]));
    return CAT;
  }
  async function brand(slug) {
    if (!CLUBS) { try { CLUBS = (await fetch('/api/public/clubs').then((r) => r.json())).clubs || []; } catch (e) { CLUBS = []; } }
    const c = CLUBS.find((x) => x.slug === slug);
    if (c && c.colours) {
      const r = document.documentElement.style;
      r.setProperty('--p', c.colours.primary); r.setProperty('--d', c.colours.dark); r.setProperty('--a', c.colours.accent);
      document.querySelector('meta[name=theme-color]').setAttribute('content', c.colours.dark);
    }
    return c || { slug, short: slug, name: slug };
  }
  function header(back, title, sub, extra) {
    return '<header class="hd"><div class="top">' + (back ? '<a class="back-btn" href="' + esc(back[0]) + '"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg>' + esc(back[1]) + '</a>' : '<span>Team stat tracker</span>') + '<span class="plus">PLUS</span></div>' +
      '<h1>' + esc(title) + '</h1>' + (sub ? '<div class="s">' + esc(sub) + '</div>' : '') + (extra || '') + '</header>';
  }
  const fmtDay = (d) => { try { return new Date(d + 'T00:00:00').toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short' }); } catch (e) { return d; } };
  const teamHref = (club, team) => '#/t/' + encodeURIComponent(club) + '/' + encodeURIComponent(team);

  /* ---------- goals ---------- */
  function sumTotals(perQ) { // { q: { val: n } } -> { '+': n, made: n, missed: n }
    const out = { '+': 0, made: 0, missed: 0 };
    Object.values(perQ || {}).forEach((x) => Object.entries(x).forEach(([k, n]) => { out[k] = (out[k] || 0) + n; }));
    return out;
  }
  function measure(def, t) { // t = { '+', made, missed }
    if (def.tap === 'made_missed') { const att = (t.made || 0) + (t.missed || 0); return { n: att, made: t.made || 0, att, pct: att ? Math.round((t.made || 0) / att * 100) : null }; }
    return { n: t['+'] || 0 };
  }
  function goalText(def, goal) {
    if (goal == null || def.goal === 'none') return '';
    return def.goal === 'under' ? 'under ' + goal : def.goal === 'atleast' ? goal + ' or more' : goal + '% made';
  }
  function goalHit(def, goal, v) {
    if (goal == null || def.goal === 'none') return null;
    if (def.goal === 'under') return v.n < goal;
    if (def.goal === 'atleast') return v.n >= goal;
    return v.att ? v.pct >= goal : false;
  }
  function valueText(def, v) { return def.tap === 'made_missed' ? v.made + '/' + v.att + (v.pct != null ? ' · ' + v.pct + '%' : '') : String(v.n); }

  /* ---------- router ---------- */
  async function route() {
    clearInterval(timer); timer = null;
    let raw = location.hash.replace(/^#\/?/, '');
    // Some iPhone hand-offs (a home-screen web app opening this link) arrive with the "?" encoded
    // as %3F, which put the whole query string into the team name. Treat %3F as the query start.
    if (raw.indexOf('?') < 0 && /%3F/i.test(raw)) raw = raw.replace(/%3F/i, '?');
    const qi = raw.indexOf('?');
    let query = qi >= 0 ? raw.slice(qi + 1) : '';
    if (query.indexOf('=') < 0 && /%3D/i.test(query)) { try { query = decodeURIComponent(query); } catch (e) { /* leave it */ } }
    const params = new URLSearchParams(query);
    const dec = (x) => { try { return decodeURIComponent(x); } catch (e) { return x; } };
    const parts = (qi >= 0 ? raw.slice(0, qi) : raw).split('/').map(dec);
    // Opened bare (e.g. from the home-screen icon): go back to the last team used on this phone.
    if (!parts[0]) { const last = store.get('trk.last'); if (last && last.club && last.team && token(last.club, last.team)) { location.replace('#' + teamHref(last.club, last.team).slice(1)); return; } }
    // The club site sends the next game (opponent, date, match id) so the coach never types it.
    if (parts[0] === 't' && parts[1] && parts[2] && (params.has('opp') || params.has('back'))) {
      if (params.has('opp')) try { sessionStorage.setItem(nextKey(parts[1], parts[2]), JSON.stringify({ opp: params.get('opp'), d: params.get('d'), m: params.get('m'), r: params.get('r') })); } catch (e) { /* fine */ }
      const tid = parseInt(params.get('tid'), 10), c = parseInt(params.get('c'), 10);
      if (tid > 0 && c > 0) store.set(srcKey(parts[1], parts[2]), { tid, c });
      const b = safeUrl(params.get('back') || '');
      if (b) store.set(backKey(parts[1], parts[2]), b);
      history.replaceState(null, '', '#' + raw.slice(0, qi));
    }
    view = location.hash;
    try {
      await catalogue();
      if (parts[0] === 't' && parts[1] && parts[2]) {
        const club = parts[1], team = parts[2];
        await brand(club);
        store.set('trk.last', { club, team });
        const tok = token(club, team);
        if (!tok) return renderPin(club, team);
        if (parts[3] === 'new') return renderNew(club, team, tok);
        if (parts[3] === 'past') return renderPast(club, team, tok);
        if (parts[3] === 'video' && parts[4]) return renderNew(club, team, tok, parseInt(parts[4], 10));
        if (parts[3] === 'g' && parts[4]) return parts[5] === 'summary' ? renderSummary({ id: parts[4], club, team, tok }) : renderScore({ id: parts[4], club, team, tok });
        return renderTeam(club, team, tok);
      }
      if (parts[0] === 's' && parts[1] && parts[2]) return parts[3] === 'summary' ? renderSummary({ id: parts[1], key: parts[2] }) : renderScore({ id: parts[1], key: parts[2] });
      app.innerHTML = header(null, 'Team stat tracker') + '<div class="pad"><div class="card">Open the tracker from your team\'s page on the club site, or from the scorer link your coach sent you.</div></div>';
    } catch (e) {
      app.innerHTML = header(null, 'Team stat tracker') + '<div class="pad"><div class="err">' + esc(e.message) + '</div><button class="btn o" onclick="location.reload()">Try again</button></div>';
    }
  }
  window.addEventListener('hashchange', route);

  /* ---------- PIN ---------- */
  function renderPin(club, team, msg) {
    let pin = '';
    app.innerHTML = header(siteBack(club, team), team, 'Coaches and team managers') +
      '<div class="pin"><h2>Enter team PIN</h2><div class="muted">4 digits, from your club.</div><div class="dots" id="dots"><i></i><i></i><i></i><i></i></div>' +
      '<div class="err" id="msg">' + esc(msg || '') + '</div><div class="keys">' +
      [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => '<button type="button" data-k="' + n + '">' + n + '</button>').join('') +
      '<button type="button" class="blank" tabindex="-1"></button><button type="button" data-k="0">0</button><button type="button" data-k="del" aria-label="Delete">⌫</button></div>' +
      '<p class="muted" style="font-size:13px;margin-top:22px">Scoring for the coach? Use the scorer link they share instead.</p></div>';
    const dots = app.querySelector('#dots'), msgEl = app.querySelector('#msg');
    const draw = () => dots.querySelectorAll('i').forEach((d, i) => d.classList.toggle('on', i < pin.length));
    async function submit() {
      try {
        const r = await api('/unlock', { method: 'POST', body: { club, team, pin } });
        store.set(tokKey(club, team), { token: r.token, expires: r.expires });
        route();
      } catch (e) {
        pin = ''; draw(); msgEl.textContent = e.message;
        dots.classList.remove('shake'); void dots.offsetWidth; dots.classList.add('shake');
      }
    }
    app.querySelectorAll('[data-k]').forEach((b) => b.addEventListener('click', () => {
      const k = b.dataset.k;
      if (k === 'del') pin = pin.slice(0, -1); else if (pin.length < 4) pin += k;
      msgEl.textContent = ''; draw();
      if (pin.length === 4) submit();
    }));
    const onKey = (e) => {
      if (!app.querySelector('#dots')) { document.removeEventListener('keydown', onKey); return; }
      if (/^\d$/.test(e.key)) app.querySelector('[data-k="' + e.key + '"]').click();
      else if (e.key === 'Backspace') app.querySelector('[data-k="del"]').click();
    };
    document.addEventListener('keydown', onKey);
  }
  function lockedOut(club, team, e) {
    if (e && e.status === 401) { store.del(tokKey(club, team)); renderPin(club, team, 'Please enter the PIN again.'); return true; }
    return false;
  }

  /* ---------- team home: live game, history, trends ---------- */
  function teamSub(club, team) {
    const n = nextGame(club, team);
    if (n) return 'Next: v ' + n.opp + (n.r ? ' · ' + n.r : '');
    const c = (CLUBS || []).find((x) => x.slug === club);
    return c ? c.name : '';
  }
  // On an iPhone in Safari (or opened from another home-screen app), suggest pinning the tracker
  // itself so it opens full screen with no address bar.
  function installTip() {
    const ios = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const standalone = navigator.standalone || (window.matchMedia && matchMedia('(display-mode: standalone)').matches);
    if (!ios || standalone || store.get('trk.tipDone')) return '';
    setTimeout(() => { const x = document.getElementById('tipx'); if (x) x.addEventListener('click', () => { store.set('trk.tipDone', 1); x.parentNode.remove(); }); });
    return '<div class="tip">Full screen at games: tap <b>Share</b> (or <b>⋯</b>) → <b>Add to Home Screen</b>, then open the tracker from that icon.<button type="button" id="tipx" aria-label="Dismiss">✕</button></div>';
  }
  async function renderTeam(club, team, tok) {
    const here = view;
    app.innerHTML = header(siteBack(club, team), team, teamSub(club, team)) + '<div class="pad muted">Loading…</div>';
    let data;
    try { data = await api('/team', { token: tok }); } catch (e) { if (!lockedOut(club, team, e)) app.querySelector('.pad').innerHTML = '<div class="err">' + esc(e.message) + '</div>'; return; }
    if (here !== view) return;
    // A game left running after its day (nobody tapped Finish) shows with the finished games.
    const today = new Date(Date.now() + 10.5 * 3600e3).toISOString().slice(0, 10);
    const isLive = (g) => g.mode !== 'video' && g.status === 'live' && !(g.date && g.date < today);
    const live = data.games.filter(isLive);
    // Newest game first by the day it was played (a video game recorded today for last month sits in its place).
    const done = data.games.filter((g) => !isLive(g)).sort((a, b) => (b.date || '').localeCompare(a.date || '') || b.createdAt - a.createdAt);
    const gameRow = (g) => {
      const res = g.metrics.map((m) => { const def = CAT.byId[m.id]; return def ? goalHit(def, m.goal, measure(def, g.totals[m.id] || {})) : null; }).filter((x) => x != null);
      const hit = res.filter(Boolean).length;
      const d = new Date(g.date + 'T00:00:00');
      return '<a class="gl" href="' + teamHref(club, team) + '/g/' + g.id + (isLive(g) ? '' : '/summary') + '"><div class="d">' + esc(d.toLocaleDateString('en-AU', { month: 'short' }).toUpperCase()) + '<b>' + d.getDate() + '</b></div>' +
        '<div class="grow"><div class="t">' + esc(g.opponent ? 'v ' + g.opponent : 'Game') + (g.mode === 'video' ? ' <span class="ptag p-vid" title="Recorded from video">🎥</span>' : '') + '</div><div class="m">' +
        esc(g.score ? resultText(g.score[0], g.score[1]) + (g.mode === 'video' ? ' · from video' : ' · tracked live') : g.metrics.map((m) => (CAT.byId[m.id] || {}).name).filter(Boolean).join(' · ')) + '</div></div>' +
        (isLive(g) ? '<span class="pill live">LIVE</span>' : partDone(g) ? '<span class="ptag p-part">Part done</span>' : res.length ? '<span class="pill' + (hit === res.length ? '' : ' miss') + '">' + hit + '/' + res.length + ' goals</span>' : '') + '</a>';
    };
    app.innerHTML = header(siteBack(club, team), team, teamSub(club, team)) + installTip() + '<div class="pad">' +
      (live.length ? '<div class="lbl" style="margin-top:4px">Live now</div><div class="card">' + live.map(gameRow).join('') + '</div>' : '') +
      '<a class="btn" href="' + teamHref(club, team) + '/new">＋ Start live tracking</a>' +
      '<a class="btn vid" href="' + teamHref(club, team) + '/past"><span style="white-space:nowrap">🎥 Track from video</span> <span class="ptag p-part" id="need" hidden></span></a>' +
      '<div class="lbl">Games</div><div class="card">' + (done.length ? done.map(gameRow).join('') : '<div class="muted">No finished games yet. Start one at tip-off.</div>') + '</div>' +
      trends(done.filter((g) => !partDone(g)).reverse()) +
      '<p class="muted" style="font-size:13px">Team totals only, no player names. Only people with the team PIN can see this page.</p>' +
      '<button class="btn o sm" id="lock" type="button">Lock this phone</button></div>';
    // How many played games still have no stats, on the Track from video button.
    pastGames(club, team).then((pg) => {
      const n = (pg || []).filter((x) => { const g = trackedFor(x, data.games); return !g || partDone(g); }).length;
      const el = here === view && app.querySelector('#need');
      if (el && n) { el.textContent = n + ' need' + (n === 1 ? 's' : '') + ' stats'; el.hidden = false; }
    }).catch(() => {});
    app.querySelector('#lock').addEventListener('click', async () => {
      await api('/lock', { method: 'POST', token: tok }).catch(() => {});
      store.del(tokKey(club, team)); route();
    });
  }
  function trends(games) { // oldest first
    const ids = [];
    let anyVideo = false;
    games.forEach((g) => g.metrics.forEach((m) => { if (!ids.includes(m.id) && CAT.byId[m.id]) ids.push(m.id); }));
    if (!ids.length || games.length < 2) return '';
    const rows = ids.map((id) => {
      const def = CAT.byId[id];
      const pts = games.map((g) => { const m = g.metrics.find((x) => x.id === id); if (!m) return null; const v = measure(def, g.totals[id] || {}); return { y: def.goal === 'pct' ? v.pct : v.n, goal: m.goal, video: g.mode === 'video' }; });
      const ys = pts.filter((p) => p && p.y != null).map((p) => p.y);
      if (ys.length < 2) return '';
      const lastGoal = (pts.filter((p) => p && p.goal != null).pop() || {}).goal;
      const all = ys.concat(lastGoal != null ? [lastGoal] : []);
      const lo = Math.min(...all), hi = Math.max(...all), span = hi - lo || 1;
      const W = 200, H = 44, step = pts.length > 1 ? (W - 10) / (pts.length - 1) : 0;
      const Y = (y) => 6 + (H - 12) * (1 - (y - lo) / span);
      const line = pts.map((p, i) => (p && p.y != null ? (5 + i * step).toFixed(1) + ',' + Y(p.y).toFixed(1) : null)).filter(Boolean);
      const last = line[line.length - 1].split(',');
      const col = def.goal === 'under' ? '#C53030' : def.goal === 'pct' ? '#2B6CB0' : '#2F855A';
      // Games recorded from video are hollow dots, so a coach can tell them apart from live-tracked ones.
      const lastPt = pts.filter((p) => p && p.y != null).pop();
      const vids = pts.map((p, i) => (p && p.y != null && p.video && p !== lastPt ? '<circle cx="' + (5 + i * step).toFixed(1) + '" cy="' + Y(p.y).toFixed(1) + '" r="4" fill="#fff" stroke="' + col + '" stroke-width="2" vector-effect="non-scaling-stroke"/>' : '')).join('');
      if (pts.some((p) => p && p.y != null && p.video)) anyVideo = true;
      return '<div class="spark"><div class="k">' + esc(def.name) + '<small>' + esc(lastGoal != null ? 'goal ' + goalText(def, lastGoal) : def.group) + '</small></div>' +
        '<svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none">' + (lastGoal != null ? '<line x1="0" x2="' + W + '" y1="' + Y(lastGoal).toFixed(1) + '" y2="' + Y(lastGoal).toFixed(1) + '" stroke="#CBD2DC" stroke-dasharray="4 4"/>' : '') +
        '<polyline fill="none" stroke="' + col + '" stroke-width="2.5" vector-effect="non-scaling-stroke" points="' + line.join(' ') + '"/>' + vids +
        '<circle cx="' + last[0] + '" cy="' + last[1] + '" r="4" fill="' + (lastPt.video ? '#fff' : col) + '" stroke="' + col + '" stroke-width="2" vector-effect="non-scaling-stroke"/></svg>' +
        '<div class="v">' + ys[ys.length - 1] + (def.goal === 'pct' ? '%' : '') + '</div></div>';
    }).join('');
    return rows ? '<div class="lbl">Season trends</div><div class="card">' + rows + (anyVideo ? '<div class="muted" style="font-size:12px;margin-top:6px">○ Hollow dot = recorded from video. Part-done games are left out.</div>' : '') + '</div>' : '';
  }

  /* ---------- record from video: the team's played games ---------- */
  async function renderPast(club, team, tok) {
    const here = view;
    const top = (sub) => header([teamHref(club, team), team], 'Track from video', sub);
    app.innerHTML = top('Pick the game you are watching') + '<div class="pad muted">Loading…</div>';
    let data, pg;
    try { [data, pg] = await Promise.all([api('/team', { token: tok }), pastGames(club, team)]); }
    catch (e) { if (!lockedOut(club, team, e) && here === view) app.querySelector('.pad').innerHTML = '<div class="err">' + esc(e.message) + '</div><button class="btn o" type="button" onclick="location.reload()">Try again</button>'; return; }
    if (here !== view) return;
    if (!pg) {
      const sb = siteBack(club, team);
      app.innerHTML = top('') + '<div class="pad"><div class="card">The tracker doesn\'t know this team\'s games yet. Open it once from the <b>Coach</b> button on your team\'s page on the club site, then come back here.</div>' +
        (sb ? '<a class="btn o" href="' + esc(sb[0]) + '">Go to the team page</a>' : '') + '</div>';
      return;
    }
    const row = (x) => {
      const g = trackedFor(x, data.games);
      const tag = !g ? '<span class="ptag p-none">No stats</span>' : partDone(g) ? '<span class="ptag p-part">Part done</span>' :
        g.mode === 'video' ? '<span class="ptag p-vid">🎥 Video</span>' : '<span class="ptag p-live">● Live</span>';
      // No stats: set up the game. Part done: carry on recording. Recorded: open the summary.
      const href = !g ? teamHref(club, team) + '/video/' + x.m : teamHref(club, team) + '/g/' + g.id + (partDone(g) ? '' : '/summary');
      const d = new Date(x.d + 'T00:00:00');
      return '<a class="gl" href="' + href + '"><div class="d">' + esc(d.toLocaleDateString('en-AU', { month: 'short' }).toUpperCase()) + '<b>' + d.getDate() + '</b></div>' +
        '<div class="grow"><div class="t">v ' + esc(x.opp) + '</div><div class="m">' + esc([x.r, x.home ? 'Home' : 'Away'].filter(Boolean).join(' · ')) + '</div></div>' +
        '<div class="rt"><span class="sc ' + (x.us > x.them ? 'w' : x.us < x.them ? 'l' : '') + '">' + esc(resultText(x.us, x.them)) + '</span>' + tag + '</div></a>';
    };
    const need = pg.filter((x) => { const g = trackedFor(x, data.games); return !g || partDone(g); });
    const done = pg.filter((x) => !need.includes(x));
    app.innerHTML = top('Pick the game you are watching') + '<div class="pad">' +
      (pg.length ? '' : '<div class="card muted">No finished games yet this season.</div>') +
      (need.length ? '<div class="lbl" style="margin-top:2px">Needs stats (' + need.length + ')</div><div class="card" style="padding:4px 14px">' + need.map(row).join('') + '</div>' : pg.length ? '<div class="card">Every game has stats. Nice work.</div>' : '') +
      (done.length ? '<div class="lbl">Already recorded</div><div class="card" style="padding:4px 14px">' + done.map(row).join('') + '</div>' : '') +
      '<p class="muted" style="font-size:12px;margin:4px 2px">Scores from BasketballConnect. Byes, forfeits and games not yet finalised are left out.</p></div>';
  }

  /* ---------- pick this game's focus ---------- */
  async function renderNew(club, team, tok, videoMatch) {
    const here = view;
    app.innerHTML = header([teamHref(club, team), team], 'This game\'s focus') + '<div class="pad muted">Loading…</div>';
    let data, vg = null;
    try {
      data = await api('/team', { token: tok });
      // From video: the game comes from the past games list, already played on BasketballConnect.
      if (videoMatch) {
        vg = ((await pastGames(club, team)) || []).find((x) => x.m === videoMatch);
        if (!vg) throw new Error('That game isn\'t in this team\'s finished games.');
        const had = trackedFor(vg, data.games);
        if (had) { location.replace(teamHref(club, team) + '/g/' + had.id + (partDone(had) ? '' : '/summary')); return; }
      }
    } catch (e) { if (!lockedOut(club, team, e) && here === view) app.querySelector('.pad').innerHTML = '<div class="err">' + esc(e.message) + '</div>'; return; }
    if (here !== view) return;
    const last = data.games[0];
    const max = CAT.max || 4;
    // chosen: id -> goal (string, '' = no goal)
    let chosen = new Map();
    const lastGoals = {};
    data.games.slice().reverse().forEach((g) => g.metrics.forEach((m) => { if (m.goal != null) lastGoals[m.id] = m.goal; }));
    const useList = (ids, goals) => { chosen = new Map(); ids.filter((id) => CAT.byId[id]).slice(0, max).forEach((id) => chosen.set(id, goals && goals[id] != null ? String(goals[id]) : lastGoals[id] != null ? String(lastGoals[id]) : '')); };
    let from = last ? 'last' : 'core';
    if (last) useList(last.metrics.map((m) => m.id), Object.fromEntries(last.metrics.map((m) => [m.id, m.goal])));
    else useList(CAT.core);
    const today = new Date(Date.now() + 10.5 * 3600e3).toISOString().slice(0, 10);
    const nx = nextGame(club, team);

    function draw() {
      const groups = [];
      CAT.metrics.forEach((m) => { if (!groups.includes(m.group)) groups.push(m.group); });
      const chips = (last ? [['last', '↻ Same as last game']] : []).concat([['core', 'Club core']], Object.keys(CAT.presets).map((k) => [k, k]));
      app.querySelector('#body').innerHTML =
        (vg ? '' : nx && !app.dataset.edit ? '<div class="card row" style="margin-top:2px"><div class="grow"><div class="lbl" style="margin:0 0 2px">This game</div><b>v ' + esc(nx.opp) + '</b><div class="muted" style="font-size:14px">' + esc([nx.r, nx.d ? fmtDay(nx.d) : ''].filter(Boolean).join(' · ')) + '</div></div><button type="button" class="btn o sm" id="other">Different game</button></div>'
          : '<div class="lbl" style="margin-top:4px">Opponent (optional)</div><input class="field" id="opp" placeholder="e.g. Echoes Dark" maxlength="60" value="' + esc(app.dataset.opp || '') + '">') +
        '<div class="lbl">Start from</div><div class="chips">' + chips.map(([k, l]) => '<button type="button" class="chip' + (from === k ? ' on' : '') + '" data-from="' + esc(k) + '">' + esc(l) + '</button>').join('') + '</div>' +
        '<div class="lbl">Pick up to ' + max + ' · set a goal <span style="color:var(--muted);letter-spacing:0">(' + chosen.size + '/' + max + ')</span></div><div class="card" style="padding-top:2px">' +
        groups.map((gname) => '<div class="grp">' + esc(gname) + '</div>' + CAT.metrics.filter((m) => m.group === gname).map((m) => {
          const on = chosen.has(m.id), full = !on && chosen.size >= max;
          return '<div class="mrow' + (full ? ' off' : '') + '"><input type="checkbox" data-m="' + m.id + '"' + (on ? ' checked' : '') + (full ? ' disabled' : '') + ' id="c_' + m.id + '">' +
            '<div class="grow"><label for="c_' + m.id + '" class="nm">' + esc(m.name) + (m.tap === 'made_missed' ? ' <span class="muted" style="font-weight:500">(made / missed)</span>' : '') + '</label><div class="df">' + esc(m.def) + '</div>' +
            (on && m.goal !== 'none' ? '<div class="goal">Goal: ' + (m.goal === 'under' ? 'under ' : '') + '<input type="number" inputmode="numeric" min="0" max="' + (m.goal === 'pct' ? 100 : 999) + '" data-goal="' + m.id + '" value="' + esc(chosen.get(m.id)) + '" placeholder="–">' +
              (m.goal === 'atleast' ? ' or more' : m.goal === 'pct' ? '% made' : '') + '</div>' : '') + '</div></div>';
        }).join('')).join('') + '</div>' +
        '<div class="err" id="msg"></div><button class="btn" id="go" type="button"' + (chosen.size ? '' : ' disabled') + '>' + (vg ? '🎥 Start recording' : 'Start tracking') + '</button>' +
        (vg ? '<p class="muted" style="font-size:13px">Goals are optional. Pause the video whenever you like: every tap is saved, and you can stop and carry on later.</p>'
          : '<p class="muted" style="font-size:13px">Goals are optional. You will get a scorer link to share with whoever is tapping.</p>');
      const body = app.querySelector('#body');
      const oppEl = body.querySelector('#opp');
      if (oppEl) oppEl.addEventListener('input', (e) => { app.dataset.opp = e.target.value; });
      const other = body.querySelector('#other');
      if (other) other.addEventListener('click', () => { app.dataset.edit = '1'; app.dataset.opp = ''; draw(); });
      body.querySelectorAll('[data-from]').forEach((b) => b.addEventListener('click', () => {
        from = b.dataset.from;
        if (from === 'last') useList(last.metrics.map((m) => m.id), Object.fromEntries(last.metrics.map((m) => [m.id, m.goal])));
        else if (from === 'core') useList(CAT.core); else useList(CAT.presets[from] || []);
        draw();
      }));
      body.querySelectorAll('[data-m]').forEach((c) => c.addEventListener('change', () => {
        if (c.checked) chosen.set(c.dataset.m, lastGoals[c.dataset.m] != null ? String(lastGoals[c.dataset.m]) : ''); else chosen.delete(c.dataset.m);
        from = ''; draw();
      }));
      body.querySelectorAll('[data-goal]').forEach((i) => i.addEventListener('input', () => { chosen.set(i.dataset.goal, i.value); }));
      body.querySelector('#go').addEventListener('click', async (e) => {
        e.target.disabled = true;
        try {
          const metrics = [...chosen].map(([id, goal]) => ({ id, goal: goal === '' ? null : Number(goal) }));
          const useNext = nx && !app.dataset.edit;
          const body = vg ? { mode: 'video', matchId: vg.m, opponent: vg.opp, date: vg.d, scoreUs: vg.us, scoreThem: vg.them, metrics }
            : { opponent: useNext ? nx.opp : app.dataset.opp || '', date: useNext && nx.d ? nx.d : today, matchId: useNext && nx.m ? Number(nx.m) : null, metrics };
          const g = await api('/games', { method: 'POST', token: tok, body });
          delete app.dataset.opp; delete app.dataset.edit;
          if (g.existing) toast('This game already had stats, so you carry on from there.');
          location.hash = teamHref(club, team) + '/g/' + g.id + (vg || g.existing ? '' : '?share=1');
        } catch (err) { e.target.disabled = false; if (!lockedOut(club, team, err)) body.querySelector('#msg').textContent = err.message; }
      });
    }
    app.innerHTML = (vg ? header([teamHref(club, team) + '/past', 'Track from video'], 'v ' + vg.opp + ' · ' + fmtDay(vg.d), [vg.r, resultText(vg.us, vg.them, true), '🎥 from video'].filter(Boolean).join(' · '))
      : header([teamHref(club, team), team], 'This game\'s focus', 'Pick what the team is working on today')) + '<div class="pad" id="body"></div>';
    draw();
  }

  /* ---------- live scoring ---------- */
  async function renderScore(ctx) {
    let here = view;
    const id = ctx.id.replace(/\?.*$/, '');
    const wantShare = /\?share=1/.test(location.hash);
    const auth = ctx.key ? { key: ctx.key } : { token: ctx.tok };
    const qKey = 'trk.q.' + id, uKey = 'trk.u.' + id, qtKey = 'trk.qt.' + id;
    let queue = store.get(qKey, []);       // taps not yet confirmed by the server
    let mine = store.get(uKey, []);        // this phone's taps, newest last, for undo
    let quarter = store.get(qtKey, 1);
    let game = store.get('trk.g.' + id, null);
    let inflight = null, lastErr = '', finishArm = false;
    const back = ctx.key ? null : [teamHref(ctx.club, ctx.team), ctx.team];

    async function fetchGame() {
      try {
        game = await api('/games/' + id, auth); store.set('trk.g.' + id, game); lastErr = '';
      } catch (e) {
        if (!ctx.key && lockedOut(ctx.club, ctx.team, e)) return false;
        if (!game || e.status === 404 || e.status === 403) { app.innerHTML = header(back, 'Tracker') + '<div class="pad"><div class="err">' + esc(e.message) + '</div></div>'; return false; }
        lastErr = navigator.onLine ? e.message : 'offline';
      }
      return true;
    }
    if (!game || game.id !== id) { app.innerHTML = header(back, 'Tracker') + '<div class="pad muted">Loading…</div>'; if (!(await fetchGame())) return; }
    else fetchGame().then((ok) => { if (ok && here === view) draw(); });
    if (here !== view) return;
    if (game.status !== 'live' && !ctx.key) { /* coach can still fix a finished game */ }
    if (game.status !== 'live' && ctx.key) { location.hash = '#/s/' + id + '/' + ctx.key + '/summary'; return; }

    function shown() { // server totals plus taps this phone has not had confirmed yet
      const t = JSON.parse(JSON.stringify(game.totals || {}));
      queue.forEach((e) => {
        const m = t[e.m] || (t[e.m] = {}); const q = m[e.q] || (m[e.q] = {});
        q[e.v] = Math.max(0, (q[e.v] || 0) + (e.del ? -1 : 1));
      });
      return t;
    }
    function save() { store.set(qKey, queue); store.set(uKey, mine.slice(-200)); store.set(qtKey, quarter); }
    // Recording from video (coach only): the tracker shows every tap so any one can be taken off, from any phone.
    const video = () => game.mode === 'video' && !ctx.key;
    function tapList() { // saved taps, then this phone's unsent ones, minus anything removed here
      const gone = new Set(queue.filter((e) => e.del).map((e) => e.id));
      const out = (game.taps || []).filter((t) => !gone.has(t.id));
      const have = new Set(out.map((t) => t.id));
      queue.forEach((e) => { if (!e.del && !have.has(e.id) && !gone.has(e.id)) out.push({ id: e.id, m: e.m, v: e.v, q: e.q }); });
      return out;
    }
    function removeTap(t) {
      const i = queue.findIndex((e) => e.id === t.id && !e.del);
      const sending = inflight && inflight.has(t.id);
      if (i >= 0 && !sending) queue.splice(i, 1);
      else queue.push({ id: t.id, m: t.m, v: t.v, q: t.q, t: Date.now(), del: 1 });
      mine = mine.filter((x) => x.id !== t.id);
      save(); paint(); setTimeout(sync, 300);
      toast('Removed: ' + ((CAT.byId[t.m] || {}).name || '') + (t.v === '+' ? '' : ' (' + t.v + ')') + ', ' + QNAME(t.q));
    }
    function minus(m) { // take off the newest tap of this stat in the quarter on screen
      const t = tapList().filter((x) => x.m === m && x.q === quarter).pop();
      if (t) removeTap(t); else toast('No ' + ((CAT.byId[m] || {}).name || '').toLowerCase() + ' in ' + QNAME(quarter) + ' to take off');
    }
    async function sync() {
      if (inflight || !navigator.onLine) { paintStatus(); return; }
      if (!queue.length) { await fetchGame(); if (here === view) paint(); return; }
      const batch = queue.slice(0, 300);
      inflight = new Set(batch.map((e) => e.id + (e.del ? ':d' : '')));
      try {
        game = await api('/games/' + id + '/taps', Object.assign({ method: 'POST', body: { events: batch } }, auth));
        store.set('trk.g.' + id, game);
        queue = queue.filter((e) => !inflight.has(e.id + (e.del ? ':d' : '')));
        lastErr = '';
      } catch (e) {
        lastErr = e.status === 409 ? 'This game was finished, so these taps were not saved.' : navigator.onLine ? e.message : 'offline';
        if (e.status === 409) queue = [];
      }
      inflight = null; save();
      if (here === view) paint();
    }
    function tap(m, v) {
      const e = { id: rid(), m, v, q: quarter, t: Date.now() };
      queue.push(e); mine.push({ id: e.id, m, v, q: quarter }); save();
      if (navigator.vibrate) navigator.vibrate(12);
      paint(m); setTimeout(sync, 300);
    }
    function undo() {
      const last = mine.pop();
      if (!last) { toast('Nothing to undo'); return; }
      const i = queue.findIndex((e) => e.id === last.id && !e.del);
      const sending = inflight && inflight.has(last.id);
      if (i >= 0 && !sending) queue.splice(i, 1);
      else queue.push({ id: last.id, m: last.m, v: last.v, q: last.q, t: Date.now(), del: 1 });
      save(); paint(); toast('Removed: ' + ((CAT.byId[last.m] || {}).name || '') + (last.v === '+' ? '' : ' (' + last.v + ')')); setTimeout(sync, 300);
    }

    function draw() {
      const opp = game.opponent ? 'v ' + game.opponent : fmtDay(game.date);
      if (video()) return drawVideo(opp);
      app.innerHTML = header(back, ctx.key ? game.team : 'Tracking: this game\'s focus', ctx.key ? 'Scoring ' + opp : opp,
        '<div class="score-hd"><span id="qtag" class="qtag' + (game.status === 'live' ? '' : ' final') + '"></span><span id="sync" class="sync"></span>' +
        (ctx.key ? '' : '<button type="button" class="btn sm o" id="share" style="background:rgba(255,255,255,.15);color:#fff;border:0">Share scorer link</button>') + '</div>') +
        '<div class="pad" style="padding-bottom:40px"><div class="lbl" style="margin-top:2px">Tap when it happens · Undo fixes a mistake</div><div class="tiles n' + game.metrics.length + '" id="tiles"></div>' +
        '<div class="card" style="margin-top:12px"><div class="qline" id="qline"></div></div>' +
        (game.status !== 'live' ? '<div class="card">This game is finished. Taps you add now still count (coach only). <a href="' + teamHref(ctx.club, ctx.team) + '/g/' + id + '/summary">See the summary</a></div>' : '') +
        '</div><div class="bottom"><button type="button" id="undo">↶ Undo</button><button type="button" id="qnext"></button><button type="button" id="finish" class="go">Finish</button></div>';
      app.querySelector('#undo').addEventListener('click', undo);
      app.querySelector('#qnext').addEventListener('click', () => { quarter = Math.min(8, quarter + 1); save(); paint(); toast(QNAME(quarter) + ' started'); });
      app.querySelector('#qnext').addEventListener('contextmenu', (e) => { e.preventDefault(); quarter = Math.max(1, quarter - 1); save(); paint(); });
      const fin = app.querySelector('#finish');
      fin.addEventListener('click', async () => {
        if (game.status !== 'live') { location.hash = teamHref(ctx.club, ctx.team) + '/g/' + id + '/summary'; return; }
        if (!finishArm) { finishArm = true; fin.textContent = 'Tap again'; fin.className = 'warn'; setTimeout(() => { finishArm = false; if (fin.isConnected) { fin.textContent = 'Finish'; fin.className = 'go'; } }, 3000); return; }
        fin.disabled = true;
        await sync();
        if (queue.length) { fin.disabled = false; toast('Still sending taps. Try again when you have signal.'); return; }
        try { await api('/games/' + id + '/finish', Object.assign({ method: 'POST' }, auth)); }
        catch (e) { fin.disabled = false; toast(e.message); return; }
        [qKey, uKey, qtKey].forEach(store.del);
        location.hash = ctx.key ? '#/s/' + id + '/' + ctx.key + '/summary' : teamHref(ctx.club, ctx.team) + '/g/' + id + '/summary';
      });
      const sh = app.querySelector('#share');
      if (sh) sh.addEventListener('click', share);
      paint();
      if (wantShare && game.scorerKey && !ctx.shared) { ctx.shared = true; history.replaceState(null, '', location.hash.replace('?share=1', '')); view = here = location.hash; share(); }
    }
    function drawVideo(opp) {
      app.innerHTML = header(back, opp, game.opponent ? fmtDay(game.date) : null,
        '<div class="score-hd"><span class="vtag">🎥 VIDEO</span>' + (game.score ? '<span style="font-size:14px">' + esc(resultText(game.score[0], game.score[1], true)) + '</span>' : '') + '<span id="sync" class="sync"></span></div>' +
        '<div class="qtabs" id="qtabs"></div>') +
        '<div class="pad" style="padding-bottom:96px"><div class="lbl" style="margin-top:2px">Tap as you watch · − takes one off</div><div class="tiles vt n' + game.metrics.length + '" id="tiles"></div>' +
        '<div class="log" id="log"></div>' +
        (game.status !== 'live' ? '<div class="card" style="margin-top:12px">This game is finished. Taps you add now still count. <a href="' + teamHref(ctx.club, ctx.team) + '/g/' + id + '/summary">See the summary</a></div>' : '') +
        '</div><div class="bottom"><button type="button" id="later">' + (game.status === 'live' ? 'Save for later' : 'Done') + '</button><button type="button" id="qnext"></button><button type="button" id="finish" class="go">Finish</button></div>';
      app.querySelector('#later').addEventListener('click', async (e) => {
        e.target.disabled = true; await sync();
        if (queue.length) toast('Saved on this phone. It will send when you have signal.');
        location.hash = game.status === 'live' ? teamHref(ctx.club, ctx.team) : teamHref(ctx.club, ctx.team) + '/g/' + id + '/summary';
      });
      app.querySelector('#qnext').addEventListener('click', () => { quarter = Math.min(8, quarter + 1); save(); paint(); toast(QNAME(quarter)); });
      const fin = app.querySelector('#finish');
      fin.addEventListener('click', async () => {
        if (game.status !== 'live') { location.hash = teamHref(ctx.club, ctx.team) + '/g/' + id + '/summary'; return; }
        if (!finishArm) { finishArm = true; fin.textContent = 'Tap again'; fin.className = 'warn'; setTimeout(() => { finishArm = false; if (fin.isConnected) { fin.textContent = 'Finish'; fin.className = 'go'; } }, 3000); return; }
        fin.disabled = true;
        await sync();
        if (queue.length) { fin.disabled = false; toast('Still sending taps. Try again when you have signal.'); return; }
        try { await api('/games/' + id + '/finish', Object.assign({ method: 'POST' }, auth)); }
        catch (e) { fin.disabled = false; toast(e.message); return; }
        [qKey, uKey, qtKey].forEach(store.del);
        location.hash = teamHref(ctx.club, ctx.team) + '/g/' + id + '/summary';
      });
      paint();
    }
    function paintVideo(t, flash) {
      const tl = app.querySelector('#tiles');
      tl.innerHTML = game.metrics.map((m, i) => {
        const def = CAT.byId[m.id]; if (!def) return '';
        const v = measure(def, sumTotals(t[m.id]));
        const col = COLOURS[i % COLOURS.length];
        const g = m.goal != null && def.goal !== 'none' ? 'Goal: ' + goalText(def, m.goal) : def.group;
        const cls = 'tile' + (flash === m.id ? ' flash' : '');
        const info = '<span class="info top" role="button" data-info="' + m.id + '" aria-label="What counts">?</span>';
        if (def.tap === 'made_missed') {
          return '<div class="' + cls + ' mmt wide" style="background:' + col + '">' + info + '<div><div class="k">' + esc(def.name) + '</div><div class="v">' + v.made + '<small>/' + v.att + '</small></div><div class="g">' + esc(g) + '</div></div>' +
            '<div class="mm"><button type="button" data-tap="' + m.id + '" data-v="made">✓ Made</button><button type="button" data-tap="' + m.id + '" data-v="missed">✗ Missed</button><button type="button" class="mn" data-minus="' + m.id + '" aria-label="Take one off">−</button></div></div>';
        }
        return '<button type="button" class="' + cls + '" style="background:' + col + '" data-tap="' + m.id + '" data-v="+">' + info + '<div class="k">' + esc(def.name) + '</div><div class="v">' + v.n + '</div><div class="g">' + esc(g) + '</div>' +
          '<span class="minus" role="button" data-minus="' + m.id + '" aria-label="Take one off">−</span></button>';
      }).join('');
      tl.querySelectorAll('[data-tap]').forEach((b) => b.addEventListener('click', (e) => { if (e.target.closest('[data-info],[data-minus]')) return; tap(b.dataset.tap, b.dataset.v); }));
      tl.querySelectorAll('[data-minus]').forEach((b) => b.addEventListener('click', (e) => { e.stopPropagation(); minus(b.dataset.minus); }));
      tl.querySelectorAll('[data-info]').forEach((b) => b.addEventListener('click', (e) => { e.stopPropagation(); const d = CAT.byId[b.dataset.info]; sheet('<h3>' + esc(d.name) + '</h3><p>' + esc(d.def) + '</p><button class="btn" data-close>Got it</button>'); }));
      // Quarter tabs: jump anywhere (rewinding the video is normal). A tick marks quarters that have taps.
      const withTaps = new Set(tapList().map((x) => x.q));
      const qs = [1, 2, 3, 4].concat(quarter > 4 || [...withTaps].some((q) => q > 4) ? [5] : []);
      if (quarter > 5) qs.push(quarter);
      const qt = app.querySelector('#qtabs');
      qt.innerHTML = qs.map((q) => '<button type="button" data-q="' + q + '" class="' + (q === quarter ? 'on' : withTaps.has(q) ? 'dn' : '') + '">' + QNAME(q) + '</button>').join('');
      qt.querySelectorAll('[data-q]').forEach((b) => b.addEventListener('click', () => { quarter = +b.dataset.q; save(); paint(); }));
      app.querySelector('#qnext').textContent = QNAME(quarter) + ' ▸ ' + QNAME(quarter + 1);
      const recent = tapList().slice(-4).reverse();
      const colOf = (m) => COLOURS[Math.max(0, game.metrics.findIndex((x) => x.id === m)) % COLOURS.length];
      const log = app.querySelector('#log');
      log.innerHTML = '<div class="lh">Last taps</div>' + (recent.length ? recent.map((x) => '<div class="lr"><span class="q">' + QNAME(x.q) + '</span><span class="dot" style="background:' + colOf(x.m) + '"></span>' +
        esc(((CAT.byId[x.m] || {}).name || x.m) + (x.v === '+' ? '' : ' ' + x.v)) + '<button type="button" class="x" data-del="' + esc(x.id) + '" aria-label="Remove">✕</button></div>').join('') : '<div class="muted" style="padding:6px 0">Nothing yet. Tap a tile when it happens on the video.</div>');
      log.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', () => { const x = tapList().find((y) => y.id === b.dataset.del); if (x) removeTap(x); }));
      paintStatus();
    }
    function paint(flash) {
      const tl = app.querySelector('#tiles'); if (!tl) return;
      if (video()) return paintVideo(shown(), flash);
      const t = shown();
      tl.innerHTML = game.metrics.map((m, i) => {
        const def = CAT.byId[m.id]; if (!def) return '';
        const v = measure(def, sumTotals(t[m.id]));
        const hit = goalHit(def, m.goal, v);
        const col = COLOURS[i % COLOURS.length];
        let bar = '';
        if (m.goal != null && def.goal !== 'none') {
          const frac = def.goal === 'pct' ? (v.pct || 0) / 100 : m.goal ? v.n / m.goal : 1;
          bar = '<div class="bar"><i style="width:' + Math.min(100, Math.round(frac * 100)) + '%"></i></div>';
        }
        const g = (m.goal != null && def.goal !== 'none' ? 'Goal: ' + goalText(def, m.goal) + (hit === true ? ' ✓' : def.goal === 'under' && hit === false ? ' ✗' : '') : def.group) + bar;
        const cls = 'tile' + (flash === m.id ? ' flash' : '');
        if (def.tap === 'made_missed') {
          return '<div class="' + cls + ' mmt" style="background:' + col + '"><div class="k">' + esc(def.name) + '</div><div class="v">' + v.made + '<small>/' + v.att + '</small></div>' +
            '<div class="mm"><button type="button" data-tap="' + m.id + '" data-v="made">✓ Made</button><button type="button" data-tap="' + m.id + '" data-v="missed">✗ Missed</button></div>' +
            '<div class="g" style="margin-top:8px">' + (v.pct != null ? v.pct + '% · ' : '') + g + '</div><button type="button" class="info" data-info="' + m.id + '" aria-label="What counts">?</button></div>';
        }
        return '<button type="button" class="' + cls + '" style="background:' + col + '" data-tap="' + m.id + '" data-v="+"><span class="pm">+</span><div class="k">' + esc(def.name) + '</div><div class="v">' + v.n + '</div><div class="g">' + g + '</div>' +
          '<span class="info" role="button" data-info="' + m.id + '" aria-label="What counts" style="display:flex;align-items:center;justify-content:center">?</span></button>';
      }).join('');
      tl.querySelectorAll('[data-tap]').forEach((b) => b.addEventListener('click', (e) => { if (e.target.closest('[data-info]')) return; tap(b.dataset.tap, b.dataset.v); }));
      tl.querySelectorAll('[data-info]').forEach((b) => b.addEventListener('click', (e) => { e.stopPropagation(); const d = CAT.byId[b.dataset.info]; sheet('<h3>' + esc(d.name) + '</h3><p>' + esc(d.def) + '</p><button class="btn" data-close>Got it</button>'); }));
      app.querySelector('#qtag').textContent = game.status === 'live' ? 'LIVE ' + QNAME(quarter) : 'FINISHED';
      app.querySelector('#qnext').textContent = quarter < 4 ? QNAME(quarter) + ' ▸ ' + QNAME(quarter + 1) : QNAME(quarter) + ' ▸ ' + QNAME(quarter + 1);
      app.querySelector('#qline').innerHTML = '<b>' + QNAME(quarter) + ' so far:</b> ' + game.metrics.map((m) => {
        const def = CAT.byId[m.id]; if (!def) return '';
        const v = measure(def, sumTotals({ x: (t[m.id] || {})[quarter] || {} }));
        return esc(def.name) + ' ' + (def.tap === 'made_missed' ? v.made + '/' + v.att : v.n);
      }).join(' · ');
      paintStatus();
    }
    function paintStatus() {
      const s = app.querySelector('#sync'); if (!s) return;
      if (queue.length) { s.className = 'sync wait'; s.textContent = '● ' + queue.length + ' on phone' + (lastErr === 'offline' || !navigator.onLine ? ' · no signal' : ' · sending'); }
      else if (lastErr && lastErr !== 'offline') { s.className = 'sync wait'; s.textContent = lastErr; }
      else { s.className = 'sync'; s.style.color = '#9AE6B4'; s.textContent = '● Saved'; }
    }
    function share() {
      const link = location.origin + location.pathname + '#/s/' + id + '/' + game.scorerKey;
      sheet('<h3>Share the scorer link</h3><p class="muted" style="margin:0">Whoever opens this can tap for this game only, for 48 hours. No PIN needed.</p><div class="qr" id="qr"></div><div class="linkbox">' + esc(link) + '</div>' +
        '<div class="row"><button class="btn o" id="copy">Copy link</button>' + (navigator.share ? '<button class="btn" id="native">Share…</button>' : '') + '</div><button class="btn o" data-close style="margin-top:10px">Done</button>');
      try { const q = window.qrcode(0, 'M'); q.addData(link); q.make(); document.getElementById('qr').innerHTML = q.createImgTag(5, 4, 'Scorer link QR code'); } catch (e) { /* the link is enough */ }
      document.getElementById('copy').onclick = () => { navigator.clipboard.writeText(link).then(() => toast('Link copied')); };
      const n = document.getElementById('native');
      if (n) n.onclick = () => navigator.share({ title: 'Scorer link: ' + game.team, text: 'Tap team stats for ' + game.team + (game.opponent ? ' v ' + game.opponent : ''), url: link }).catch(() => {});
    }
    // Carrying on a video game on a new phone: start at the last quarter that has taps.
    if (store.get(qtKey) == null && game.taps && game.taps.length) quarter = Math.max(...game.taps.map((t) => t.q));
    draw();
    timer = setInterval(sync, queue.length ? 4000 : 8000);
    window.addEventListener('online', sync);
    setTimeout(sync, 500);
  }

  function sheet(html) {
    const s = document.createElement('div'); s.className = 'sheet'; s.innerHTML = '<div>' + html + '</div>';
    s.addEventListener('click', (e) => { if (e.target === s || e.target.closest('[data-close]')) s.remove(); });
    document.body.appendChild(s);
    return s;
  }

  /* ---------- after the game ---------- */
  async function renderSummary(ctx) {
    const here = view;
    const auth = ctx.key ? { key: ctx.key } : { token: ctx.tok };
    const back = ctx.key ? null : [teamHref(ctx.club, ctx.team), ctx.team];
    app.innerHTML = header(back, 'Game summary') + '<div class="pad muted">Loading…</div>';
    let game, team = null;
    try {
      game = await api('/games/' + ctx.id, auth);
      if (!ctx.key) team = await api('/team', { token: ctx.tok });
    } catch (e) { if (!(ctx.key ? false : lockedOut(ctx.club, ctx.team, e))) app.querySelector('.pad').innerHTML = '<div class="err">' + esc(e.message) + '</div>'; return; }
    if (here !== view) return;
    // the previous finished game, for "last game" comparisons
    let prev = null;
    if (team) { const done = team.games.filter((g) => g.status !== 'live').sort((a, b) => (b.date || '').localeCompare(a.date || '') || b.createdAt - a.createdAt); const i = done.findIndex((g) => g.id === game.id); prev = i >= 0 ? done[i + 1] : done[0]; if (prev && prev.id === game.id) prev = null; }
    const rows = game.metrics.map((m) => {
      const def = CAT.byId[m.id]; if (!def) return null;
      const v = measure(def, sumTotals(game.totals[m.id]));
      const hit = goalHit(def, m.goal, v);
      let cmp = '';
      if (prev && prev.metrics.some((x) => x.id === m.id)) { const pv = measure(def, prev.totals[m.id] || {}); cmp = 'Last game ' + valueText(def, pv); }
      return { def, m, v, hit, cmp };
    }).filter(Boolean);
    const withGoal = rows.filter((r) => r.hit != null), hits = withGoal.filter((r) => r.hit).length;
    const quarters = [];
    Object.values(game.totals).forEach((x) => Object.keys(x).forEach((q) => { if (!quarters.includes(+q)) quarters.push(+q); }));
    quarters.sort((a, b) => a - b);
    const vid = game.mode === 'video';
    const score = game.score ? resultText(game.score[0], game.score[1], true) : '';
    const text = game.team + (game.opponent ? ' v ' + game.opponent : '') + ' (' + fmtDay(game.date) + (score ? ', ' + score : '') + ')' + (vid ? ' · recorded from video' : '') + '\n' +
      rows.map((r) => r.def.name + ': ' + valueText(r.def, r.v) + (r.hit != null ? ' (goal ' + goalText(r.def, r.m.goal) + ' ' + (r.hit ? '✓' : '✗') + ')' : '')).join('\n') +
      (withGoal.length ? '\nTeam goals hit: ' + hits + ' of ' + withGoal.length : '');
    const recAt = game.finishedAt || game.createdAt;
    app.innerHTML = header(back, (game.opponent ? 'v ' + game.opponent : 'Game') + ' · ' + fmtDay(game.date), [score, withGoal.length ? 'Team goals: ' + hits + ' of ' + withGoal.length + ' hit' : game.team].filter(Boolean).join(' · '),
      vid ? '<div class="score-hd" style="font-size:13px;justify-content:flex-start;gap:10px"><span class="vtag">🎥 VIDEO</span><span>Recorded from video' + (recAt ? ', ' + esc(new Date(recAt).toLocaleDateString('en-AU', { weekday: 'short', day: 'numeric', month: 'short' })) : '') + '</span></div>' : '') +
      '<div class="pad">' + (game.status === 'live' ? (vid ? '<div class="card"><span class="ptag p-part">Part done</span> Recording isn\'t finished yet. <a href="' + teamHref(ctx.club, ctx.team) + '/g/' + game.id + '">Carry on recording</a></div>'
        : '<div class="card"><span class="pill live">LIVE</span> Still being tracked. Numbers will change.</div>') : '') +
      '<div class="card" style="padding:2px 16px">' + rows.map((r) => '<div class="res"><div class="ic" style="background:' + (r.hit == null ? '#A0AEC0' : r.hit ? 'var(--ok)' : 'var(--bad)') + '">' + (r.hit == null ? '•' : r.hit ? '✓' : '✗') + '</div>' +
        '<div class="grow"><div class="k">' + esc(r.def.name) + (r.hit != null ? ' · ' + esc(goalText(r.def, r.m.goal)) : '') + '</div><div class="dd">' + esc(r.cmp || r.def.group) + '</div></div>' +
        '<div class="v">' + esc(r.def.tap === 'made_missed' ? (r.v.pct != null ? r.v.pct + '%' : '–') : r.v.n) + '</div></div>').join('') + '</div>' +
      (quarters.length ? '<div class="lbl">By quarter</div><div class="card"><table class="q"><thead><tr><th></th>' + quarters.map((q) => '<th>' + QNAME(q) + '</th>').join('') + '<th>ALL</th></tr></thead><tbody>' +
        rows.map((r) => '<tr><td>' + esc(r.def.name) + '</td>' + quarters.map((q) => { const v = measure(r.def, sumTotals({ x: (game.totals[r.m.id] || {})[q] || {} })); return '<td>' + (r.def.tap === 'made_missed' ? v.made + '/' + v.att : v.n) + '</td>'; }).join('') +
          '<td><b>' + (r.def.tap === 'made_missed' ? r.v.made + '/' + r.v.att : r.v.n) + '</b></td></tr>').join('') + '</tbody></table></div>' : '') +
      '<button class="btn" id="copy" type="button">Copy team summary</button><p class="muted" style="font-size:13px">Team totals only, no names. Paste it into the team chat.</p>' +
      (ctx.key ? '' : '<div class="row" style="margin-top:8px"><a class="btn o sm" href="' + teamHref(ctx.club, ctx.team) + '/g/' + game.id + '">' + (vid ? 'Add or fix taps' : 'Fix taps') + '</a>' +
        (game.status === 'live' || vid ? '' : '<button class="btn o sm" id="reopen" type="button">Reopen for scorer</button>') + '<button class="btn danger sm" id="del" type="button">Delete game</button></div>') + '</div>';
    app.querySelector('#copy').addEventListener('click', () => { navigator.clipboard.writeText(text).then(() => toast('Copied')).catch(() => sheet('<h3>Team summary</h3><div class="linkbox" style="white-space:pre-wrap">' + esc(text) + '</div><button class="btn" data-close>Done</button>')); });
    const ro = app.querySelector('#reopen');
    if (ro) ro.addEventListener('click', async () => { await api('/games/' + game.id + '/reopen', { method: 'POST', token: ctx.tok }); location.hash = teamHref(ctx.club, ctx.team) + '/g/' + game.id; });
    const del = app.querySelector('#del');
    if (del) {
      let arm = false;
      del.addEventListener('click', async () => {
        if (!arm) { arm = true; del.textContent = 'Tap again to delete'; setTimeout(() => { arm = false; if (del.isConnected) del.textContent = 'Delete game'; }, 3000); return; }
        await api('/games/' + game.id + '/delete', { method: 'POST', token: ctx.tok });
        location.hash = teamHref(ctx.club, ctx.team);
      });
    }
  }

  route();
})();
