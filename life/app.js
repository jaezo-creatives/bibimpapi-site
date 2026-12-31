'use strict';

const VERSION = '2026.12.31-1'; // bump with every release: the app compares this with the copy on the server
const STORE_KEY = 'lifetracker.v2';
const COLORS = [
  '#c0392b', '#2563a8', '#2e8b57', '#7d4bb3', '#c8621b', '#17858a', '#c2437a', '#55606e', '#a8860f', '#23262b',
  // mana-flavoured gradients: plains, island, swamp, mountain, forest
  'linear-gradient(160deg, #b9a877, #8d7b4a)', 'linear-gradient(160deg, #1f6fb5, #0d2f63)', 'linear-gradient(160deg, #4a3b57, #15101c)',
  'linear-gradient(160deg, #c9442a, #6b1608)', 'linear-gradient(160deg, #2f8a4c, #0f3a22)',
];
const LIFE_PRESETS = [20, 30, 40, 60];
const DICE = [4, 6, 8, 10, 12, 20, 100];
const COUNTERS = [
  { k: 'poison', label: 'Poison', sym: 'Φ' },
  { k: 'energy', label: 'Energy', sym: 'EN' },
  { k: 'exp', label: 'Experience', sym: 'XP' },
  { k: 'rad', label: 'Rad', sym: 'RAD' },
];
const ORIENTS = ['auto', '0', '180', '90', '-90']; // auto = everyone faces their own edge of the table
const COALESCE_MS = 2000;
const HOLD_MS = 400;

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}
function rand(n) { // integer in [0, n)
  const buf = new Uint32Array(1);
  const limit = Math.floor(0x100000000 / n) * n;
  do { crypto.getRandomValues(buf); } while (buf[0] >= limit);
  return buf[0] % n;
}

/* ---------- State ---------- */
function defaults() {
  return {
    screen: 'setup',
    settings: { count: 4, teams: 2, thg: false, life: 40, commander: true, lifeTouched: false, cmdTouched: false, cmdLife: true, layout: '', orient: 'auto' },
    players: [], monarch: null, initiative: null, day: '', log: [], undo: [],
  };
}
let state = load();
function load() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE_KEY));
    if (s && s.settings && Array.isArray(s.players)) {
      const d = defaults();
      return Object.assign(d, s, { settings: Object.assign(d.settings, s.settings) });
    }
  } catch (e) { /* fall through to defaults */ }
  return defaults();
}
function save() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); return true; } catch (e) { return false; }
}

/* ---------- Profiles: a saved name with its colour or background ---------- */
const PROFILE_KEY = 'lifetracker.profiles';
let profiles = (() => {
  try { const a = JSON.parse(localStorage.getItem(PROFILE_KEY)); return Array.isArray(a) ? a.filter(x => x && x.name) : []; } catch (e) { return []; }
})();
function saveProfiles() {
  try { localStorage.setItem(PROFILE_KEY, JSON.stringify(profiles)); return true; } catch (e) { return false; }
}

const seatCount = () => (state.settings.thg ? state.settings.teams : state.settings.count);
const poisonLimit = () => (state.settings.thg ? 15 : 10);
const pname = p => p.heads.map(h => h.name).join(' & ');
// every commander a player or team brings: one per head, two when that head has a partner
function commanders(p) {
  const out = [], team = p.heads.length > 1;
  p.heads.forEach((h, i) => {
    if (!h.partner) return out.push({ key: i + 'a', label: h.name, short: h.name });
    ['a', 'b'].forEach((slot, j) => {
      const named = (h.cmdNames || [])[j] || '', tag = j ? 'B' : 'A';
      const label = named || `${h.name} ${tag}`;
      out.push({ key: i + slot, label, short: team ? label : named || tag });
    });
  });
  return out;
}

// A name and a colour nobody at the table is using yet.
function spareName(used) {
  const pre = state.settings.thg ? 'P' : 'Player ';
  for (let k = 1; ; k++) if (!used.has(pre + k)) { used.add(pre + k); return pre + k; }
}
function spareColor(used, i) {
  const c = COLORS.find(c => !used.has(c)) || COLORS[i % COLORS.length];
  used.add(c);
  return c;
}
function freshPlayer(i, names, colors) {
  const heads = state.settings.thg ? 2 : 1;
  return {
    id: i, heads: Array.from({ length: heads }, () => ({ name: spareName(names), partner: false })),
    color: spareColor(colors, i), bg: null, life: state.settings.life, cmd: {}, c: {},
  };
}

/* ---------- Seats ----------
   Players are stored in seat order, and each layout numbers its seats differently, so a change in the
   number of players or in the layout would move people round the table. Instead everyone is matched to
   the new seat nearest to where they already sit, and only a new player takes whatever seat is left. */
function seatCentres(n, kind) {
  const L = buildLayout(n, kind, isLandscape(), 'auto'), { w, h } = appSize();
  const sum = a => a.reduce((x, y) => x + y, 0);
  const mid = (a, i, span) => (sum(a.slice(0, i)) + sum(a.slice(i, i + span)) / 2) / sum(a);
  return L.seats.map(([r, c, rs, cs, rot]) => [mid(L.cols, c, cs) * w, mid(L.rows, r, rs) * h, rot]);
}
const tableKind = n => (layoutOptions(n).includes(state.kind) ? state.kind : layoutKind(n)); // the layout the players are sitting in now
// plan[newSeat] = the old seat whose player sits there, or null for a new player
function seatPlan(oldN, oldKind, n, kind, keep) {
  const from = seatCentres(oldN, oldKind), to = seatCentres(n, kind);
  const used = Array(n).fill(false), pick = [];
  let best = [], bestCost = Infinity;
  (function go(i, cost) {
    if (cost >= bestCost) return;
    if (i === keep.length) { bestCost = cost; best = pick.slice(); return; }
    const [x, y, rot] = from[keep[i]];
    const turned = (Math.max(innerWidth, innerHeight) * 0.4) ** 2; // a seat facing another edge of the table is a poor match
    for (let seat = 0; seat < n; seat++) {
      if (used[seat]) continue;
      used[seat] = true; pick[i] = seat;
      go(i + 1, cost + (x - to[seat][0]) ** 2 + (y - to[seat][1]) ** 2 + (rot === to[seat][2] ? 0 : turned));
      used[seat] = false;
    }
  })(0, 0);
  const plan = Array(n).fill(null);
  keep.forEach((old, i) => { plan[best[i]] = old; });
  plan.cost = bestCost;
  return plan;
}
// The layout for n seats that moves the people staying the least; the current choice wins a tie.
function bestKind(n, drop) {
  const old = state.players.length, keep = keepers(n, drop), now = layoutKind(n);
  if (!old) return now;
  let best = now, bestCost = seatPlan(old, tableKind(old), n, now, keep).cost;
  for (const kind of layoutOptions(n)) {
    const cost = seatPlan(old, tableKind(old), n, kind, keep).cost;
    if (cost < bestCost - 1) { best = kind; bestCost = cost; }
  }
  return best;
}
// Who stays when there are fewer seats: seats nobody has set up go first, then the last ones.
function keepers(n, drop) {
  const ids = state.players.map((_, i) => i).filter(i => i !== drop);
  const untouched = p => !p.bg && p.heads.every(h => /^(Player |P)\d+$/.test(h.name));
  while (ids.length > n) {
    let k = ids.length - 1;
    for (let j = ids.length - 1; j >= 0; j--) if (untouched(state.players[ids[j]])) { k = j; break; }
    ids.splice(k, 1);
  }
  return ids;
}
function clearDeltas() {
  for (const k of Object.keys(deltas)) { clearTimeout(deltas[k].timer); delete deltas[k]; }
}
// Re-seat the game in progress: life, counters and commander damage travel with each player.
function applyPlan(plan) {
  const prev = state.players, to = {};
  plan.forEach((old, i) => { if (old != null) to[old] = i; });
  if (plan.length === prev.length && plan.every((old, i) => old === i)) return;
  const names = new Set(), colors = new Set();
  plan.forEach(old => { if (old != null) { prev[old].heads.forEach(h => names.add(h.name)); colors.add(prev[old].color); } });
  state.players = plan.map((old, i) => {
    if (old == null) return freshPlayer(i, names, colors);
    const pl = prev[old], cmd = {};
    for (const [k, v] of Object.entries(pl.cmd)) {
      const [src, ck] = k.split(':');
      if (to[src] != null) cmd[to[src] + ':' + ck] = v; // damage from a commander that has left the game is dropped
    }
    pl.id = i; pl.cmd = cmd;
    return pl;
  });
  const moved = v => (v != null && to[v] != null ? to[v] : null);
  state.monarch = moved(state.monarch); state.initiative = moved(state.initiative);
  for (const en of state.log) en.pid = to[en.pid] != null ? to[en.pid] : -1;
  state.undo = []; pending = null; // earlier snapshots are in the old seat order
  clearDeltas();
}
function reseatGame(n, kind, drop) {
  const s = state.settings, old = state.players.length;
  applyPlan(seatPlan(old, tableKind(old), n, kind, keepers(n, drop)));
  if (s.thg) s.teams = n; else s.count = n;
  s.layout = kind; state.kind = kind;
  save(); renderBoard();
}
const seatLimits = () => (state.settings.thg ? [2, 4] : [1, 8]);
function addPlayer() {
  const n = state.players.length + 1;
  if (n <= seatLimits()[1]) reseatGame(n, bestKind(n));
}
function removePlayer(pid) {
  const n = state.players.length - 1;
  if (n >= seatLimits()[0]) reseatGame(n, bestKind(n, pid), pid);
}
function swapSeats(a, b) {
  const plan = state.players.map((_, i) => (i === a ? b : i === b ? a : i));
  applyPlan(plan);
  save(); renderBoard();
}

function newGame() {
  const s = state.settings, n = seatCount(), heads = s.thg ? 2 : 1;
  const prev = state.players;
  const plan = prev.length ? seatPlan(prev.length, tableKind(prev.length), n, layoutKind(n), keepers(n)) : Array(n).fill(null);
  const names = new Set(), colors = new Set();
  for (const old of plan) {
    if (old == null) continue;
    colors.add(prev[old].color);
    if (prev[old].heads.length === heads) prev[old].heads.forEach(h => names.add(h.name));
  }
  state.players = plan.map((old, i) => {
    const fresh = old == null ? freshPlayer(i, names, colors) : null, was = fresh ? null : prev[old];
    return fresh || {
      id: i,
      heads: was.heads.length === heads ? was.heads : Array.from({ length: heads }, () => ({ name: spareName(names), partner: false })),
      color: was.color, bg: was.bg, life: s.life, cmd: {}, c: {},
    };
  });
  state.kind = layoutKind(n);
  clearGame();
}
function resetGame() {
  for (const p of state.players) { p.life = state.settings.life; p.cmd = {}; p.c = {}; }
  clearGame();
}
function clearGame() {
  clearDeltas();
  state.monarch = state.initiative = null;
  state.day = '';
  state.log = []; state.undo = [];
  pending = null;
}

