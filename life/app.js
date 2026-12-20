'use strict';

const STORE_KEY = 'lifetracker.v1';
const COLORS = ['#c0392b', '#2563a8', '#2e8b57', '#7d4bb3', '#c8621b', '#17858a', '#c2437a', '#55606e', '#a8860f', '#23262b'];
const LIFE_PRESETS = [20, 25, 30, 40];
const DICE = [4, 6, 8, 10, 12, 20, 100];
const COUNTERS = [
  { k: 'poison', label: 'Poison', sym: 'Φ' },
  { k: 'energy', label: 'Energy', sym: 'EN' },
  { k: 'exp', label: 'Experience', sym: 'XP' },
  { k: 'rad', label: 'Rad', sym: 'RAD' },
];
const COALESCE_MS = 2000;
const HOLD_MS = 450;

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
    settings: { count: 4, life: 40, commander: true, touched: false, cmdLife: true },
    players: [], monarch: null, initiative: null, day: '', log: [], undo: [],
  };
}
let state = load();
function load() {
  try {
    const s = JSON.parse(localStorage.getItem(STORE_KEY));
    if (s && s.settings && Array.isArray(s.players)) return Object.assign(defaults(), s);
  } catch (e) { /* fall through to defaults */ }
  return defaults();
}
function save() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(state)); } catch (e) { /* storage full or blocked */ }
}

function newGame() {
  const { count, life } = state.settings;
  const prev = state.players;
  state.players = Array.from({ length: count }, (_, i) => ({
    id: i,
    name: prev[i] ? prev[i].name : `Player ${i + 1}`,
    color: prev[i] ? prev[i].color : COLORS[i % COLORS.length],
    partner: prev[i] ? prev[i].partner : false,
    life, cmd: {}, c: {},
  }));
  state.monarch = state.initiative = null;
  state.day = '';
  state.log = []; state.undo = [];
  pending = null;
}
function resetGame() {
  for (const p of state.players) { p.life = state.settings.life; p.cmd = {}; p.c = {}; }
  state.monarch = state.initiative = null;
  state.day = '';
  state.log = []; state.undo = [];
  pending = null;
}

const isDead = p => p.life <= 0 || (p.c.poison || 0) >= 10 || Object.values(p.cmd).some(v => v >= 21);
const maxCmd = p => Math.max(0, ...Object.values(p.cmd));

/* ---------- History / undo ---------- */
let pending = null; // { key, entry, t } — the log entry still being added to
function snapshot() {
  return JSON.stringify({ players: state.players, monarch: state.monarch, initiative: state.initiative, logLen: state.log.length });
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
  // keep names/colours as they are now; restore only game values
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
    const [from, idx] = key.split(':').map(Number);
    const src = state.players[from];
    return `cmdr damage from ${src ? src.name : '?'}${src && src.partner ? (idx ? ' B' : ' A') : ''}`;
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
  if (act === 'life') { p.life = next; bumpDelta(pid, next - cur); }
  else if (act === 'cmd') {
    p.cmd[key] = next;
    if (state.settings.cmdLife) { p.life -= next - cur; bumpDelta(pid, cur - next); }
  } else p.c[key] = next;
  entry.to = next;
  save(); refresh();
}
function toggleFlag(pid, flag) {
  const p = state.players[pid];
  const had = state[flag] === pid;
  openEntry(`${pid}|flag|${flag}|${Date.now()}`, pid, had ? `lost ${flag}` : `became ${flag === 'monarch' ? 'the monarch' : 'initiative holder'}`, null);
  state[flag] = had ? null : pid;
  pending = null;
  save(); refresh();
  return p;
}