const isDead = p => p.life <= 0 || (p.c.poison || 0) >= poisonLimit() || Object.values(p.cmd).some(v => v >= 21);
const maxCmd = p => Math.max(0, ...Object.values(p.cmd));

/* ---------- History / undo ---------- */
let pending = null; // { key, entry, t } — the log entry still being added to
function snapshot() {
  return JSON.stringify({
    players: state.players.map(p => ({ life: p.life, cmd: p.cmd, c: p.c })),
    monarch: state.monarch, initiative: state.initiative, logLen: state.log.length,
  });
}
function openEntry(key, pid, what, from) {
  const now = Date.now();
  if (pending && pending.key === key && now - pending.t < COALESCE_MS) { pending.t = now; return pending.entry; }
  state.undo.push(snapshot());
  if (state.undo.length > 40) state.undo.shift();
  const entry = { t: now, pid, what, from, to: from };
  state.log.push(entry);
  if (state.log.length > 200) state.log.shift();
  pending = { key, entry, t: now };
  return entry;
}
function undo() {
  const snap = state.undo.pop();
  if (!snap) return;
  const s = JSON.parse(snap);
  s.players.forEach((sp, i) => {
    const p = state.players[i];
    if (p) { p.life = sp.life; p.cmd = sp.cmd; p.c = sp.c; }
  });
  state.monarch = s.monarch; state.initiative = s.initiative;
  state.log.length = Math.min(state.log.length, s.logLen);
  pending = null;
  save(); refresh();
}

/* ---------- Mutations ---------- */
function getVal(p, act, key) {
  if (act === 'life') return p.life;
  if (act === 'cmd') return p.cmd[key] || 0;
  return p.c[key] || 0;
}
function describe(act, key) {
  if (act === 'life') return 'life';
  if (act === 'cmd') {
    const [from, ck] = key.split(':');
    const src = state.players[+from];
    const c = src && commanders(src).find(c => c.key === ck);
    return `cmdr damage from ${c ? c.label : '?'}`;
  }
  if (key.startsWith('tax')) return 'commander tax';
  const c = COUNTERS.find(c => c.k === key);
  return c ? c.label.toLowerCase() : key;
}
const deltas = {}; // pid -> { v, timer }
function bumpDelta(pid, d) {
  if (!d) return;
  const cur = deltas[pid] || (deltas[pid] = { v: 0, timer: 0 });
  cur.v += d;
  clearTimeout(cur.timer);
  cur.timer = setTimeout(() => { delete deltas[pid]; refresh(); }, COALESCE_MS);
}
function apply(pid, act, key, d) {
  const p = state.players[pid];
  if (!p) return;
  const cur = getVal(p, act, key);
  let next = cur + d;
  if (act !== 'life') next = Math.max(0, next);
  if (next === cur) return;
  const entry = openEntry(`${pid}|${act}|${key || ''}`, pid, describe(act, key), cur);
  if (act === 'life') { p.life = next; bumpDelta(pid, next - cur); lifeFx(pid, next - cur); }
  else if (act === 'cmd') {
    p.cmd[key] = next;
    if (state.settings.cmdLife) { p.life -= next - cur; bumpDelta(pid, cur - next); lifeFx(pid, cur - next); }
  } else p.c[key] = next;
  entry.to = next;
  save(); refresh();
}
// A red flash when a player loses life, a glow on the number when they gain it.
function lifeFx(pid, d) {
  const panel = $(`#board .panel[data-pid="${pid}"]`);
  if (!panel || !d) return;
  panel.classList.remove('fx-hit', 'fx-heal');
  void panel.offsetWidth; // restart the animation if one is already running
  panel.classList.add(d < 0 ? 'fx-hit' : 'fx-heal');
}
function toggleFlag(pid, flag) {
  const had = state[flag] === pid;
  openEntry(`${pid}|flag|${flag}|${Date.now()}`, pid, had ? `lost ${flag}` : `became ${flag === 'monarch' ? 'the monarch' : 'initiative holder'}`, null);
  state[flag] = had ? null : pid;
  pending = null;
  save(); refresh();
}

/* ---------- Layout ---------- */
// Layout kinds: full, stack (one above the other), cols (side by side), rows (single column),
// grid (pairs along the long edges), grid-bl/br/tl/tr (a grid with that corner left empty),
// bottom / top (a grid plus one player at that end), ends (a player at both ends).
function layoutOptions(n) {
  if (n === 1) return ['full'];
  if (n === 2) return ['stack', 'cols'];
  if (n % 2 === 0) return ['grid', 'ends'];
  const o = ['bottom', 'top', 'grid-bl', 'grid-br', 'grid-tl', 'grid-tr'];
  if (n === 3) o.push('rows');
  return o;
}
function layoutKind(n) {
  const opts = layoutOptions(n);
  return opts.includes(state.settings.layout) ? state.settings.layout : opts[0];
}
// Returns { cols, rows, seats, blank }: cols/rows are fr sizes, each seat is [row, col, rowSpan, colSpan, rotation]
// and blank is the [row, col] of an empty corner, if any. Layouts are written for a portrait screen and
// turned a quarter turn for landscape. orient 'auto' faces each player towards their own edge;
// any other value turns every panel the same way.
function buildLayout(n, kind, landscape, orient = 'auto') {
  let cols = 2, rows = [], seats = [], blank = null;
  if (kind === 'full') { cols = 1; rows = [1]; seats = [[0, 0, 1, 1, 0]]; }
  else if (kind === 'stack') { cols = 1; rows = [1, 1]; seats = [[1, 0, 1, 1, 0], [0, 0, 1, 1, 180]]; }
  else if (kind === 'rows') { cols = 1; rows = Array(n).fill(1); for (let i = 0; i < n; i++) seats.push([i, 0, 1, 1, 0]); }
  else if (kind === 'cols') { rows = [1]; seats = [[0, 0, 1, 1, 90], [0, 1, 1, 1, -90]]; }
  else {
    const top = kind === 'top' || kind === 'ends', bottom = kind === 'bottom' || kind === 'ends';
    const corner = kind.startsWith('grid-') ? kind.slice(5) : '';
    const side = (n - top - bottom + (corner ? 1 : 0)) / 2, off = top ? 1 : 0;
    const end = side === 1 && !(top && bottom) ? 1 : 0.8;
    rows = [...(top ? [end] : []), ...Array(side).fill(1), ...(bottom ? [end] : [])];
    if (corner) blank = [corner[0] === 't' ? 0 : side - 1, corner[1] === 'l' ? 0 : 1];
    const free = (r, c) => !(blank && blank[0] === r && blank[1] === c);
    // clockwise round the table, starting from the bottom
    if (bottom) seats.push([off + side, 0, 1, 2, 0]);
    for (let r = side - 1; r >= 0; r--) if (free(r, 0)) seats.push([off + r, 0, 1, 1, 90]);
    if (top) seats.push([0, 0, 1, 2, 180]);
    for (let r = 0; r < side; r++) if (free(r, 1)) seats.push([off + r, 1, 1, 1, -90]);
  }
  let L = { cols: Array(cols).fill(1), rows, seats, blank };
  if (landscape && n > 1) {
    const turn = { 90: 0, '-90': 180, 0: -90, 180: 90 };
    L = {
      cols: rows, rows: L.cols, blank: blank && [cols - blank[1] - 1, blank[0]],
      seats: seats.map(([r, c, rs, cs, rot]) => [cols - c - cs, r, cs, rs, turn[rot]]),
    };
  }
  if (orient !== 'auto') L.seats = L.seats.map(([r, c, rs, cs]) => [r, c, rs, cs, +orient]);
  return L;
}
// The real size of the app's area. An iPhone home-screen app installed with a see-through status bar
// (the page then runs underneath it, so the top safe-area inset is above zero) reports a window height
// that is one status bar short, which leaves a dead band at the bottom; there the screen's own size is used.
function safeTop() {
  const probe = el('div');
  probe.style.cssText = 'position:fixed;visibility:hidden;padding-top:var(--sat)';
  document.body.append(probe);
  const v = parseFloat(getComputedStyle(probe).paddingTop) || 0;
  probe.remove();
  return v;
}
function appSize() {
  let w = innerWidth, h = innerHeight;
  if (navigator.standalone === true && safeTop() > 0) {
    const long = Math.max(screen.width, screen.height), short = Math.min(screen.width, screen.height);
    const portrait = matchMedia('(orientation: portrait)').matches;
    w = Math.max(w, portrait ? short : long); h = Math.max(h, portrait ? long : short);
  }
  return { w, h };
}
function fitScreen() {
  document.documentElement.style.setProperty('--app-h', appSize().h + 'px');
  applyLayout();
}
const isLandscape = () => { const { w, h } = appSize(); return w > h; };
function currentLayout() {
  const n = state.players.length;
  return buildLayout(n, layoutKind(n), isLandscape(), ORIENTS.includes(state.settings.orient) ? state.settings.orient : 'auto');
}
const seatRotation = i => currentLayout().seats[i][4];

function applyLayout() {
  const board = $('#board');
  if (!state.players.length) return;
  const L = currentLayout();
  if (state.screen === 'game') state.kind = layoutKind(state.players.length);
  const fr = a => a.map(x => `minmax(0, ${x}fr)`).join(' ');
  board.style.gridTemplateColumns = fr(L.cols);
  board.style.gridTemplateRows = fr(L.rows);
  const cells = $$('.cell', board);
  cells.forEach((cell, i) => {
    const [r, c, rs, cs, rot] = L.seats[i];
    cell.style.gridArea = `${r + 1} / ${c + 1} / span ${rs} / span ${cs}`;
    const panel = cell.firstElementChild;
    panel.style.setProperty('--rot', rot + 'deg');
    panel.classList.toggle('side', Math.abs(rot) === 90);
  });
  $$('.blank', board).forEach(b => b.remove());
  if (L.blank) {
    const b = el('div', 'blank');
    b.style.gridArea = `${L.blank[0] + 1} / ${L.blank[1] + 1}`;
    board.append(b);
  }
  refresh(); // chip counts depend on the panel sizes just set
  placeMenuButton();
}
// Put the menu button on a line between panels, as near the middle as possible
// without covering anyone's name, badges or counter chips.
function placeMenuButton() {
  const btn = $('#menuBtn'), board = $('#board');
  const cells = $$('.cell', board);
  if (!cells.length) return;
  const B = board.getBoundingClientRect();
  // Aim for the middle of the table. Counter chips are avoided; a name that would sit under
  // the button is moved to its own player's left instead (see the end of this function).
  const panels = $$('.panel', board);
  panels.forEach(pn => pn.classList.remove('shift', 'shiftr'));
  const avoid = $$('.chip', board).map(e => e.getBoundingClientRect()).filter(r => r.width && r.height);
  const lines = [], g = (parseFloat(getComputedStyle(board).rowGap) || 0) / 2;
  for (const cell of cells) {
    const r = cell.getBoundingClientRect();
    // run along the middle of the gap between panels, so corners from neighbouring panels meet at one exact point
    const l = r.left - g, t = r.top - g, rt = r.right + g, bt = r.bottom + g;
    lines.push([l, t, rt, t], [l, bt, rt, bt], [l, t, l, bt], [rt, t, rt, bt]);
  }
  // the middle of the table itself (the panels), not of the screen: the insets differ top and bottom
  const rects = cells.map(c => c.getBoundingClientRect());
  const cx = (Math.min(...rects.map(r => r.left)) + Math.max(...rects.map(r => r.right))) / 2;
  const cy = (Math.min(...rects.map(r => r.top)) + Math.max(...rects.map(r => r.bottom))) / 2, edge = 34;
  // Covering a name costs a little (it can step aside) unless its panel is too narrow to make room.
  const names = panels.map(pn => ({ r: $('.namebar', pn).getBoundingClientRect(), cost: pn.clientWidth < 260 ? 1e6 : 40 }));
  const rad = btn.offsetWidth / 2 + 6;
  let best = null, bestD = Infinity;
  const blank = $('.blank', board); // an empty corner is the natural home for the button
  if (blank) { const r = blank.getBoundingClientRect(); best = [r.left + r.width / 2, r.top + r.height / 2]; }
  // pad = button radius plus breathing room; relax it rather than give up when the table is crowded
  for (const pad of [30, 24, 12]) {
    if (best) break;
    for (const [x1, y1, x2, y2] of lines) {
    const len = Math.hypot(x2 - x1, y2 - y1), steps = Math.max(1, Math.round(len / 6));
    for (let s = 0; s <= steps; s++) {
      const x = x1 + (x2 - x1) * s / steps, y = y1 + (y2 - y1) * s / steps;
      if (x < B.left + edge || x > B.right - edge || y < B.top + edge || y > B.bottom - edge) continue;
      if (avoid.some(r => x > r.left - pad && x < r.right + pad && y > r.top - pad && y < r.bottom + pad)) continue;
      let d = Math.hypot(x - cx, y - cy);
      let extra = 0;
      for (const { r, cost } of names) if (x > r.left - rad && x < r.right + rad && y > r.top - rad && y < r.bottom + rad) extra = Math.max(extra, cost);
      d += extra;
      if (d >= 1e6) continue;
      if (d < bestD) { bestD = d; best = [x, y]; }
    }
    }
  }
  if (best) {
    const [x, y] = best, pad = rad;
    for (const pn of panels) {
      const hit = () => {
        const r = $('.namebar', pn).getBoundingClientRect();
        return x > r.left - pad && x < r.right + pad && y > r.top - pad && y < r.bottom + pad;
      };
      // step aside to the player's left, or to their right if the button is on the left
      if (hit()) { pn.classList.add('shift'); if (hit()) pn.classList.replace('shift', 'shiftr'); }
    }
  }
  btn.classList.toggle('corner', !best);
  if (best) { btn.style.left = best[0] + 'px'; btn.style.top = best[1] + 'px'; btn.style.right = ''; }
  else { btn.style.left = ''; btn.style.right = 'max(10px, env(safe-area-inset-right))'; btn.style.top = 'max(10px, env(safe-area-inset-top))'; }
  dodgeMenuButton();
}
// An overlay inside a panel has its title and Done button along the panel's top edge, which is where
// the menu button sits for the panels around it. Make room at whichever end the button overlaps.
function dodgeMenuButton() {
  const m = $('#menuBtn').getBoundingClientRect();
  for (const head of $$('#board .overlay > header')) {
    head.classList.remove('dodge-l', 'dodge-r');
    const h = head.getBoundingClientRect();
    if (m.right < h.left || m.left > h.right || m.bottom < h.top || m.top > h.bottom) continue;
    const d = head.lastElementChild.getBoundingClientRect();
    const mc = [m.left + m.width / 2, m.top + m.height / 2], hc = [h.left + h.width / 2, h.top + h.height / 2];
    const dc = [d.left + d.width / 2, d.top + d.height / 2], sc = [2 * hc[0] - dc[0], 2 * hc[1] - dc[1]]; // the end opposite Done
    const near = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
    if (near(mc, hc) < Math.min(near(mc, dc), near(mc, sc))) continue; // button is over the empty middle
    head.classList.add(near(mc, dc) < near(mc, sc) ? 'dodge-r' : 'dodge-l');
  }
}
function layoutButtons(container, n, onPick) {
  container.textContent = '';
  const cur = layoutKind(n), orient = state.settings.orient;
  const edge = { 0: 'borderBottomWidth', 180: 'borderTopWidth', 90: 'borderLeftWidth', '-90': 'borderRightWidth' };
  const kinds = el('div', 'layouts');
  for (const kind of layoutOptions(n)) {
    const b = el('button', kind === cur ? 'on' : '');
    b.dataset.kind = kind;
    const L = buildLayout(n, kind, false, orient);
    const mini = el('div', 'mini');
    mini.style.gridTemplateColumns = L.cols.map(x => x + 'fr').join(' ');
    mini.style.gridTemplateRows = L.rows.map(x => x + 'fr').join(' ');
    for (const [r, c, rs, cs, rot] of L.seats) {
      const i = el('i');
      i.style.gridArea = `${r + 1} / ${c + 1} / span ${rs} / span ${cs}`;
      i.style[edge[rot]] = '3px'; // the thick edge is the bottom of that player's panel
      mini.append(i);
    }
    if (L.blank) { const i = el('i', 'gap'); i.style.gridArea = `${L.blank[0] + 1} / ${L.blank[1] + 1}`; mini.append(i); }
    b.append(mini);
    b.addEventListener('click', () => {
      if (state.screen === 'game') reseatGame(state.players.length, kind); // people stay where they are sitting
      else { state.settings.layout = kind; save(); }
      onPick();
    });
    kinds.append(b);
  }
  // which way the numbers face
  const turns = el('div', 'orients');
  for (const o of ORIENTS) {
    const b = el('button', o === orient ? 'on' : '');
    b.dataset.orient = o;
    if (o === 'auto') b.textContent = 'Auto';
    else { const g = el('span', 'glyph', '40'); g.style.transform = `rotate(${o}deg)`; b.append(g); }
    b.setAttribute('aria-label', o === 'auto' ? 'Each player faces their own edge' : `All numbers turned ${o} degrees`);
    b.addEventListener('click', () => { state.settings.orient = o; save(); onPick(); });
    turns.append(b);
  }
  container.append(kinds, turns);
}

/* ---------- Board rendering ---------- */
function halves(act, key, pid) {
  return [1, -1].map(d => {
    const b = el('button', 'half ' + (d > 0 ? 'up' : 'down'));
    b.dataset.act = act; b.dataset.key = key || ''; b.dataset.pid = pid; b.dataset.d = d;
    b.setAttribute('aria-label', (d > 0 ? 'Increase ' : 'Decrease ') + describe(act, key || ''));
    return b;
  });
}
function paint(node, p) {
  node.style.background = p.bg
    ? `linear-gradient(rgba(0,0,0,.25), rgba(0,0,0,.5)), url("${p.bg.src.replace(/"/g, '%22')}") center / cover`
    : p.color;
}
function renderBoard() {
  const board = $('#board');
  board.textContent = '';
  closeOverlays();
  for (const p of state.players) {
    const cell = el('div', 'cell');
    const panel = el('div', 'panel');
    panel.dataset.pid = p.id;
    paint(panel, p);
    panel.append(...halves('life', '', p.id));

    const readout = el('div', 'readout');
    readout.append(el('div', 'life'), el('div', 'delta'));
    panel.append(readout);

    const bar = el('div', 'namebar');
    const name = el('button', 'namebtn', pname(p));
    name.dataset.edit = p.id;
    bar.append(name, el('span', 'badges'));
    panel.append(bar, el('div', 'chips'));
    if (p.bg && p.bg.credit) panel.append(el('div', 'credit', p.bg.credit));

    cell.append(panel);
    board.append(cell);
  }
  refresh();
  applyLayout();
}

// Commander damage and counters open over the player's own panel. When there are too many
// commanders to fit there comfortably (partners, Two-Headed Giant) the view takes the whole screen instead.
function openOverlay(panel, kind) {
  closeOverlays(+panel.dataset.pid);
  const pid = +panel.dataset.pid;
  const me = state.players[pid];
  const ov = el('div', 'overlay');
  ov.dataset.pid = pid;
  const head = el('header');
  const title = el('span', '', kind === 'cmd' ? 'Commander damage' : 'Counters');
  head.append(title);
  const done = el('button', '', 'Done'); done.dataset.closeOverlay = '1';
  head.append(done);

  const tile = (act, key, label) => {
    const t = el('div', 'tile');
    t.append(...halves(act, key, pid));
    const info = el('div', 'tinfo');
    info.append(el('div', 'tlabel', label));
    const v = el('div', 'tval'); v.dataset.val = act; v.dataset.key = key;
    info.append(v);
    t.append(info);
    return t;
  };
  const toggle = (flag, label) => {
    const t = el('div', 'tile toggle'); t.dataset.flagTile = flag;
    const b = el('button'); b.dataset.flag = flag;
    b.append(el('span', '', label), el('small'));
    t.append(b);
    return t;
  };

  // groups: [{ title, color, tiles }] — one per opponent for commander damage
  const groups = [];
  if (kind === 'cmd') {
    for (const o of state.players) {
      if (o.id === pid) continue;
      const cs = commanders(o);
      groups.push({ title: cs.length > 1 ? pname(o) : '', owner: o, tiles: cs.map(c => tile('cmd', `${o.id}:${c.key}`, c.short)) });
    }
  } else {
    const all = COUNTERS.map(c => tile('c', c.k, c.label));
    if (state.settings.commander) {
      const mine = commanders(me);
      for (const c of mine) all.push(tile('c', 'tax' + c.key, mine.length === 1 ? 'Cmdr tax' : 'Tax ' + c.short));
    }
    all.push(toggle('monarch', 'Monarch'), toggle('initiative', 'Initiative'));
    for (const t of all) groups.push({ title: '', tiles: [t] });
  }
  const total = groups.reduce((n, g) => n + g.tiles.length, 0);
  // Pick the number of rows that gives the biggest tiles, and stay inside the panel only if
  // those tiles are comfortable tap targets there; otherwise use the whole screen.
  const rot = seatRotation(pid), side = Math.abs(rot) === 90;
  const paired = groups.some(g => g.tiles.length > 1);
  const bestRows = (w, h) => {
    let rows = 1, size = 0;
    for (let r = 1; r <= 4; r++) {
      // partner pairs stay together, so they are dealt out by opponent and look best in even rows
      const cols = paired ? Math.ceil(groups.length / r) * 2 : Math.ceil(total / r);
      const s = Math.min(w / cols, ((h - 44) / r) * 0.75) * (paired && groups.length % r ? 0.6 : 1);
      if (s > size + 1) { size = s; rows = r; }
    }
    return { rows, size };
  };
  const inPanel = bestRows(panel.clientWidth, panel.clientHeight);
  const partners = kind === 'cmd' && total > 4 && paired; // pairs need the room to stay side by side
  const big = partners || inPanel.size < (kind === 'cmd' ? 80 : 64);
  const scr = appSize();
  const rowCount = big ? bestRows(side ? scr.h : scr.w, side ? scr.w : scr.h).rows : inPanel.rows;
  if (big && kind === 'cmd') title.textContent = `Commander damage to ${pname(me)}`;

  // keep each opponent's commanders together
  const rows = [[]];
  let acc = 0;
  const perRow = paired ? Math.ceil(groups.length / rowCount) : 0;
  for (const g of groups) {
    const row = rows[rows.length - 1];
    const full = paired ? row.length >= perRow : acc > 0 && acc + g.tiles.length / 2 > total / rowCount;
    if (rows.length < rowCount && full) { rows.push([]); acc = 0; }
    rows[rows.length - 1].push(g); acc += g.tiles.length;
  }
  const body = el('div', 'groups');
  for (const row of rows) {
    const r = el('div', 'grow');
    for (const g of row) {
      const box = el('div', 'group' + (g.owner ? ' owned' : ''));
      box.style.flexGrow = g.tiles.length;
      if (g.owner) paint(box, g.owner);
      if (g.title) box.append(el('div', 'gtitle', g.title));
      const inner = el('div', 'gtiles');
      inner.append(...g.tiles);
      box.append(inner);
      r.append(box);
    }
    body.append(r);
  }
  ov.append(head, body);

  if (big) { // a full-screen stage, turned to face this player
    const cell = el('div', 'cell fullcell');
    const stage = el('div', 'stage' + (side ? ' side' : ''));
    stage.style.setProperty('--rot', rot + 'deg');
    stage.append(ov); cell.append(stage);
    $('#game').append(cell);
  } else panel.append(ov);
  refresh();
  dodgeMenuButton();
}
function closeOverlays(pid) {
  for (const o of $$('.overlay')) {
    if (pid != null && +o.dataset.pid !== pid) continue;
    (o.closest('.fullcell') || o).remove();
  }
}