/* ---------- Layout ---------- */
// Seats are described for a portrait screen: [row, col, rowSpan, colSpan, rotation].
// Players sit along the two long edges, plus one at the bottom end when the count is odd.
function layoutFor(n) {
  if (n === 1) return { cols: 1, rows: [1], seats: [[0, 0, 1, 1, 0]], menu: null };
  if (n === 2) return { cols: 1, rows: [1, 1], seats: [[1, 0, 1, 1, 0], [0, 0, 1, 1, 180]], menu: 0.5 };
  const side = Math.floor(n / 2), odd = n % 2 === 1;
  const rows = Array(side).fill(1);
  if (odd) rows.push(side === 1 ? 1 : 0.8);
  const seats = [];
  for (let r = side - 1; r >= 0; r--) seats.push([r, 0, 1, 1, 90]);  // left edge, bottom to top
  for (let r = 0; r < side; r++) seats.push([r, 1, 1, 1, -90]);       // right edge, top to bottom
  if (odd) seats.push([side, 0, 1, 2, 0]);
  // put the menu button on the row boundary nearest the middle
  const total = rows.reduce((a, b) => a + b, 0);
  let acc = 0, best = 0.5, bestDist = 9;
  for (let i = 0; i < rows.length - 1; i++) {
    acc += rows[i];
    const f = acc / total;
    if (Math.abs(f - 0.5) < bestDist) { bestDist = Math.abs(f - 0.5); best = f; }
  }
  return { cols: 2, rows, seats, menu: best };
}
function seatRotation(i) {
  const n = state.players.length;
  const L = layoutFor(n);
  const landscape = innerWidth > innerHeight && n > 1;
  let rot = L.seats[i][4];
  if (landscape) rot = { 90: 0, '-90': 180, 0: -90, 180: 90 }[rot];
  return rot;
}
function applyLayout() {
  const board = $('#board');
  const n = state.players.length;
  if (!n) return;
  const L = layoutFor(n);
  const landscape = innerWidth > innerHeight && n > 1;
  const fr = a => a.map(x => `minmax(0, ${x}fr)`).join(' ');
  const colsFr = Array(L.cols).fill(1);
  board.style.gridTemplateColumns = fr(landscape ? L.rows : colsFr);
  board.style.gridTemplateRows = fr(landscape ? colsFr : L.rows);
  $$('.cell', board).forEach((cell, i) => {
    const [r, c, rs, cs] = L.seats[i];
    const rot = seatRotation(i);
    // landscape = the portrait layout turned a quarter turn anticlockwise
    cell.style.gridArea = landscape
      ? `${L.cols - c - cs + 1} / ${r + 1} / span ${cs} / span ${rs}`
      : `${r + 1} / ${c + 1} / span ${rs} / span ${cs}`;
    const panel = cell.firstElementChild;
    panel.style.setProperty('--rot', rot + 'deg');
    panel.classList.toggle('side', Math.abs(rot) === 90);
  });
  const btn = $('#menuBtn');
  if (L.menu == null) {
    btn.classList.add('corner');
    btn.style.left = ''; btn.style.right = 'max(12px, env(safe-area-inset-right))';
    btn.style.top = 'max(12px, env(safe-area-inset-top))';
  } else {
    btn.classList.remove('corner');
    btn.style.right = '';
    const cs = getComputedStyle(board);
    const pt = parseFloat(cs.paddingTop), pb = parseFloat(cs.paddingBottom), pl = parseFloat(cs.paddingLeft), pr = parseFloat(cs.paddingRight);
    const w = board.clientWidth - pl - pr, h = board.clientHeight - pt - pb;
    btn.style.left = (pl + w * (landscape ? L.menu : 0.5)) + 'px';
    btn.style.top = (pt + h * (landscape ? 0.5 : L.menu)) + 'px';
  }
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
function renderBoard() {
  const board = $('#board');
  board.textContent = '';
  for (const p of state.players) {
    const cell = el('div', 'cell');
    const panel = el('div', 'panel');
    panel.dataset.pid = p.id;
    panel.style.setProperty('--c', p.color);
    panel.append(...halves('life', '', p.id));

    const readout = el('div', 'readout');
    readout.append(el('div', 'life'), el('div', 'delta'));
    panel.append(readout);

    const name = el('button', 'namebtn', p.name);
    name.dataset.edit = p.id;
    panel.append(name, el('div', 'badges'));

    const chips = el('div', 'chips');
    if (state.settings.commander && state.players.length > 1) {
      const c = el('button', 'chip'); c.dataset.open = 'cmd'; c.dataset.chip = 'cmd'; chips.append(c);
    }
    const po = el('button', 'chip'); po.dataset.open = 'counters'; po.dataset.chip = 'poison'; chips.append(po);
    const more = el('button', 'chip'); more.dataset.open = 'counters'; more.dataset.chip = 'more'; chips.append(more);
    panel.append(chips);

    cell.append(panel);
    board.append(cell);
  }
  applyLayout();
  refresh();
}

function openOverlay(panel, kind) {
  closeOverlay(panel);
  const pid = +panel.dataset.pid;
  const me = state.players[pid];
  const ov = el('div', 'overlay');
  const head = el('header');
  head.append(el('span', '', kind === 'cmd' ? 'Commander damage taken' : 'Counters'));
  const done = el('button', '', 'Done'); done.dataset.closeOverlay = '1';
  head.append(done);
  const tiles = el('div', 'tiles');

  const addTile = (act, key, label, color) => {
    const t = el('div', 'tile');
    if (color) t.style.setProperty('--tc', color);
    t.append(...halves(act, key, pid));
    const info = el('div', 'tinfo');
    info.append(el('div', 'tlabel', label));
    const v = el('div', 'tval'); v.dataset.val = act; v.dataset.key = key;
    info.append(v);
    t.append(info);
    tiles.append(t);
  };
  const addToggle = (flag, label) => {
    const t = el('div', 'tile toggle'); t.dataset.flagTile = flag;
    const b = el('button'); b.dataset.flag = flag;
    b.append(el('span', '', label), el('small'));
    t.append(b); tiles.append(t);
  };

  if (kind === 'cmd') {
    for (const o of state.players) {
      if (o.id === pid) continue;
      if (o.partner) { addTile('cmd', `${o.id}:0`, o.name + ' A', o.color); addTile('cmd', `${o.id}:1`, o.name + ' B', o.color); }
      else addTile('cmd', `${o.id}:0`, o.name, o.color);
    }
  } else {
    for (const c of COUNTERS) addTile('c', c.k, c.label);
    if (state.settings.commander) {
      if (me.partner) { addTile('c', 'tax0', 'Tax A'); addTile('c', 'tax1', 'Tax B'); }
      else addTile('c', 'tax0', 'Cmdr tax');
    }
    addToggle('monarch', 'Monarch');
    addToggle('initiative', 'Initiative');
  }
  const n = tiles.children.length;
  tiles.style.gridTemplateColumns = `repeat(${n <= 4 ? n : Math.ceil(n / 2)}, minmax(0, 1fr))`;
  ov.append(head, tiles);
  panel.append(ov);
  refresh();
}
function closeOverlay(panel) { const o = $('.overlay', panel); if (o) o.remove(); }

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
    if (state.monarch === p.id) badges.append(el('span', 'badge', '♛ MONARCH'));
    if (state.initiative === p.id) badges.append(el('span', 'badge', 'INITIATIVE'));

    for (const chip of $$('.chip', panel)) {
      chip.textContent = '';
      if (chip.dataset.chip === 'cmd') {
        const m = maxCmd(p);
        chip.append(el('small', '', 'CMD'), document.createTextNode(m));
        chip.classList.toggle('warn', m >= 21);
      } else if (chip.dataset.chip === 'poison') {
        const v = p.c.poison || 0;
        chip.append(el('small', '', 'Φ'), document.createTextNode(v));
        chip.classList.toggle('warn', v >= 10);
      } else {
        const parts = COUNTERS.filter(c => c.k !== 'poison' && p.c[c.k]).map(c => [c.sym, p.c[c.k]]);
        const tax = (p.c.tax0 || 0) + (p.c.tax1 || 0);
        if (tax) parts.push(['TAX', p.partner ? `${p.c.tax0 || 0}/${p.c.tax1 || 0}` : tax]);
        if (!parts.length) chip.append(document.createTextNode('•••'));
        for (const [s, v] of parts) chip.append(el('small', '', s), document.createTextNode(v));
      }
    }
    for (const v of $$('[data-val]', panel)) {
      const val = getVal(p, v.dataset.val, v.dataset.key);
      v.textContent = val;
      const lethal = (v.dataset.val === 'cmd' && val >= 21) || (v.dataset.key === 'poison' && val >= 10);
      v.closest('.tile').classList.toggle('lethal', lethal);
    }
    for (const t of $$('[data-flag-tile]', panel)) {
      const flag = t.dataset.flagTile, holder = state[flag];
      t.classList.toggle('on', holder === p.id);
      $('small', t).textContent = holder === p.id ? 'you — tap to drop' : holder != null && state.players[holder] ? `held by ${state.players[holder].name}` : 'tap to take';
    }
  }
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