// The chips down a panel's left edge: commander damage, any counter that is above zero, and "more".
function chipList(p) {
  const list = [];
  if (state.settings.commander && state.players.length > 1) {
    const m = maxCmd(p);
    list.push({ id: 'cmd', open: 'cmd', sym: 'CMD', val: '', warn: m >= 21 });
  }
  for (const c of COUNTERS) {
    const v = p.c[c.k] || 0;
    if (v) list.push({ id: c.k, open: 'counters', sym: c.sym, val: v, warn: c.k === 'poison' && v >= poisonLimit() });
  }
  const taxes = commanders(p).map(c => p.c['tax' + c.key] || 0);
  if (taxes.some(Boolean)) list.push({ id: 'tax', open: 'counters', sym: 'TAX', val: taxes.join('/') });
  list.push({ id: 'more', open: 'counters', sym: '', val: '•••' });
  return list;
}
let lastShape = '';
function refresh() {
  for (const panel of $$('.panel')) {
    const p = state.players[+panel.dataset.pid];
    if (!p) continue;
    $('.life', panel).textContent = p.life;
    const d = deltas[p.id];
    $('.delta', panel).textContent = d && d.v ? (d.v > 0 ? '+' + d.v : '−' + Math.abs(d.v)) : '';
    panel.classList.toggle('dead', isDead(p));

    const badges = $('.badges', panel);
    badges.textContent = '';
    if (state.monarch === p.id) badges.append(el('span', 'badge', '♛'));
    if (state.initiative === p.id) badges.append(el('span', 'badge', 'INIT'));

    // only rebuild the chip buttons when the set changes, so a tap in progress is never lost
    const chips = $('.chips', panel), all = chipList(p);
    // Chips are as big as the panel allows (easy to hit on a tablet) and shrink only when there are many.
    const H = panel.clientHeight, W = panel.clientWidth, GAP = 8;
    const wideFont = Math.max(W * 0.06, Math.min(W * 0.08, 17)); // what the panel's width leaves room for beside the life total
    const prefH = Math.min(76, Math.max(34, Math.min(H * 0.2, W * 0.26, Math.min(27, wideFont) * 2.8)));
    const fontFor = h => Math.min(27, Math.max(12, Math.min(h * 0.5, wideFont)));
    const packedH = Math.max(26, Math.min(prefH, (H - 12 - (all.length - 1) * GAP) / all.length));
    // In a tall narrow panel the chips would sit on top of the centred life total, so there they
    // go above and below it instead. Judged on a three-digit total so they never jump mid-game.
    // Otherwise, if the total would still touch them, it is drawn a little smaller.
    const fullFont = Math.min(H * 0.4, W * 0.27);
    const fitFont = (W / 2 - Math.min(W * 0.03, 16) - fontFor(prefH) * 4.4 - 6) / 0.9; // three digits are about 1.66em wide
    const split = fitFont < fullFont * 0.62 && H > W * 1.2;
    const chipH = split ? prefH : packedH, chipFont = fontFor(chipH);
    const lifeFont = split ? fullFont : Math.max(fullFont * 0.5, Math.min(fullFont, fitFont));
    panel.style.setProperty('--life-size', lifeFont + 'px');
    panel.style.setProperty('--chip-h', chipH + 'px');
    panel.style.setProperty('--chip-f', chipFont + 'px');
    const step = chipH + GAP, top0 = $('.namebar', panel).offsetHeight + 2;
    const above = Math.max(0, Math.floor((H / 2 - lifeFont - top0 + 6) / step));
    const room = Math.max(2, split ? above + Math.floor((H / 2 - lifeFont) / step) : Math.floor(H / step));
    const list = all.length > room ? [...all.slice(0, room - 1), { ...all[all.length - 1], val: '••• +' + (all.length - room) }] : all;
    const nTop = Math.min(above, list.length);
    const sig = list.map(c => c.id).join(',') + (split ? `|${nTop}|${top0}|${Math.round(H)}` : '');
    if (chips.dataset.sig !== sig) {
      chips.dataset.sig = sig;
      chips.textContent = '';
      chips.classList.toggle('split', split);
      chips.style.paddingTop = split ? top0 - 6 + 'px' : '';
      list.forEach((c, i) => {
        if (split && i === nTop) {
          const gap = el('div', 'chipgap');
          gap.style.height = Math.max(0, H / 2 + lifeFont - 6 - top0 - nTop * step) + 'px';
          chips.append(gap);
        }
        const b = el('button', 'chip'); b.dataset.open = c.open;
        b.append(el('small', '', c.sym), el('span'));
        chips.append(b);
      });
    }
    const btns = $$('.chip', chips);
    list.forEach((c, i) => {
      const b = btns[i];
      b.lastChild.textContent = c.val;
      b.classList.toggle('warn', !!c.warn);
    });

  }
  for (const ov of $$('.overlay')) {
    const p = state.players[+ov.dataset.pid];
    if (!p) continue;
    for (const v of $$('[data-val]', ov)) {
      const val = getVal(p, v.dataset.val, v.dataset.key);
      v.textContent = val;
      const lethal = (v.dataset.val === 'cmd' && val >= 21) || (v.dataset.key === 'poison' && val >= poisonLimit());
      v.closest('.tile').classList.toggle('lethal', lethal);
    }
    for (const t of $$('[data-flag-tile]', ov)) {
      const flag = t.dataset.flagTile, holder = state[flag];
      t.classList.toggle('on', holder === p.id);
      $('small', t).textContent = holder === p.id ? 'you — tap to drop' : holder != null && state.players[holder] ? `held by ${pname(state.players[holder])}` : 'tap to take';
    }
  }
  const shape = $$('#board .chips').map(c => c.dataset.sig).join('|') + `|${state.monarch}|${state.initiative}`;
  if (shape !== lastShape) { lastShape = shape; placeMenuButton(); }
  const mb = $('#menuBtn');
  mb.classList.toggle('day', state.day === 'day');
  mb.classList.toggle('night', state.day === 'night');
}

function flash(pid, big, small, win, ms = 4000) {
  const panel = $(`.panel[data-pid="${pid}"]`);
  if (!panel) return;
  $$('.flash', panel).forEach(f => f.remove());
  const f = el('div', 'flash' + (win ? ' win' : ''));
  f.append(el('b', '', big), el('span', '', small));
  panel.append(f);
  setTimeout(() => f.remove(), ms);
}

/* ---------- Press handling: tap = 1, hold = keep counting by 1 ---------- */
const presses = new Map(); // pointerId -> { btn, timer, held, n }
function fire(btn) {
  const d = +btn.dataset.d, key = btn.dataset.key;
  apply(+btn.dataset.pid, btn.dataset.act, key, key.startsWith('tax') ? d * 2 : d);
}
function endPress(e, commit) {
  const pr = presses.get(e.pointerId);
  if (!pr) return;
  presses.delete(e.pointerId);
  clearTimeout(pr.timer);
  pr.btn.classList.remove('pressed');
  if (commit && !pr.held) fire(pr.btn);
}
/* ---------- Drag a player to another seat ----------
   Hold a player's name and drag it onto another player to swap seats. "Rearrange seats" in the menu
   makes the whole panel draggable until Done is tapped. */
let arranging = false, drag = null, nameHold = 0, skipClick = false;
function setArranging(on) {
  arranging = on;
  $('#game').classList.toggle('arranging', on);
  $('#arrangeBar').hidden = !on;
  if (on) closeOverlays();
}
const panelAt = (x, y) => document.elementsFromPoint(x, y).map(n => n.closest('#board .panel')).find(Boolean) || null;
function startDrag(pid, e) {
  const p = state.players[pid];
  if (!p || drag) return;
  closeOverlays();
  const ghost = el('div', 'dragghost', pname(p));
  paint(ghost, p);
  ghost.style.setProperty('--rot', seatRotation(pid) + 'deg');
  document.body.append(ghost);
  drag = { pid, ghost, pointer: e.pointerId, over: null };
  $(`#board .panel[data-pid="${pid}"]`).classList.add('lifted');
  $('#game').classList.add('dragging');
  moveDrag(e);
}
function moveDrag(e) {
  if (!drag || e.pointerId !== drag.pointer) return;
  drag.ghost.style.left = e.clientX + 'px'; drag.ghost.style.top = e.clientY + 'px';
  const panel = panelAt(e.clientX, e.clientY), over = panel && +panel.dataset.pid !== drag.pid ? +panel.dataset.pid : null;
  if (over === drag.over) return;
  drag.over = over;
  $$('#board .panel').forEach(pn => pn.classList.toggle('droptarget', over != null && +pn.dataset.pid === over));
}
function endDrag(e, commit) {
  clearTimeout(nameHold);
  if (!drag || (e && e.pointerId !== drag.pointer)) return;
  const { pid, over, ghost } = drag;
  drag = null;
  document.body.removeChild(ghost);
  $('#game').classList.remove('dragging');
  $$('#board .panel').forEach(pn => pn.classList.remove('lifted', 'droptarget'));
  skipClick = true; setTimeout(() => { skipClick = false; }, 350); // the lift of the finger is not a tap on the name
  if (commit && over != null) swapSeats(pid, over);
}

function onBoardDown(e) {
  const panel = e.target.closest('#board .panel');
  if (arranging) { e.preventDefault(); if (panel) startDrag(+panel.dataset.pid, e); return; }
  const nameBtn = e.target.closest('.namebtn');
  if (nameBtn && state.players.length > 1) {
    clearTimeout(nameHold);
    nameHold = setTimeout(() => startDrag(+nameBtn.dataset.edit, e), 350);
    return;
  }
  const btn = e.target.closest('.half');
  if (!btn) return;
  e.preventDefault();
  const pr = { btn, timer: 0, held: false, n: 0 };
  btn.classList.add('pressed');
  const life = btn.dataset.act === 'life';
  const repeat = () => {
    pr.held = true;
    pr.n++;
    fire(btn);
    // life starts at a readable pace and speeds up once the hold is clearly deliberate
    pr.timer = setTimeout(repeat, life ? (pr.n < 8 ? 150 : 85) : 200);
  };
  pr.timer = setTimeout(repeat, HOLD_MS);
  presses.set(e.pointerId, pr);
}
function onBoardClick(e) {
  if (arranging || skipClick) return;
  const t = e.target;
  const host = t.closest('.overlay') || t.closest('.panel');
  if (!host) return;
  const open = t.closest('[data-open]');
  if (open) return openOverlay(host, open.dataset.open);
  if (t.closest('[data-close-overlay]')) return closeOverlays(+host.dataset.pid);
  const flag = t.closest('[data-flag]');
  if (flag) return toggleFlag(+host.dataset.pid, flag.dataset.flag);
  const edit = t.closest('[data-edit]');
  if (edit) return openEdit(+edit.dataset.edit);
}

/* ---------- Setup screen ---------- */
function modeDefaults() { // starting life and commander tracking that suit the chosen format
  const s = state.settings;
  if (!s.cmdTouched && !s.thg) s.commander = s.count >= 2;
  if (!s.lifeTouched) s.life = s.thg ? (s.commander ? 60 : 30) : (s.commander ? 40 : 20);
}
function renderSetup() {
  const s = state.settings;
  $('#countLabel').textContent = s.thg ? 'Teams' : 'Players';
  $('#thgToggle').checked = s.thg;
  const countSeg = $('#countSeg'); countSeg.textContent = '';
  for (let n = s.thg ? 2 : 1; n <= (s.thg ? 4 : 8); n++) {
    const b = el('button', n === seatCount() ? 'on' : '', n); b.dataset.count = n; countSeg.append(b);
  }
  const lifeSeg = $('#lifeSeg'); lifeSeg.textContent = '';
  for (const n of LIFE_PRESETS) {
    const b = el('button', n === s.life ? 'on' : '', n); b.dataset.life = n; lifeSeg.append(b);
  }
  const custom = $('#lifeCustom');
  if (document.activeElement !== custom) custom.value = LIFE_PRESETS.includes(s.life) ? '' : s.life;
  $('#cmdToggle').checked = s.commander;
  layoutButtons($('#layoutSeg'), seatCount(), renderSetup);
  $('#resumeBtn').hidden = !state.players.length;
}
function show(screen) {
  setArranging(false);
  state.screen = screen;
  $('#setup').hidden = screen !== 'setup';
  $('#game').hidden = screen !== 'game';
  if (screen === 'setup') renderSetup(); else renderBoard();
  keepAwake();
  save();
}