/* ---------- Press handling (tap = 1, hold = repeat) ---------- */
const presses = new Map(); // pointerId -> { btn, timer, held }
function stepFor(btn, held) {
  const d = +btn.dataset.d, act = btn.dataset.act, key = btn.dataset.key;
  if (act === 'life') return d * (held ? 10 : 1);
  if (key.startsWith('tax')) return d * 2;
  return d;
}
function fire(btn, held) {
  apply(+btn.dataset.pid, btn.dataset.act, btn.dataset.key, stepFor(btn, held));
}
function endPress(e, commit) {
  const pr = presses.get(e.pointerId);
  if (!pr) return;
  presses.delete(e.pointerId);
  clearTimeout(pr.timer);
  pr.btn.classList.remove('pressed');
  if (commit && !pr.held) fire(pr.btn, false);
}
function onBoardDown(e) {
  const btn = e.target.closest('.half');
  if (!btn) return;
  e.preventDefault();
  const pr = { btn, timer: 0, held: false };
  btn.classList.add('pressed');
  const repeat = () => {
    pr.held = true;
    fire(btn, true);
    pr.timer = setTimeout(repeat, btn.dataset.act === 'life' ? 450 : 160);
  };
  pr.timer = setTimeout(repeat, HOLD_MS);
  presses.set(e.pointerId, pr);
}
function onBoardClick(e) {
  const t = e.target;
  const panel = t.closest('.panel');
  if (!panel) return;
  const open = t.closest('[data-open]');
  if (open) return openOverlay(panel, open.dataset.open);
  if (t.closest('[data-close-overlay]')) return closeOverlay(panel);
  const flag = t.closest('[data-flag]');
  if (flag) return void toggleFlag(+panel.dataset.pid, flag.dataset.flag);
  const edit = t.closest('[data-edit]');
  if (edit) return openEdit(+edit.dataset.edit);
}