/* ---------- Menu sheet ---------- */
let menuTab = 'dice';
function showTab(tab) {
  menuTab = tab;
  $$('#menuTabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
  $$('#menu .pane').forEach(pane => { pane.hidden = pane.dataset.pane !== tab; });
}
function playerButton(p) {
  const b = el('button'), dot = el('i');
  paint(dot, p);
  b.append(dot, el('span', '', pname(p)));
  return b;
}
function openMenu() {
  showTab(menuTab);
  const [least, most] = seatLimits(), n = state.players.length, who = state.settings.thg ? 'team' : 'player';
  $('#addBtn').textContent = `Add a ${who}`; $('#addBtn').disabled = n >= most;
  $('#removeToggle').textContent = `Remove a ${who}`; $('#removeToggle').disabled = n <= least;
  $('#arrangeBtn').disabled = n < 2;
  const rl = $('#removeList'); rl.textContent = ''; rl.hidden = true;
  for (const p of state.players) {
    const b = playerButton(p);
    b.addEventListener('click', () => confirmTap(b, () => { removePlayer(p.id); openMenu(); }));
    rl.append(b);
  }
  $('#undoBtn').disabled = !state.undo.length;
  $('#cmdLifeToggle').checked = state.settings.cmdLife;
  $$('#daySeg button').forEach(b => b.classList.toggle('on', b.dataset.day === state.day));
  layoutButtons($('#menuLayoutSeg'), state.players.length, () => { applyLayout(); openMenu(); });
  $('#menuLayoutSeg').previousElementSibling.hidden = state.players.length < 2;
  const log = $('#log'); log.textContent = '';
  const entries = state.log.slice(-60).reverse();
  if (!entries.length) log.append(el('li', 'empty', 'Nothing yet.'));
  for (const en of entries) {
    const li = el('li');
    const p = state.players[en.pid];
    const tm = new Date(en.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    li.append(el('time', '', tm));
    let text = `${p ? pname(p) : '?'} — ${en.what}`;
    if (en.from != null) {
      const diff = en.to - en.from;
      text += ` ${en.from} → ${en.to} (${diff > 0 ? '+' : '−'}${Math.abs(diff)})`;
    }
    li.append(el('span', '', text));
    log.append(li);
  }
  $('#menu').hidden = false;
}
function closeSheets() { $('#menu').hidden = true; $('#edit').hidden = true; hideKb(); }

let rollTimer = 0;
// One smooth motion from throw to rest: the lift, the spin and the shadow are separate layers that
// each run a single animation, so nothing snaps. The die's number changes ever more slowly as it
// settles; the coin is a real two-sided disc, so it needs no swapping at all.
function startRoll(kind, build, label) {
  const stage = $('.roll-stage'), sub = $('#rollOut .roll-sub');
  clearTimeout(rollTimer);
  const main = el('div', 'roll-main ' + kind);
  build(main);
  stage.replaceChild(main, $('.roll-main', stage)); // a fresh element restarts every animation cleanly
  stage.classList.remove('rolling');
  void stage.offsetWidth;
  stage.classList.add('rolling');
  sub.textContent = label;
  return main;
}
const SPIN_STEPS = [45, 45, 50, 55, 65, 80, 100, 125, 155]; // ms between number changes, slowing down
function rollDie(sides) {
  const v = rand(sides) + 1;
  let face;
  const main = startRoll('die d' + sides, m => { face = el('span', 'face', rand(sides) + 1); m.append(face); }, `d${sides}`);
  let i = 0;
  const tick = () => {
    if (i >= SPIN_STEPS.length) { face.textContent = v; main.dataset.result = v; return; }
    let n; do { n = rand(sides) + 1; } while (sides > 1 && n === +face.textContent); // always a visible change
    face.textContent = n;
    rollTimer = setTimeout(tick, SPIN_STEPS[i++]);
  };
  tick();
}
function flipCoin() {
  const heads = rand(2) === 0;
  const main = startRoll('coin', m => {
    const disc = el('div', 'disc');
    disc.style.setProperty('--end', (heads ? 1800 : 1980) + 'deg'); // five turns, plus a half for tails
    disc.append(el('span', 'side heads', 'H'), el('span', 'side tails', 'T'));
    m.append(disc);
  }, 'Coin flip');
  rollTimer = setTimeout(() => { main.dataset.result = heads ? 'H' : 'T'; $('#rollOut .roll-sub').textContent = heads ? 'Heads' : 'Tails'; }, 900);
}
function pickPlayer() {
  closeSheets();
  flash(state.players[rand(state.players.length)].id, '★', 'You were picked', true);
}
function rollOff() {
  closeSheets();
  let rolls, top;
  do { // re-roll until there is a single highest roll
    rolls = state.players.map(() => rand(20) + 1);
    top = Math.max(...rolls);
  } while (rolls.filter(r => r === top).length > 1 && state.players.length > 1);
  state.players.forEach((p, i) => flash(p.id, rolls[i], rolls[i] === top ? 'Highest roll' : 'd20', rolls[i] === top, 6000));
}
function confirmTap(btn, action) {
  const label = $('span', btn) || btn; // buttons with an icon keep it: only the wording changes
  if (btn.classList.contains('confirming')) {
    clearTimeout(btn._t); btn.classList.remove('confirming'); label.textContent = btn._label; action(); return;
  }
  btn._label = label.textContent;
  label.textContent = 'Tap again';
  btn.classList.add('confirming');
  btn._t = setTimeout(() => { btn.classList.remove('confirming'); label.textContent = btn._label; }, 3000);
}

/* ---------- On-screen keyboard ----------
   The device's own keyboard always rises from the bottom of the screen, which is upside down or sideways
   for anyone sitting elsewhere. Text boxes in the player sheet turn it off (inputmode="none") and use this
   one instead: it is part of the sheet, so it faces the player and sits at their edge of the table. */
const KB_ROWS = { abc: ['qwertyuiop', 'asdfghjkl', '\u21e7zxcvbnm\u232b'], num: ['1234567890', "-'&.,!?:()", '\u232b'] };
let kbTarget = null, kbShift = false, kbLayer = 'abc', kbTimer = 0;
const isKbInput = t => !!t && !!t.matches && t.matches('#edit input[type=text]');
const kbWantsShift = inp => kbLayer === 'abc' && !inp.form && /(^|\s)$/.test(inp.value.slice(0, inp.selectionStart == null ? inp.value.length : inp.selectionStart));
function drawKb() {
  const kb = $('#kb'); kb.textContent = '';
  const key = (cls, text, kind) => { const k = el('div', 'key ' + cls, text); k.dataset.k = kind; return k; };
  for (const row of KB_ROWS[kbLayer]) {
    const r = el('div', 'kb-row');
    for (const ch of row) {
      if (ch === '\u21e7') r.append(key('wide' + (kbShift ? ' on' : ''), ch, 'shift'));
      else if (ch === '\u232b') r.append(key('wide', ch, 'back'));
      else r.append(key('', kbShift ? ch.toUpperCase() : ch, 'ch'));
    }
    kb.append(r);
  }
  const last = el('div', 'kb-row');
  last.append(key('layer', kbLayer === 'abc' ? '123' : 'ABC', 'layer'), key('space', 'space', 'space'),
    key('go', kbTarget && kbTarget.form ? 'Search' : 'Done', 'enter'));
  kb.append(last);
}
function showKb(inp) {
  kbTarget = inp; kbLayer = 'abc'; kbShift = kbWantsShift(inp);
  drawKb();
  $('#kb').hidden = false;
  $('#editStage').classList.add('typing');
  requestAnimationFrame(() => { if (kbTarget === inp) inp.scrollIntoView({ block: 'center' }); });
}
function hideKb() {
  clearTimeout(kbTimer);
  kbTarget = null;
  $('#kb').hidden = true;
  $('#editStage').classList.remove('typing');
}
function kbPress(kind, text) {
  const inp = kbTarget;
  if (!inp) return;
  if (document.activeElement !== inp) inp.focus();
  if (kind === 'shift') { kbShift = !kbShift; return drawKb(); }
  if (kind === 'layer') { kbLayer = kbLayer === 'abc' ? 'num' : 'abc'; kbShift = kbWantsShift(inp); return drawKb(); }
  if (kind === 'enter') {
    if (inp.form) inp.form.dispatchEvent(new Event('submit', { cancelable: true, bubbles: true })); else { inp.blur(); hideKb(); }
    return;
  }
  let a = inp.selectionStart == null ? inp.value.length : inp.selectionStart, b = inp.selectionEnd == null ? a : inp.selectionEnd;
  if (kind === 'back') {
    if (a === b) a = Math.max(0, a - 1);
    inp.setRangeText('', a, b, 'end');
  } else {
    if (inp.maxLength > 0 && inp.value.length - (b - a) + 1 > inp.maxLength) return;
    inp.setRangeText(kind === 'space' ? ' ' : text, a, b, 'end');
  }
  inp.dispatchEvent(new Event('input', { bubbles: true }));
  const was = kbShift;
  kbShift = kbWantsShift(inp);
  if (was !== kbShift) drawKb();
}
function initKb() {
  const kb = $('#kb');
  const stop = () => clearTimeout(kbTimer);
  kb.addEventListener('pointerdown', e => {
    e.preventDefault(); // the text box keeps the focus and its caret
    const k = e.target.closest('.key');
    if (!k) return;
    const kind = k.dataset.k, text = k.textContent;
    if (kind === 'enter') return; // acts when the finger lifts (below), so the tap cannot fall through to whatever is underneath
    k.classList.add('down');
    setTimeout(() => k.classList.remove('down'), 130);
    kbPress(kind, text);
    stop();
    if (kind === 'back') { // hold to keep deleting
      const again = () => { kbPress('back'); kbTimer = setTimeout(again, 80); };
      kbTimer = setTimeout(again, 420);
    }
  });
  kb.addEventListener('mousedown', e => e.preventDefault());
  kb.addEventListener('click', e => { const k = e.target.closest('.key'); if (k && k.dataset.k === 'enter') kbPress('enter'); });
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) kb.addEventListener(ev, stop);
  document.addEventListener('focusin', e => { if (isKbInput(e.target)) showKb(e.target); });
  document.addEventListener('selectionchange', () => { // moving the caret can change whether a capital comes next
    if (!kbTarget) return;
    const want = kbWantsShift(kbTarget);
    if (want !== kbShift) { kbShift = want; drawKb(); }
  });
  document.addEventListener('focusout', () => setTimeout(() => { if (kbTarget && !isKbInput(document.activeElement)) hideKb(); }, 0));
}

/* ---------- Player edit sheet ---------- */
let editing = null;
function openEdit(pid) {
  editing = pid;
  const p = state.players[pid];
  const heads = $('#editHeads'); heads.textContent = '';
  p.heads.forEach((h, i) => {
    const name = el('input'); name.type = 'text'; name.maxLength = 16; name.value = h.name;
    name.autocomplete = 'off'; name.inputMode = 'none'; name.placeholder = p.heads.length > 1 ? `Teammate ${i + 1}` : 'Name'; name.dataset.head = i;
    heads.append(name);
    if (state.settings.commander) {
      const row = el('label', 'switch small'); row.style.marginTop = '0';
      const cb = el('input'); cb.type = 'checkbox'; cb.checked = h.partner; cb.dataset.partner = i;
      row.append(cb, el('span', '', 'Two commanders (partner / background)'));
      const names = el('div', 'cmdnames'); names.hidden = !h.partner;
      ['A', 'B'].forEach((tag, j) => {
        const inp = el('input'); inp.type = 'text'; inp.maxLength = 14; inp.autocomplete = 'off'; inp.inputMode = 'none';
        inp.placeholder = `Commander ${tag} (optional)`; inp.value = (h.cmdNames || [])[j] || '';
        inp.dataset.cmdName = `${i}:${j}`;
        names.append(inp);
      });
      cb.addEventListener('change', () => { names.hidden = !cb.checked; });
      heads.append(row, names);
    }
  });
  const sw = $('#editColors'); sw.textContent = '';
  for (const c of COLORS) {
    const b = el('button', c === p.color && !p.bg ? 'on' : ''); b.style.setProperty('--c', c); b.dataset.color = c; sw.append(b);
  }
  $('#artResults').textContent = ''; $('#artQuery').value = '';
  artMsg(p.bg ? 'Using an image. Pick a colour or "Remove image" to go back.' : '');
  // turn the sheet to face the player whose seat it belongs to
  const rot = seatRotation(pid), stage = $('#editStage');
  stage.style.setProperty('--rot', rot + 'deg');
  stage.classList.toggle('side', Math.abs(rot) === 90);
  profDeleting = false; $('#profMsg').textContent = '';
  drawProfiles();
  // seats: swap with someone, or leave the game
  const row = $('#swapRow'); row.textContent = '';
  for (const q of state.players) {
    if (q.id === pid) continue;
    const b = playerButton(q);
    b.addEventListener('click', () => { const me = editing; commitEdit(); swapSeats(me, q.id); closeSheets(); });
    row.append(b);
  }
  $('#seatBox').hidden = state.players.length < 2;
  $('#removeBtn').hidden = state.players.length <= seatLimits()[0];
  $('#edit').hidden = false;
  markBackground();
}
/* profiles in the player sheet */
let profDeleting = false;
function drawProfiles() {
  const box = $('#profiles'); box.textContent = '';
  if (!profiles.length) { profDeleting = false; box.append(el('span', 'hint', 'None yet. Set a name and a background, then save them to reuse next time.')); }
  for (const pr of profiles) {
    const b = el('button', profDeleting ? 'del' : ''), dot = el('i');
    paint(dot, pr);
    b.append(dot, el('span', '', pr.name));
    if (profDeleting) b.append(el('b', '', '\u2715'));
    b.addEventListener('click', () => (profDeleting ? deleteProfile(pr) : useProfile(pr)));
    box.append(b);
  }
  $('#profEdit').textContent = profDeleting ? 'Finished deleting' : 'Delete a profile';
  $('#profEdit').disabled = !profiles.length;
}
function useProfile(pr) {
  if (editing == null) return;
  const p = state.players[editing], inp = $('#editHeads [data-head="0"]');
  inp.value = pr.name; p.heads[0].name = pr.name;
  p.color = pr.color;
  setBackground(pr.bg || null);
  const name = $(`#board .panel[data-pid="${editing}"] .namebtn`);
  if (name) name.textContent = pname(p);
  $('#profMsg').textContent = `Loaded ${pr.name}.`;
}
function saveProfile() {
  if (editing == null) return;
  const p = state.players[editing], name = $('#editHeads [data-head="0"]').value.trim();
  if (!name) { $('#profMsg').textContent = 'Type a name first.'; return; }
  const before = profiles.slice(), at = profiles.findIndex(x => x.name.toLowerCase() === name.toLowerCase());
  const pr = { name, color: p.color, bg: p.bg || null };
  if (at >= 0) profiles[at] = pr; else profiles.push(pr);
  if (!saveProfiles()) { profiles = before; saveProfiles(); $('#profMsg').textContent = 'No room left to store that image. Delete a profile or use a smaller image.'; return; }
  drawProfiles();
  $('#profMsg').textContent = at >= 0 ? `Updated ${name}.` : `Saved ${name}.`;
}
function deleteProfile(pr) {
  profiles = profiles.filter(x => x !== pr);
  saveProfiles(); drawProfiles();
  $('#profMsg').textContent = `Deleted ${pr.name}.`;
}
function commitEdit() {
  if (editing == null) return;
  const p = state.players[editing];
  $$('#editHeads [data-head]').forEach(inp => {
    const i = +inp.dataset.head;
    const others = new Set(state.players.flatMap(q => q.heads.filter(h => h !== p.heads[i]).map(h => h.name)));
    p.heads[i].name = inp.value.trim() || spareName(others);
  });
  $$('#editHeads [data-partner]').forEach(cb => { p.heads[+cb.dataset.partner].partner = cb.checked; });
  $$('#editHeads [data-cmd-name]').forEach(inp => {
    const [i, j] = inp.dataset.cmdName.split(':').map(Number);
    (p.heads[i].cmdNames || (p.heads[i].cmdNames = ['', '']))[j] = inp.value.trim();
  });
  editing = null;
  save(); renderBoard();
}
const artMsg = text => { $('#artMsg').textContent = text; };
function setBackground(bg) {
  if (editing == null) return;
  const p = state.players[editing], old = p.bg;
  p.bg = bg;
  if (!save()) { p.bg = old; save(); artMsg('That image is too large to store. Try a smaller one.'); return; }
  markBackground();
  artMsg(bg ? 'Background set.' : '');
}
// Show which colour or image is in use, in the sheet and on the player's panel behind it.
function markBackground() {
  if (editing == null) return;
  const p = state.players[editing], out = $('#artResults');
  $$('#editColors button').forEach(b => b.classList.toggle('on', !p.bg && b.dataset.color === p.color));
  let found = false;
  for (const b of $$('button', out)) {
    const on = !!p.bg && b.dataset.src === p.bg.src;
    if (b.dataset.current && !on) out.removeChild(b); else b.classList.toggle('on', on);
    found = found || on;
  }
  if (p.bg && !found) out.prepend(artTile(p.bg, 'Current image', true)); // an upload, or an image chosen earlier
  const panel = $(`#board .panel[data-pid="${editing}"]`);
  if (panel) paint(panel, p);
}
function artTile(bg, title, current) {
  const b = el('button', current ? 'on' : '');
  b.style.backgroundImage = `url("${bg.src.replace(/"/g, '%22')}")`;
  b.title = title; b.dataset.src = bg.src;
  if (current) b.dataset.current = '1';
  b.addEventListener('click', () => setBackground(bg));
  return b;
}
function uploadBackground(file) {
  if (!file) return;
  const url = URL.createObjectURL(file), img = new Image();
  img.onload = () => { // shrink before storing so several players' images fit in browser storage
    const scale = Math.min(1, 900 / Math.max(img.width, img.height));
    const cv = document.createElement('canvas');
    cv.width = Math.round(img.width * scale); cv.height = Math.round(img.height * scale);
    cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
    URL.revokeObjectURL(url);
    setBackground({ src: cv.toDataURL('image/jpeg', 0.8), credit: '' });
  };
  img.onerror = () => { URL.revokeObjectURL(url); artMsg('Could not read that image.'); };
  img.src = url;
}
async function searchArt(query) {
  const out = $('#artResults'); out.textContent = '';
  if (!query) return;
  artMsg('Searching…');
  try {
    const res = await fetch('https://api.scryfall.com/cards/search?unique=art&q=' + encodeURIComponent(query), { headers: { Accept: 'application/json' } });
    if (res.status === 404) return artMsg('No cards found.');
    if (!res.ok) throw new Error(res.status);
    const cards = (await res.json()).data || [];
    let shown = 0;
    for (const card of cards) {
      const face = card.image_uris ? card : (card.card_faces || []).find(f => f.image_uris);
      if (!face) continue;
      out.append(artTile({ src: face.image_uris.art_crop, credit: `Art: ${face.artist || card.artist || 'unknown'}` }, `${card.name} — ${face.artist || card.artist || ''}`));
      if (++shown >= 12) break;
    }
    markBackground();
    artMsg(shown ? 'Tap an image to use it. Art via Scryfall.' : 'No art found.');
  } catch (e) {
    artMsg('Search failed. Check your connection and try again.');
  }
}

/* ---------- Updates ---------- */
// Reload at most once per reason, so a bad deploy can never cause a reload loop. The game is saved, so nothing is lost.
function reloadOnce(tag) {
  try {
    if (sessionStorage.getItem('reloaded') === tag) return false;
    sessionStorage.setItem('reloaded', tag);
  } catch (e) { return false; }
  location.reload();
  return true;
}
let lastCheck = 0;
// Returns true if a newer version was found (and a reload started), false if up to date, null if it could not check.
async function checkForUpdate(force) {
  if (!location.protocol.startsWith('http')) return null;
  if (!force && Date.now() - lastCheck < 60000) return false;
  lastCheck = Date.now();
  try {
    const res = await fetch('app.js?check=' + Date.now(), { cache: 'no-store' });
    if (!res.ok) return null;
    const m = (await res.text()).match(/const VERSION = '([^']+)'/);
    if (!m) return null;
    if (m[1] === VERSION) return false;
    if ('serviceWorker' in navigator) { const reg = await navigator.serviceWorker.getRegistration(); if (reg) reg.update().catch(() => {}); }
    return reloadOnce(m[1]);
  } catch (e) { return null; }
}

/* ---------- Keep the screen on ---------- */
// The screen wake lock is the proper way. The system drops it whenever the app goes to the background
// (and can refuse it, e.g. in Low Power Mode or in older installed web apps), so it is asked for again
// on every return and every touch. Where it cannot be had at all, a silent looping video does the job.
const AWAKE_VIDEO = 'data:video/mp4;base64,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AAAAAQAAAEUAAAACAAAAAQAAAEYAAAABAAAAAQAAAEcAAAACAAAAAQAAAEgAAAABAAAAAQAAAEkAAAACAAAAAQAAAEsAAAABAAAAAQAAAEwAAAACAAAAAQAAAE0AAAABAAAAAQAAAE4AAAACAAAAAQAAAE8AAAABAAAAAQAAAFAAAAACAAAAAQAAAFEAAAABAAAAAQAAAFIAAAACAAAAAQAAAFQAAAABAAAAAQAAAFUAAAACAAAAAQAAAFYAAAABAAAAAQAAAFcAAAACAAAAAQAAAFgAAAABAAAAAQAAAFkAAAACAAAAAQAAAFsAAAABAAAAAQAAAFwAAAACAAAAAQAAAF0AAAABAAAAAQAAAF4AAAACAAAAAQAAAF8AAAABAAAAAQAAAGAAAAACAAAAAQAAAGEAAAABAAAAAQAAAGIAAAACAAAAAQAAAGQAAAABAAAAAQAAAGUAAAACAAAAAQAAAoxzdHN6AAAAAAAAAAAAAACeAAAAFQAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAAEAAAABAAAAAQAAAGkc3RjbwAAAAAAAABlAAAQxAAAE1wAABNuAAATgAAAE40AABOeAAATqwAAE7wAABPJAAAT2gAAE+sAABP4AAAUCQAAFBYAABQnAAAUNAAAFEUAABRSAAAUYwAAFHQAABSBAAAUkgAAFJ8AABSwAAAUvQAAFM4AABTfAAAU7AAAFP0AABUKAAAVGwAAFSgAABU5AAAVRgAAFVcAABVoAAAVdQAAFYYAABWTAAAVpAAAFbEAABXCAAAV0wAAFeAAABXxAAAV/gAAFg8AABYcAAAWLQAAFjoAABZLAAAWXAAAFmkAABZ6AAAWhwAAFpgAABalAAAWtgAAFscAABbUAAAW5QAAFvIAABcDAAAXEAAAFyEAABcuAAAXPwAAF1AAABddAAAXbgAAF3sAABeMAAAXmQAAF6oAABe7AAAXyAAAF9kAABfmAAAX9wAAGAQAABgVAAAYIgAAGDMAABhEAAAYUQAAGGIAABhvAAAYgAAAGI0AABieAAAYrwAAGLwAABjNAAAY2gAAGOsAABj4AAAZCQAAGRYAABknAAAZOAAAGUUAAAAac2dwZAEAAAByb2xsAAAAAgAAAAH//wAAABxzYmdwAAAAAHJvbGwAAAABAAAAngAAAAEAAABidWR0YQAAAFptZXRhAAAAAAAAACFoZGxyAAAAAAAAAABtZGlyYXBwbAAAAAAAAAAAAAAAAC1pbHN0AAAAJal0b28AAAAdZGF0YQAAAAEAAAAATGF2ZjYwLjE2LjEwMAAAAAhmcmVlAAAIkW1kYXTeAgBMYXZjNjAuMzEuMTAyAAIwQA4AAAJwBgX//2zcRem95tlIt5Ys2CDZI+7veDI2NCAtIGNvcmUgMTY0IHIzMTA4IDMxZTE5ZjkgLSBILjI2NC9NUEVHLTQgQVZDIGNvZGVjIC0gQ29weWxlZnQgMjAwMy0yMDIzIC0gaHR0cDovL3d3dy52aWRlb2xhbi5vcmcveDI2NC5odG1sIC0gb3B0aW9uczogY2FiYWM9MCByZWY9MyBkZWJsb2NrPTE6MDowIGFuYWx5c2U9MHgxOjB4MTExIG1lPWhleCBzdWJtZT03IHBzeT0xIHBzeV9yZD0xLjAwOjAuMDAgbWl4ZWRfcmVmPTEgbWVfcmFuZ2U9MTYgY2hyb21hX21lPTEgdHJlbGxpcz0xIDh4OGRjdD0wIGNxbT0wIGRlYWR6b25lPTIxLDExIGZhc3RfcHNraXA9MSBjaHJvbWFfcXBfb2Zmc2V0PS0yIHRocmVhZHM9MSBsb29rYWhlYWRfdGhyZWFkcz0xIHNsaWNlZF90aHJlYWRzPTAgbnI9MCBkZWNpbWF0ZT0xIGludGVybGFjZWQ9MCBibHVyYXlfY29tcGF0PTAgY29uc3RyYWluZWRfaW50cmE9MCBiZnJhbWVzPTAgd2VpZ2h0cD0wIGtleWludD0yNTAga2V5aW50X21pbj01IHNjZW5lY3V0PTQwIGludHJhX3JlZnJlc2g9MCByY19sb29rYWhlYWQ9NDAgcmM9Y3JmIG1idHJlZT0xIGNyZj00MC4wIHFjb21wPTAuNjAgcXBtaW49MCBxcG1heD02OSBxcHN0ZXA9NCBpcF9yYXRpbz0xLjQwIGFxPTE6MS4wMACAAAAAC2WIhAR8mKAAItuAARggBwEYIAcAAAAGQZo4CPqAARggBwEYIAcAAAAGQZpUAj6gARggBwAAAAVBmmAR9QEYIAcBGCAHAAAABUGagBH1ARggBwAAAAVBmqAR9QEYIAcBGCAHAAAABUGawBH1ARggBwAAAAVBmuAR9QEYIAcBGCAHAAAABUGbABH1ARggBwEYIAcAAAAFQZsgEfUBGCAHAAAABUGbQBH1ARggBwEYIAcAAAAFQZtgEfUBGCAHAAAABUGbgBH1ARggBwEYIAcAAAAFQZugEfUBGCAHAAAABUGbwBH1ARggBwEYIAcAAAAFQZvgEfUBGCAHAAAABUGaABH1ARggBwEYIAcAAAAFQZogEfUBGCAHARggBwAAAAVBmkAR9QEYIAcAAAAFQZpgEfUBGCAHARggBwAAAAVBmoAR9QEYIAcAAAAFQZqgEfUBGCAHARggBwAAAAVBmsAR9QEYIAcAAAAFQZrgEfUBGCAHARggBwAAAAVBmwAR9QEYIAcBGCAHAAAABUGbIBH1ARggBwAAAAVBm0AR9QEYIAcBGCAHAAAABUGbYBH1ARggBwAAAAVBm4AR9QEYIAcBGCAHAAAABUGboBH1ARggBwAAAAVBm8AR9QEYIAcBGCAHAAAABUGb4BH1ARggBwAAAAVBmgAR9QEYIAcBGCAHAAAABUGaIBH1ARggBwEYIAcAAAAFQZpAEfUBGCAHAAAABUGaYBH1ARggBwEYIAcAAAAFQZqAEfUBGCAHAAAABUGaoBH1ARggBwEYIAcAAAAFQZrAEfUBGCAHAAAABUGa4BH1ARggBwEYIAcAAAAFQZsAEfUBGCAHARggBwAAAAVBmyAR9QEYIAcAAAAFQZtAEfUBGCAHARggBwAAAAVBm2AR9QEYIAcAAAAFQZuAEfUBGCAHARggBwAAAAVBm6AR9QEYIAcAAAAFQZvAEfUBGCAHARggBwAAAAVBm+AR9QEYIAcAAAAFQZoAEfUBGCAHARggBwAAAAVBmiAR9QEYIAcBGCAHAAAABUGaQBH1ARggBwAAAAVBmmAR9QEYIAcBGCAHAAAABUGagBH1ARggBwAAAAVBmqAR9QEYIAcBGCAHAAAABUGawBH1ARggBwAAAAVBmuAR9QEYIAcBGCAHAAAABUGbABH1ARggBwEYIAcAAAAFQZsgEfUBGCAHAAAABUGbQBH1ARggBwEYIAcAAAAFQZtgEfUBGCAHAAAABUGbgBH1ARggBwEYIAcAAAAFQZugEfUBGCAHAAAABUGbwBH1ARggBwEYIAcAAAAFQZvgEfUBGCAHAAAABUGaABH1ARggBwEYIAcAAAAFQZogEfUBGCAHARggBwAAAAVBmkAR9QEYIAcAAAAFQZpgEfUBGCAHARggBwAAAAVBmoAR9QEYIAcAAAAFQZqgEfUBGCAHARggBwAAAAVBmsAR9QEYIAcAAAAFQZrgEfUBGCAHARggBwAAAAVBmwAR9QEYIAcBGCAHAAAABUGbIBH1ARggBwAAAAVBm0AR9QEYIAcBGCAHAAAABUGbYBH1ARggBwAAAAVBm4AR9QEYIAcBGCAHAAAABUGboBH1ARggBwAAAAVBm8AR9QEYIAcBGCAHAAAABUGb4BH1ARggBwAAAAVBmgAR9QEYIAcBGCAHAAAABUGaIBH1ARggBwEYIAcAAAAFQZpAEfUBGCAHAAAABUGaYBH1ARggBwEYIAcAAAAFQZqAEfUBGCAHAAAABUGaoBH1ARggBwEYIAcAAAAFQZrAEfUBGCAHAAAABUGa4BH1ARggBwEYIAcAAAAFQZsAEfUBGCAHARggBwAAAAVBmyAR9QEYIAcAAAAFQZtAEfUBGCAHARggBwAAAAVBm2AR9QEYIAcAAAAFQZuAEfUBGCAHARggBwAAAAVBm6AR9QEYIAcAAAAFQZvAEfUBGCAHARggBwAAAAVBm+AR9QEYIAcAAAAFQZoAEfUBGCAHARggBwAAAAVBmiAR9QEYIAcBGCAHAAAABUGaQBD1ARggBwAAAAVBmmA/1AEYIAcBGCAH'; // 20 s of black with a silent sound track
let wakeLock = null, wakeVideo = null, wakeBusy = false, lockFailed = !('wakeLock' in navigator);
// The video takes over the device's sound, which pauses music, so it is a choice (Tools > "Video backup"):
// unset = only when the wake lock is refused or missing, true = always, false = never.
const needVideo = () => state.settings.awakeVideo === undefined ? lockFailed : state.settings.awakeVideo;
const videoOn = () => !!wakeVideo && !wakeVideo.paused;
function awakeState() { return videoOn() ? 'video' : wakeLock ? 'lock' : 'off'; }
function showAwake() {
  const l = $('#awakeLabel');
  if (!l) return;
  const how = [wakeLock && 'wake lock', videoOn() && 'video'].filter(Boolean).join(' + ');
  l.textContent = how ? `Screen stays on (${how})` : needVideo() ? 'Screen may dim — tap the screen once' : 'Screen may dim — turn on the video backup';
  $('#awakeVideoToggle').checked = needVideo();
}
function playWakeVideo() { // must run directly inside a touch handler the first time
  if (!needVideo() || document.visibilityState !== 'visible') { if (wakeVideo && !needVideo()) wakeVideo.pause(); return; }
  if (!wakeVideo) {
    wakeVideo = document.createElement('video');
    wakeVideo.setAttribute('playsinline', ''); wakeVideo.setAttribute('title', 'Life Tracker');
    wakeVideo.src = AWAKE_VIDEO;
    // jump back before the end rather than relying on looping, which lets some devices fall asleep
    wakeVideo.addEventListener('timeupdate', () => { if (wakeVideo.currentTime > 10) wakeVideo.currentTime = Math.random(); });
    wakeVideo.addEventListener('ended', () => { wakeVideo.currentTime = 0; wakeVideo.play().catch(() => {}); });
    for (const ev of ['playing', 'pause']) wakeVideo.addEventListener(ev, showAwake);
  }
  if (wakeVideo.paused) { const pr = wakeVideo.play(); if (pr) pr.catch(() => {}); }
}
async function keepAwake(fromTouch) {
  if (document.visibilityState !== 'visible') return;
  if (fromTouch === true || wakeVideo) playWakeVideo(); // before anything asynchronous, so the touch still counts
  if (wakeLock || wakeBusy || !('wakeLock' in navigator)) return showAwake();
  wakeBusy = true;
  try {
    const lock = await navigator.wakeLock.request('screen');
    wakeLock = lock; lockFailed = false;
    lock.addEventListener('release', () => { if (wakeLock === lock) wakeLock = null; showAwake(); keepAwake(); });
    if (wakeVideo && !needVideo()) wakeVideo.pause();
  } catch (e) { lockFailed = true; }
  wakeBusy = false;
  showAwake();
}