/* ---------- Setup screen ---------- */
function renderSetup() {
  const s = state.settings;
  const countSeg = $('#countSeg'); countSeg.textContent = '';
  for (let n = 1; n <= 8; n++) {
    const b = el('button', n === s.count ? 'on' : '', n); b.dataset.count = n; countSeg.append(b);
  }
  const lifeSeg = $('#lifeSeg'); lifeSeg.textContent = '';
  for (const n of LIFE_PRESETS) {
    const b = el('button', n === s.life ? 'on' : '', n); b.dataset.life = n; lifeSeg.append(b);
  }
  const custom = $('#lifeCustom');
  if (document.activeElement !== custom) custom.value = LIFE_PRESETS.includes(s.life) ? '' : s.life;
  $('#cmdToggle').checked = s.commander;
  $('#resumeBtn').hidden = !state.players.length;
}
function show(screen) {
  state.screen = screen;
  $('#setup').hidden = screen !== 'setup';
  $('#game').hidden = screen !== 'game';
  if (screen === 'setup') renderSetup(); else { renderBoard(); keepAwake(); }
  save();
}

/* ---------- Menu sheet ---------- */
function openMenu() {
  $('#undoBtn').disabled = !state.undo.length;
  $('#cmdLifeToggle').checked = state.settings.cmdLife;
  $$('#daySeg button').forEach(b => b.classList.toggle('on', b.dataset.day === state.day));
  const log = $('#log'); log.textContent = '';
  const entries = state.log.slice(-60).reverse();
  if (!entries.length) log.append(el('li', 'empty', 'Nothing yet.'));
  for (const en of entries) {
    const li = el('li');
    const p = state.players[en.pid];
    const tm = new Date(en.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    li.append(el('time', '', tm));
    let text = `${p ? p.name : '?'} — ${en.what}`;
    if (en.from != null) {
      const diff = en.to - en.from;
      text += ` ${en.from} → ${en.to} (${diff > 0 ? '+' : '−'}${Math.abs(diff)})`;
    }
    li.append(el('span', '', text));
    log.append(li);
  }
  $('#menu').hidden = false;
}
function closeSheets() { $('#menu').hidden = true; $('#edit').hidden = true; }

let rollTimer = 0;
function showRoll(result, label) {
  const main = $('.roll-main'), sub = $('.roll-sub');
  clearInterval(rollTimer);
  let ticks = 0;
  main.classList.add('rolling');
  sub.textContent = label;
  rollTimer = setInterval(() => {
    if (++ticks >= 7) {
      clearInterval(rollTimer);
      main.classList.remove('rolling');
      main.textContent = result.final;
    } else main.textContent = result.spin();
  }, 55);
}
function rollDie(sides) {
  const v = rand(sides) + 1;
  showRoll({ final: v, spin: () => rand(sides) + 1 }, `d${sides}`);
}
function flipCoin() {
  const faces = ['Heads', 'Tails'];
  showRoll({ final: faces[rand(2)], spin: () => faces[rand(2)] }, 'Coin flip');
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
  if (btn.classList.contains('confirming')) {
    clearTimeout(btn._t); btn.classList.remove('confirming'); btn.textContent = btn._label; action(); return;
  }
  btn._label = btn.textContent;
  btn.textContent = 'Tap again';
  btn.classList.add('confirming');
  btn._t = setTimeout(() => { btn.classList.remove('confirming'); btn.textContent = btn._label; }, 3000);
}

/* ---------- Player edit sheet ---------- */
let editing = null;
function openEdit(pid) {
  editing = pid;
  const p = state.players[pid];
  $('#editName').value = p.name;
  $('#editPartner').checked = p.partner;
  $('#editPartnerRow').hidden = !state.settings.commander;
  const sw = $('#editColors'); sw.textContent = '';
  for (const c of COLORS) {
    const b = el('button', c === p.color ? 'on' : ''); b.style.setProperty('--c', c); b.dataset.color = c; sw.append(b);
  }
  // turn the sheet to face the player whose seat it belongs to
  const rot = seatRotation(pid), card = $('#editCard');
  card.style.transform = rot ? `rotate(${rot}deg)` : '';
  card.style.width = Math.abs(rot) === 90 ? 'min(380px, calc(100vh - 24px))' : '';
  card.style.maxHeight = Math.abs(rot) === 90 ? 'calc(100vw - 24px)' : '';
  card.style.flex = Math.abs(rot) === 90 ? 'none' : '';
  $('#edit').hidden = false;
}
function commitEdit() {
  if (editing == null) return;
  const p = state.players[editing];
  p.name = $('#editName').value.trim() || `Player ${editing + 1}`;
  p.partner = $('#editPartner').checked;
  editing = null;
  save(); renderBoard();
}

/* ---------- Keep the screen on ---------- */
let wakeLock = null;
async function keepAwake() {
  if (!('wakeLock' in navigator) || state.screen !== 'game' || document.visibilityState !== 'visible') return;
  try { wakeLock = await navigator.wakeLock.request('screen'); } catch (e) { /* denied or unsupported */ }
}

/* ---------- Wiring ---------- */
function init() {
  const board = $('#board');
  board.addEventListener('pointerdown', onBoardDown);
  board.addEventListener('pointerup', e => endPress(e, true));
  board.addEventListener('pointercancel', e => endPress(e, false));
  board.addEventListener('pointerleave', e => endPress(e, false), true);
  board.addEventListener('click', onBoardClick);
  document.addEventListener('contextmenu', e => e.preventDefault());
  document.addEventListener('gesturestart', e => e.preventDefault());
  addEventListener('resize', applyLayout);
  document.addEventListener('visibilitychange', keepAwake);

  // setup
  $('#countSeg').addEventListener('click', e => {
    const n = +(e.target.dataset.count || 0);
    if (!n) return;
    const s = state.settings;
    s.count = n;
    if (!s.touched) { s.commander = n >= 3; s.life = n >= 3 ? 40 : 20; } // multiplayer defaults to Commander
    renderSetup(); save();
  });
  $('#lifeSeg').addEventListener('click', e => {
    const n = +(e.target.dataset.life || 0);
    if (!n) return;
    state.settings.life = n; state.settings.touched = true;
    $('#lifeCustom').value = '';
    renderSetup(); save();
  });
  $('#lifeCustom').addEventListener('input', e => {
    const n = Math.floor(+e.target.value);
    if (n >= 1 && n <= 999) { state.settings.life = n; state.settings.touched = true; renderSetup(); save(); }
  });
  $('#cmdToggle').addEventListener('change', e => {
    state.settings.commander = e.target.checked; state.settings.touched = true; save();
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
  $('#cmdLifeToggle').addEventListener('change', e => { state.settings.cmdLife = e.target.checked; save(); });

  // sheets: close via button or tapping the backdrop
  for (const scrim of $$('.scrim')) {
    scrim.addEventListener('click', e => {
      if (e.target !== scrim && !e.target.closest('[data-close]')) return;
      if (scrim.id === 'edit') commitEdit();
      closeSheets();
    });
  }
  $('#editColors').addEventListener('click', e => {
    const c = e.target.dataset.color;
    if (!c || editing == null) return;
    state.players[editing].color = c;
    $$('#editColors button').forEach(b => b.classList.toggle('on', b.dataset.color === c));
  });
  $('#editName').addEventListener('keydown', e => { if (e.key === 'Enter') { commitEdit(); closeSheets(); } });

  show(state.screen === 'game' && state.players.length ? 'game' : 'setup');

  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}
init();