/* ---------- Wiring ---------- */
function init() {
  const board = $('#game');
  board.addEventListener('pointerdown', onBoardDown);
  board.addEventListener('pointerup', e => endPress(e, true));
  board.addEventListener('pointercancel', e => endPress(e, false));
  board.addEventListener('pointerleave', e => endPress(e, false), true);
  board.addEventListener('click', onBoardClick);
  document.addEventListener('contextmenu', e => e.preventDefault());
  document.addEventListener('gesturestart', e => e.preventDefault());
  addEventListener('resize', fitScreen);
  addEventListener('orientationchange', () => setTimeout(fitScreen, 250));
  addEventListener('pageshow', fitScreen);
  if ('ResizeObserver' in window) new ResizeObserver(() => applyLayout()).observe($('#board')); // catch late size changes
  fitScreen();
  document.addEventListener('visibilitychange', () => keepAwake());
  addEventListener('pageshow', () => keepAwake());
  addEventListener('focus', () => keepAwake());
  document.addEventListener('pointerup', () => keepAwake(true), true);
  document.addEventListener('touchend', () => keepAwake(true), true);
  keepAwake();

  // setup
  const s = state.settings;
  $('#countSeg').addEventListener('click', e => {
    const n = +(e.target.dataset.count || 0);
    if (!n) return;
    if (s.thg) s.teams = n; else s.count = n;
    if (state.players.length && state.players[0].heads.length === (s.thg ? 2 : 1)) s.layout = bestKind(n); // suggest the layout that keeps people in their seats
    modeDefaults(); renderSetup(); save();
  });
  $('#thgToggle').addEventListener('change', e => {
    s.thg = e.target.checked; s.lifeTouched = false;
    modeDefaults(); renderSetup(); save();
  });
  $('#lifeSeg').addEventListener('click', e => {
    const n = +(e.target.dataset.life || 0);
    if (!n) return;
    s.life = n; s.lifeTouched = true;
    $('#lifeCustom').value = '';
    renderSetup(); save();
  });
  $('#lifeCustom').addEventListener('input', e => {
    const n = Math.floor(+e.target.value);
    if (n >= 1 && n <= 999) { s.life = n; s.lifeTouched = true; renderSetup(); save(); }
  });
  $('#cmdToggle').addEventListener('change', e => {
    s.commander = e.target.checked; s.cmdTouched = true; s.lifeTouched = false;
    modeDefaults(); renderSetup(); save();
  });
  $('#startBtn').addEventListener('click', () => { newGame(); show('game'); });
  $('#resumeBtn').addEventListener('click', () => show('game'));

  // menu
  $('#menuBtn').addEventListener('click', openMenu);
  const diceRow = $('#diceRow');
  for (const d of DICE) { const b = el('button', '', 'd' + d); b.dataset.die = d; diceRow.append(b); }
  const coin = el('button', '', 'Coin'); coin.dataset.coin = '1'; diceRow.append(coin);
  diceRow.addEventListener('click', e => {
    if (e.target.dataset.die) rollDie(+e.target.dataset.die);
    else if (e.target.dataset.coin) flipCoin();
  });
  $('#pickBtn').addEventListener('click', pickPlayer);
  $('#rollOffBtn').addEventListener('click', rollOff);
  $('#daySeg').addEventListener('click', e => {
    if (e.target.dataset.day == null) return;
    state.day = e.target.dataset.day;
    $$('#daySeg button').forEach(b => b.classList.toggle('on', b.dataset.day === state.day));
    save(); refresh();
  });
  $('#undoBtn').addEventListener('click', () => { undo(); openMenu(); });
  $('#resetBtn').addEventListener('click', e => confirmTap(e.currentTarget, () => { resetGame(); save(); closeSheets(); renderBoard(); }));
  $('#newBtn').addEventListener('click', () => { closeSheets(); show('setup'); });
  $('#cmdLifeToggle').addEventListener('change', e => { s.cmdLife = e.target.checked; save(); });
  $('#awakeVideoToggle').addEventListener('change', e => { s.awakeVideo = e.target.checked; save(); keepAwake(true); });

  // sheets: close via button or tapping the backdrop
  for (const scrim of $$('.scrim')) {
    // A tap on the backdrop closes the sheet, but only if the touch began there: opening the keyboard
    // resizes the sheet under the finger, and that same tap must not count as a tap outside it.
    let downOn = null;
    scrim.addEventListener('pointerdown', e => { downOn = e.target; });
    scrim.addEventListener('click', e => {
      const backdrop = e.target === scrim || e.target.id === 'editStage';
      if (backdrop ? downOn !== e.target : !e.target.closest('[data-close]')) return;
      if (scrim.id === 'edit') commitEdit();
      closeSheets();
    });
  }
  $('#editColors').addEventListener('click', e => {
    const c = e.target.dataset.color;
    if (!c || editing == null) return;
    state.players[editing].color = c;
    setBackground(null);
  });
  $('#editHeads').addEventListener('keydown', e => { if (e.key === 'Enter') { commitEdit(); closeSheets(); } });
  $('#bgFile').addEventListener('change', e => { uploadBackground(e.target.files[0]); e.target.value = ''; });
  $('#bgClear').addEventListener('click', () => setBackground(null));
  $('#artForm').addEventListener('submit', e => { e.preventDefault(); $('#artQuery').blur(); searchArt($('#artQuery').value.trim()); });

  initKb();
  document.addEventListener('pointermove', moveDrag);
  document.addEventListener('pointerup', e => endDrag(e, true));
  document.addEventListener('pointercancel', e => endDrag(e, false));
  $('#arrangeBtn').addEventListener('click', () => { closeSheets(); setArranging(true); });
  $('#arrangeDone').addEventListener('click', () => setArranging(false));
  $('#menuTabs').addEventListener('click', e => { if (e.target.dataset.tab) showTab(e.target.dataset.tab); });
  $('#addBtn').addEventListener('click', () => { addPlayer(); openMenu(); });
  $('#removeToggle').addEventListener('click', () => { const rl = $('#removeList'); rl.hidden = !rl.hidden; });
  $('#profSave').addEventListener('click', saveProfile);
  $('#profEdit').addEventListener('click', () => { profDeleting = !profDeleting; drawProfiles(); });
  $('#removeBtn').addEventListener('click', e => confirmTap(e.currentTarget, () => { const me = editing; editing = null; removePlayer(me); closeSheets(); }));

  show(state.screen === 'game' && state.players.length ? 'game' : 'setup');

  $('#versionLabel').textContent = 'Version ' + VERSION;
  $('#updateBtn').addEventListener('click', async e => {
    const b = e.currentTarget;
    b.textContent = 'Checking…';
    const found = await checkForUpdate(true);
    b.textContent = found === null ? 'Could not check (offline?)' : found ? 'Updating…' : 'Up to date';
    setTimeout(() => { b.textContent = 'Check for updates'; }, 2500);
  });
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    const had = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (had) reloadOnce('sw'); });
    navigator.serviceWorker.register('sw.js').catch(() => {});
    // the app is checked on launch and again whenever it comes back to the foreground
    setTimeout(checkForUpdate, 1500);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkForUpdate(); });
  }
}
init();
