// js/multi.js — Logika multiplayer: host (wasit) + player, Firebase RTDB v9 modular
//
// FITUR (v5):
//   [H1] Host memilih kanji TARGET secara MANUAL per ronde.
//        Alur: ronde dimulai → picker interaktif muncul di host → host klik
//        kanji → baru timer 15 detik mulai dan kartu dikirim ke player.
//
//   [F1] Semua pengecekan `endedAt` pakai loose equality (`== null` / `!= null`)
//        karena Firebase mengubah `null` → `undefined` saat write via update().
//        Tanpa ini, ronde baru dianggap sudah selesai (kartu hijau di awal,
//        timer 0, klik ditolak). 11 lokasi.
//
//   [F2] endRound: guard `picksReadOk`. Jika get(picks) gagal (network /
//        rules belum deploy), SKIP penalti -1 untuk semua pemain.
//        Lebih baik under-penalize daripada over-penalize.
//
//   [F3] endRound: skip pemain yang join di tengah ronde (tidak di roundPlayers)
//        agar tidak kena -1 tanpa pernah bisa menjawab.

import { firebaseConfig } from './firebase-config.js';
import { KANJI, STRUCTURE } from './data.js';
import { buildPool } from './core.js';
import { createAntiCheat } from './anti-cheat.js';

import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js';
import {
  getAuth, signInAnonymously, onAuthStateChanged
} from 'https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js';
import {
  getDatabase, ref, set, get, update, remove, onValue, onDisconnect,
  runTransaction, serverTimestamp
} from 'https://www.gstatic.com/firebasejs/10.12.0/firebase-database.js';

// =========================================================
// Konstanta
// =========================================================
const MAX_PLAYERS        = 15;
const FIELD_SIZE         = 20;
const MIN_POOL           = 8;
const DEFAULT_MAX_ROUNDS = 20;
const MIN_ROUNDS         = 1;
const MAX_ROUNDS_LIMIT   = 50;
const ROUND_TIMEOUT_MS   = 15000;
const ROUND_GRACE_MS     = 500;
const NEXT_ROUND_DELAY   = 2500;
const ROOM_CODE_LEN      = 4;
const ROOM_CODE_CHARS    = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const SESSION_KEY        = 'karuta_session_v1';
const SESSION_TTL_MS     = 6 * 60 * 60 * 1000;
const ROUND_ANSWER_POINTS = { FIRST: 2, NEXT: 1, WRONG: -2, TIMEOUT: -1 };

// =========================================================
// PENALTY
// =========================================================
const PENALTY_PER_FLAG = 1;
const PENALTY_TYPES = new Set([
  'copy_attempt', 'cut_attempt', 'context_menu',
  'devtools_f12', 'devtools_shortcut',
  'shortcut_c_in_prompt', 'shortcut_x_in_prompt',
  'shortcut_u', 'shortcut_s', 'shortcut_p',
]);

function isPenaltyType(type) {
  return PENALTY_TYPES.has(String(type || ''));
}

async function applyPenalty(dbArg, code, uid, amount = PENALTY_PER_FLAG) {
  if (!dbArg || !code || !uid) return { committed: false, newScore: null };
  const delta = Math.abs(Number(amount) || 0);
  if (delta <= 0) return { committed: false, newScore: null };
  const scoreRef = ref(dbArg, `rooms/${code}/players/${uid}/score`);
  try {
    const result = await runTransaction(scoreRef, (current) => {
      const base = (typeof current === 'number') ? current : 0;
      return base - delta;
    });
    const raw = result.snapshot.val();
    return {
      committed: !!result.committed,
      newScore: typeof raw === 'number' ? raw : null,
    };
  } catch (err) {
    console.warn('[penalty] transaction gagal:', err);
    return { committed: false, newScore: null };
  }
}

async function addScore(code, uid, delta) {
  if (!code || !uid || !Number.isFinite(delta) || delta === 0) {
    return { committed: false, newScore: null };
  }
  const scoreRef = ref(db, `rooms/${code}/players/${uid}/score`);
  try {
    const res = await runTransaction(scoreRef, (cur) => {
      const base = (typeof cur === 'number') ? cur : 0;
      return base + delta;
    });
    const raw = res.snapshot.val();
    return {
      committed: !!res.committed,
      newScore: typeof raw === 'number' ? raw : null,
    };
  } catch (err) {
    console.warn('[score] transaction gagal:', err);
    return { committed: false, newScore: null };
  }
}

// =========================================================
// Firebase singleton
// =========================================================
let app, auth, db;
let myUid = null;

function initFirebase() {
  if (app) return;
  app  = initializeApp(firebaseConfig);
  auth = getAuth(app);
  db   = getDatabase(app);
}

async function signIn() {
  initFirebase();
  return new Promise((resolve, reject) => {
    const unsub = onAuthStateChanged(auth, (user) => {
      unsub();
      if (user) return resolve(user);
      signInAnonymously(auth).then(c => resolve(c.user)).catch(reject);
    });
  });
}

// =========================================================
// Utils
// =========================================================
function shuffle(arr) {
  const a = (arr || []).slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function sample(arr, n) {
  const s = shuffle(arr);
  return s.slice(0, Math.max(0, Math.min(n, s.length)));
}

function genRoomCode() {
  let s = '';
  for (let i = 0; i < ROOM_CODE_LEN; i++) {
    s += ROOM_CODE_CHARS[Math.floor(Math.random() * ROOM_CODE_CHARS.length)];
  }
  return s;
}

function escHtml(str) {
  return String(str).replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function toast(msg, kind = '') {
  const t = document.getElementById('toast');
  if (!t) return;
  t.textContent = msg;
  t.className = 'toast show ' + (kind || '');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => { t.className = 'toast ' + (kind || ''); }, 2200);
}

function showScreen(id) {
  document.querySelectorAll('.screen').forEach(el => {
    el.classList.toggle('active', el.id === id);
  });
}

function getReading(card) {
  if (!card) return '';
  if (typeof card.reading === 'string' && card.reading) return card.reading;
  if (typeof card.yomi    === 'string' && card.yomi)    return card.yomi;
  if (Array.isArray(card.reading) && card.reading.length) return card.reading.join('、');
  return '';
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, Math.max(0, Number(ms) || 0)));
}

// =========================================================
// Estimasi durasi
// =========================================================
function formatDuration(seconds) {
  seconds = Math.max(0, Math.round(seconds));
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  if (m === 0) return `${s} detik`;
  if (s === 0) return `${m} menit`;
  return `${m} mnt ${s} dtk`;
}

function computeRoundEstimates(n) {
  const answerSec = ROUND_TIMEOUT_MS / 1000;
  const graceSec  = ROUND_GRACE_MS   / 1000;
  const nextSec   = NEXT_ROUND_DELAY / 1000;
  const fastSec   = 3;
  const minSec = n * fastSec   + Math.max(0, n - 1) * nextSec + n * graceSec;
  const maxSec = n * answerSec + Math.max(0, n - 1) * nextSec + n * graceSec;
  return { minSec, maxSec };
}

function updateRoundsEstimate() {
  const input = document.getElementById('maxRoundsInput');
  const el    = document.getElementById('roundsEstimate');
  if (!input || !el) return;
  const raw = Number(input.value);
  const n = Math.max(MIN_ROUNDS, Math.min(MAX_ROUNDS_LIMIT, raw || DEFAULT_MAX_ROUNDS));
  const { minSec, maxSec } = computeRoundEstimates(n);
  el.textContent = `${n} ronde · ± ${formatDuration(minSec)} – ${formatDuration(maxSec)}`;
}

// =========================================================
// Render helpers
// =========================================================
function renderPrompt(el, reading, meaning) {
  if (!el) return;
  el.innerHTML = `
    <span class="prompt-reading">${escHtml(reading || '')}</span>
    <span class="prompt-meaning">${escHtml(meaning || '?')}</span>
  `;
  el.classList.remove('pop');
  void el.offsetWidth;
  el.classList.add('pop');
}

function renderScores(el, players, myUidArg, flags = {}) {
  if (!el) return;
  const list = Object.entries(players || {})
    .filter(([_, p]) => !p.isHost)
    .sort((a, b) => (Number(b[1].score) || 0) - (Number(a[1].score) || 0));

  el.innerHTML = list.map(([id, p]) => {
    const f = flags[id] || {};
    const count = Object.keys(f).length;
    const score = Number(p.score) || 0;
    const negative = score < 0;
    const warn = count > 0
      ? `<span class="warn-badge" title="Aktivitas mencurigakan">⚠ ${count}</span>`
      : '';
    return `
      <div class="chip ${id === myUidArg ? 'you' : ''} ${count > 0 ? 'suspicious' : ''} ${negative ? 'negative' : ''}">
        <span class="cname">${escHtml(p.name || '?')}${warn}</span>
        <span class="cpts">${score}</span>
      </div>`;
  }).join('');
}

function renderField(fieldEl, cardIds, cardsData) {
  if (!fieldEl) return;
  fieldEl.innerHTML = '';
  const ordered = shuffle(cardIds || []);
  ordered.forEach((id, i) => {
    const card = (cardsData && cardsData[id]) || KANJI.find(k => k.id === id);
    if (!card) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'card';
    const kanji = card.kanji || '';
    if (kanji.length >= 4) btn.classList.add('len-xl');
    else if (kanji.length >= 3) btn.classList.add('len-lg');
    btn.dataset.id = id;
    btn.style.animationDelay = (i * 18) + 'ms';
    btn.innerHTML = `<span class="kanji">${escHtml(kanji)}</span>`;
    fieldEl.appendChild(btn);
  });
}

function lockField(fieldEl, pick) {
  if (!fieldEl) return;
  fieldEl.querySelectorAll('.card').forEach(card => {
    card.disabled = true;
    if (pick && card.dataset.id === pick.cardId) {
      if (pick.correct) card.classList.add('correct');
      else              card.classList.add('wrong');
    }
  });
}

function lockAllCards(fieldEl) {
  if (!fieldEl) return;
  fieldEl.querySelectorAll('.card').forEach(c => { c.disabled = true; });
}

function highlightCorrectCard(fieldEl, targetCardId) {
  if (!fieldEl) return;
  fieldEl.querySelectorAll('.card').forEach(c => {
    c.disabled = true;
    if (c.dataset.id === targetCardId) c.classList.add('correct');
  });
}

// =========================================================
// Session
// =========================================================
let playerState = {
  code: null, uid: null, name: '', isHost: false,
  currentRound: null, players: {}, settings: null,
  maxRounds: DEFAULT_MAX_ROUNDS,
  lastRoundNumber: 0, lastCardsKey: null, clickedThisRound: false,
  currentScreen: null, metaStatus: 'lobby',
  picks: {},
  unsub: [], antiCheat: null,
  countdownTimer: null,
  roundEndedShown: null,
};

function saveSession() {
  if (!playerState.code || !playerState.name) return;
  try {
    sessionStorage.setItem(SESSION_KEY, JSON.stringify({
      code: playerState.code, name: playerState.name, savedAt: Date.now(),
    }));
  } catch {}
}

function clearSession() {
  try { sessionStorage.removeItem(SESSION_KEY); } catch {}
}

function readSession() {
  try { return JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null'); }
  catch { return null; }
}

// =========================================================
// Flag reporting
// =========================================================
async function reportPlayerFlag(type, extra = {}) {
  const code = playerState.code;
  const uid  = playerState.uid;
  if (!code || !uid) return;
  const round = Number(extra.round) || playerState.currentRound?.number || 0;
  const key = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

  set(ref(db, `rooms/${code}/flags/${uid}/${key}`), {
    type: String(type).slice(0, 64), round, at: Date.now(),
  }).catch(err => console.warn('flag write failed:', err));

  if (!isPenaltyType(type)) return;

  try {
    const { committed, newScore } = await applyPenalty(db, code, uid, PENALTY_PER_FLAG);
    if (committed) {
      toast(`⚠ Kecurangan terdeteksi! −${PENALTY_PER_FLAG} poin (skor: ${newScore})`, 'warn');
    }
  } catch (err) {
    console.warn('penalty failed:', err);
  }
}

// =========================================================
// HOST STATE
// =========================================================
let hostState = {
  code: null, uid: null, pool: [],
  used: new Set(),
  usedTargets: new Set(),
  roundNumber: 0,
  maxRounds: DEFAULT_MAX_ROUNDS,
  awaitingTargetPick: false,
  roundTimer: null, countdownTimer: null,
  unsubPlayers: null, unsubRound: null, unsubMeta: null, unsubFlags: null,
  flags: {}, playersCache: {}, processedRounds: new Set(),
  currentRound: null, metaStatus: 'lobby', maxPlayers: 8,
  finished: false, settings: null, _pendingPool: [],
  roundEnded: false, forceFinish: false,
  currentScreen: null,
};

function hostCleanup() {
  if (hostState.unsubPlayers) try { hostState.unsubPlayers(); } catch {}
  if (hostState.unsubRound)   try { hostState.unsubRound();   } catch {}
  if (hostState.unsubMeta)    try { hostState.unsubMeta();    } catch {}
  if (hostState.unsubFlags)   try { hostState.unsubFlags();   } catch {}
  if (hostState.roundTimer)   clearTimeout(hostState.roundTimer);
  if (hostState.countdownTimer) clearInterval(hostState.countdownTimer);

  hostState.code = null; hostState.uid = null;
  hostState.pool = [];
  hostState.used = new Set();
  hostState.usedTargets = new Set();
  hostState.roundNumber = 0;
  hostState.maxRounds = DEFAULT_MAX_ROUNDS;
  hostState.awaitingTargetPick = false;
  hostState.roundTimer = null;
  hostState.countdownTimer = null;
  hostState.unsubPlayers = null; hostState.unsubRound = null;
  hostState.unsubMeta = null; hostState.unsubFlags = null;
  hostState.flags = {}; hostState.playersCache = {};
  hostState.processedRounds = new Set();
  hostState.currentRound = null; hostState.metaStatus = 'lobby';
  hostState.finished = false; hostState.settings = null;
  hostState._pendingPool = [];
  hostState.roundEnded = false; hostState.forceFinish = false;
  hostState.currentScreen = null;
}

// =========================================================
// HOST — Pool helpers
// =========================================================
function poolIdsFromSettings(settings) {
  const raw = settings?.pool;
  if (!raw) return [];
  let ids;
  if (Array.isArray(raw))           ids = raw;
  else if (typeof raw === 'object') ids = Object.values(raw);
  else                              return [];
  const seen = new Set();
  return ids.filter(id => {
    if (typeof id !== 'string' || seen.has(id)) return false;
    seen.add(id);
    return KANJI.some(k => k.id === id);
  });
}

async function loadPoolFromSettings(code) {
  if (!code) throw new Error('loadPoolFromSettings: code kosong');
  let settings = hostState.settings;
  if (!settings) {
    const snap = await get(ref(db, `rooms/${code}/settings`));
    settings = snap.val() || {};
  }
  hostState.settings = settings;

  let ids = poolIdsFromSettings(settings);
  if (ids.length === 0) {
    console.warn('[host] pool kosong — fallback ke seluruh KANJI');
    ids = KANJI.map(k => k.id);
  }
  hostState.pool = ids;
  const poolSet = new Set(ids);
  hostState.used = new Set([...(hostState.used || [])].filter(id => poolSet.has(id)));
  hostState.usedTargets = new Set([...(hostState.usedTargets || [])].filter(id => poolSet.has(id)));
  console.info(`[host] pool siap: ${ids.length} kanji`);
  return ids;
}

// =========================================================
// HOST — Setup: render book list
// =========================================================
function hostRenderBookList() {
  const el = document.getElementById('bookList');
  if (!el) { console.error('[host] #bookList tidak ditemukan'); return; }

  if (!STRUCTURE || Object.keys(STRUCTURE).length === 0) {
    el.innerHTML = '<p class="hint" style="color:#b71c1c">Data kanji tidak tersedia.</p>';
    return;
  }

  try {
    el.innerHTML = Object.entries(STRUCTURE).map(([book, chapters]) => {
      const chaptersHtml = chapters.map(ch => `
        <label class="chapter-label">
          <input type="checkbox" name="chapter"
                 value="${escHtml(book)}::${escHtml(ch)}" checked>
          ${escHtml(ch)}
        </label>
      `).join('');
      return `
        <div class="book-item" data-book="${escHtml(book)}">
          <label class="book-label">
            <input type="checkbox" class="book-check" checked>
            ${escHtml(book)}
          </label>
          <div class="chapter-list">${chaptersHtml}</div>
        </div>
      `;
    }).join('');

    el.querySelectorAll('.book-check').forEach(cb => {
      cb.addEventListener('change', () => {
        cb.closest('.book-item')
          .querySelectorAll('.chapter-label input')
          .forEach(cc => { cc.checked = cb.checked; });
        hostUpdatePool();
      });
    });

    el.querySelectorAll('.chapter-label input').forEach(cb => {
      cb.addEventListener('change', () => {
        const item = cb.closest('.book-item');
        const all = item.querySelectorAll('.chapter-label input');
        const checked = item.querySelectorAll('.chapter-label input:checked');
        const bookCheck = item.querySelector('.book-check');
        if (bookCheck) {
          bookCheck.checked = all.length === checked.length;
          bookCheck.indeterminate = checked.length > 0 && checked.length < all.length;
        }
        hostUpdatePool();
      });
    });

    hostUpdatePool();
  } catch (e) {
    console.error('[host] render book list gagal:', e);
    el.innerHTML = `<p class="hint" style="color:#b71c1c">Error: ${escHtml(e.message || e)}</p>`;
  }
}

function hostUpdatePool() {
  const checked = [...document.querySelectorAll('#bookList .chapter-label input:checked')];
  const pool = buildPool([], checked.map(c => c.value));
  hostState._pendingPool = pool.map(k => k.id);
  const info = document.getElementById('poolInfo');
  if (info) info.textContent = `${pool.length} kanji`;
  const btnCreate = document.getElementById('btnCreateRoom');
  if (btnCreate) btnCreate.disabled = pool.length < MIN_POOL;
}

// =========================================================
// HOST — Create Room
// =========================================================
async function hostCreateRoom(poolIds, maxPlayers = 8, maxRounds = DEFAULT_MAX_ROUNDS) {
  await signIn();
  myUid = auth.currentUser.uid;

  if (!poolIds || poolIds.length < MIN_POOL) {
    throw new Error(`Pilih minimal ${MIN_POOL} kanji.`);
  }

  const safeMaxPlayers = Math.max(2, Math.min(MAX_PLAYERS, Number(maxPlayers) || 8));
  const safeMaxRounds  = Math.max(
    MIN_ROUNDS, Math.min(MAX_ROUNDS_LIMIT, Number(maxRounds) || DEFAULT_MAX_ROUNDS)
  );

  let code = null;
  for (let i = 0; i < 12; i++) {
    const candidate = genRoomCode();
    const snap = await get(ref(db, `rooms/${candidate}/meta`));
    if (!snap.exists()) { code = candidate; break; }
  }
  if (!code) throw new Error('Gagal membuat kode room. Coba lagi.');

  await set(ref(db, `rooms/${code}`), {
    meta: {
      hostUid: myUid,
      createdAt: Date.now(),
      fieldSize: FIELD_SIZE,
      maxPlayers: safeMaxPlayers,
      maxRounds: safeMaxRounds,
      status: 'lobby',
    },
    settings: { pool: poolIds.slice() },
    players: {
      [myUid]: {
        name: 'Wasit', score: 0, isHost: true, online: true, joinedAt: Date.now(),
      },
    },
  });

  onDisconnect(ref(db, `rooms/${code}/players/${myUid}/online`)).set(false);

  hostState.code = code;
  hostState.uid = myUid;
  hostState.pool = poolIds.slice();
  hostState.used = new Set();
  hostState.usedTargets = new Set();
  hostState.roundNumber = 0;
  hostState.maxRounds = safeMaxRounds;
  hostState.maxPlayers = safeMaxPlayers;
  hostState.metaStatus = 'lobby';
  hostState.finished = false;
  hostState.settings = { pool: poolIds.slice() };
  hostState.roundEnded = false;
  hostState.forceFinish = false;
  hostState.awaitingTargetPick = false;

  hostWatchPlayers();
  hostWatchMeta();
  hostWatchRound();
  hostWatchFlags();

  const roomInfoEl = document.getElementById('roomInfo');
  const roomCodeEl = document.getElementById('roomCode');
  if (roomInfoEl) roomInfoEl.hidden = false;
  if (roomCodeEl) roomCodeEl.textContent = code;

  const lobbyRounds = document.getElementById('hostLobbyRounds');
  if (lobbyRounds) lobbyRounds.textContent = String(safeMaxRounds);

  console.info(`[host] room dibuat: ${code} — ${poolIds.length} kanji, ${safeMaxRounds} ronde`);
  hostShowLobby();
}

// =========================================================
// HOST — Watchers
// =========================================================
function hostWatchPlayers() {
  const playersRef = ref(db, `rooms/${hostState.code}/players`);
  hostState.unsubPlayers = onValue(playersRef, (snap) => {
    const players = snap.val() || {};
    hostState.playersCache = players;

    const listEl = document.getElementById('hostPlayerList');
    if (listEl) {
      const nonHost = Object.entries(players).filter(([_, p]) => !p.isHost);
      listEl.innerHTML = nonHost.map(([uid, p]) => `
        <li class="lobby-item ${p.online ? '' : 'offline'}">
          <span class="player-name">${escHtml(p.name || '?')}</span>
          <button type="button" class="btn-kick" data-kick="${escHtml(uid)}">Kick</button>
        </li>
      `).join('');
      listEl.querySelectorAll('[data-kick]').forEach(btn => {
        btn.addEventListener('click', () => hostKickPlayer(btn.dataset.kick));
      });
    }

    const countEl = document.getElementById('hostPlayerCount');
    if (countEl) countEl.textContent = Object.values(players).filter(p => !p.isHost).length;
    const maxEl = document.getElementById('hostMaxPlayers');
    if (maxEl) maxEl.textContent = hostState.maxPlayers;

    const btnStart = document.getElementById('btnStartGame');
    if (btnStart) {
      const nonHost = Object.values(players).filter(p => !p.isHost).length;
      btnStart.disabled = (nonHost < 1) || (hostState.metaStatus !== 'lobby');
    }

    if (hostState.metaStatus === 'playing' || hostState.metaStatus === 'finished') {
      hostRenderScores();
    }
  });
}

function hostWatchMeta() {
  const metaRef = ref(db, `rooms/${hostState.code}/meta`);
  hostState.unsubMeta = onValue(metaRef, (snap) => {
    const meta = snap.val();
    if (!meta) {
      toast('Room tidak tersedia.');
      hostCleanup();
      location.href = 'index.html';
      return;
    }
    hostState.metaStatus = meta.status;
    if (typeof meta.maxRounds === 'number') {
      hostState.maxRounds = Math.max(
        MIN_ROUNDS, Math.min(MAX_ROUNDS_LIMIT, meta.maxRounds)
      );
    }

    if (meta.status === 'playing') {
      if (!hostState.pool.length) {
        loadPoolFromSettings(hostState.code).then(() => {
          if (hostState.currentScreen !== 'screen-host-game') hostShowGame();
        }).catch(err => console.warn('[host] reload pool:', err));
      }
    } else if (meta.status === 'finished') {
      hostShowResult();
    }
  });
}

function hostWatchRound() {
  if (hostState.unsubRound) try { hostState.unsubRound(); } catch {}
  const roundRef = ref(db, `rooms/${hostState.code}/currentRound`);
  hostState.unsubRound = onValue(roundRef, (snap) => {
    const round = snap.val();
    const prev = hostState.currentRound;
    hostState.currentRound = round;

    if (!round) {
      hostRenderRemainTag(null);
      updateHostAnswerBadge(null);
      return;
    }

    updateHostAnswerBadge(round);

    if (!prev || prev.number !== round.number) {
      hostRenderActiveRound(round);
      startHostCountdown();
    }

    // [F1] Loose equality
    if (round.endedAt != null) {
      stopHostCountdown();
      hostRenderRemainTag(0);
    }

    if (!hostState.roundEnded
        && round.endedAt == null
        && (round.totalPlayers || 0) > 0
        && (round.answerCount || 0) >= (round.totalPlayers || 0)) {
      endRound(round.number);
    }

    updateFinishButton();
  });
}

function hostWatchFlags() {
  const flagsRef = ref(db, `rooms/${hostState.code}/flags`);
  hostState.unsubFlags = onValue(flagsRef, (snap) => {
    hostState.flags = snap.val() || {};
    const total = Object.values(hostState.flags).reduce(
      (sum, pf) => sum + Object.keys(pf || {}).length, 0
    );
    const btn = document.getElementById('btnReviewFlags');
    const countEl = document.getElementById('flagCount');
    if (btn) btn.hidden = total === 0;
    if (countEl) countEl.textContent = total;
    hostRenderScores();
  });
}

// =========================================================
// HOST — Screens
// =========================================================
function hostShowLobby() {
  hostState.currentScreen = 'screen-host-lobby';
  showScreen('screen-host-lobby');
  const roomEl = document.getElementById('hostRoomCode');
  if (roomEl) roomEl.textContent = hostState.code || '----';
  const maxEl = document.getElementById('hostMaxPlayers');
  if (maxEl) maxEl.textContent = hostState.maxPlayers;
  const roundsEl = document.getElementById('hostLobbyRounds');
  if (roundsEl) roundsEl.textContent = String(hostState.maxRounds || DEFAULT_MAX_ROUNDS);
}

function hostShowGame() {
  hostState.currentScreen = 'screen-host-game';
  showScreen('screen-host-game');
  hostHideRoundResult();
  hostRenderPicker();
  hostRenderScores();
  updateFinishButton();
}

function hostShowResult() {
  hostState.currentScreen = 'screen-host-result';
  showScreen('screen-host-result');
  hostRenderResult();
}

function hostRenderPrompt(card) {
  const el = document.getElementById('hostMeaning');
  if (!el) return;
  renderPrompt(el, getReading(card), card?.meaning);
}

function hostRenderRemainTag(remaining) {
  const val = (remaining === null || remaining === undefined) ? '–' : remaining;
  const tagEl = document.getElementById('hostRemainTag');
  if (tagEl) tagEl.innerHTML = `SISA<br>${val}`;
  const timerEl = document.getElementById('hostRoundTimer');
  if (timerEl) timerEl.textContent = String(val);
}

function updateHostAnswerBadge(round) {
  const container = document.getElementById('hostAnswerBadge');
  if (!container) return;

  if (!round) {
    const cEl = document.getElementById('hostAnswerCount');
    const tEl = document.getElementById('hostTotalPlayers');
    if (cEl && tEl) {
      cEl.textContent = '0';
      tEl.textContent = '0';
    } else {
      container.textContent = '';
    }
    return;
  }

  const cEl = document.getElementById('hostAnswerCount');
  const tEl = document.getElementById('hostTotalPlayers');
  if (cEl && tEl) {
    cEl.textContent = String(round.answerCount || 0);
    tEl.textContent = String(round.totalPlayers || 0);
  } else {
    container.textContent =
      `Menjawab: ${round.answerCount || 0} / ${round.totalPlayers || 0}`;
  }
}

function updateFinishButton() {
  const btn = document.getElementById('btnFinishGame');
  if (!btn) return;
  // [F1] Loose equality
  const active = hostState.currentRound && hostState.currentRound.endedAt == null;
  btn.textContent = active ? '⏹ Akhiri Ronde' : '🏁 Akhiri Game';
}

function hostRenderScores() {
  const el = document.getElementById('hostScores');
  if (!el) return;
  renderScores(el, hostState.playersCache, hostState.uid, hostState.flags);
}

function hostRenderActiveRound(round) {
  if (!round) return;
  const target = KANJI.find(k => k.id === round.targetCardId);
  if (target) hostRenderPrompt(target);
  hostRenderPicker();
  const statusEl = document.getElementById('hostStatus');
  if (statusEl) {
    const maxRounds = hostState.maxRounds || DEFAULT_MAX_ROUNDS;
    statusEl.textContent = `Ronde ${round.number} / ${maxRounds} — menunggu jawaban…`;
  }
}

// [H1] Picker interaktif: host klik kanji untuk jadi target ronde.
function hostRenderPickerSelectable() {
  const el = document.getElementById('kanjiPicker');
  if (!el) return;
  const available = (hostState.pool || []).filter(id => !hostState.used.has(id));

  if (available.length < MIN_POOL) {
    el.innerHTML = '<p class="hint">Kanji tidak cukup untuk ronde berikutnya. Akhiri game.</p>';
    return;
  }

  el.innerHTML = available.map(id => {
    const card = KANJI.find(k => k.id === id);
    if (!card) return '';
    return `
      <div class="pick-card pick-card-selectable" data-id="${escHtml(id)}"
           role="button" tabindex="0">
        <span class="kanji">${escHtml(card.kanji)}</span>
        <span class="pick-meaning">${escHtml(card.meaning || '')}</span>
      </div>
    `;
  }).join('');

  el.querySelectorAll('.pick-card-selectable').forEach(cardEl => {
    const handler = () => {
      const id = cardEl.dataset.id;
      const n = hostState.roundNumber;
      if (n && hostState.awaitingTargetPick) beginRound(n, id);
    };
    cardEl.addEventListener('click', handler);
    cardEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handler(); }
    });
  });
}

// Picker display non-interaktif (saat ronde berjalan / selesai).
function hostRenderPicker() {
  const el = document.getElementById('kanjiPicker');
  if (!el) return;
  const pool = hostState.pool || [];
  const used = hostState.usedTargets || new Set();

  if (pool.length === 0) {
    el.innerHTML = '<p class="hint">Pool kosong.</p>';
    return;
  }

  el.innerHTML = pool.map(id => {
    const card = KANJI.find(k => k.id === id);
    if (!card) return '';
    const isUsed = used.has(id);
    return `
      <div class="pick-card ${isUsed ? 'is-used' : ''}" data-id="${escHtml(id)}">
        <span class="kanji">${escHtml(card.kanji)}</span>
        <span class="pick-meaning">${escHtml(card.meaning || '')}</span>
      </div>
    `;
  }).join('');
}

function hostRenderResult() {
  const el = document.getElementById('hostResultList');
  if (!el) return;
  const list = Object.entries(hostState.playersCache || {})
    .filter(([_, p]) => !p.isHost)
    .sort((a, b) => (Number(b[1].score) || 0) - (Number(a[1].score) || 0));
  el.innerHTML = list.map(([uid, p], i) => {
    const score = Number(p.score) || 0;
    const medal = i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : `${i + 1}.`;
    return `
      <div class="result-row ${score < 0 ? 'negative' : ''}">
        <span class="rank">${medal}</span>
        <span class="name">${escHtml(p.name || '?')}</span>
        <span class="pts ${score < 0 ? 'negative' : ''}">${score}</span>
      </div>`;
  }).join('');
}

// =========================================================
// HOST — Countdown
// =========================================================
function startHostCountdown() {
  stopHostCountdown();
  const r = hostState.currentRound;
  // [F1] Loose equality
  if (!r || r.endedAt != null) return;
  const tick = () => {
    const elapsed = Date.now() - r.startedAt;
    const remainingSec = Math.max(0, Math.ceil((ROUND_TIMEOUT_MS - elapsed) / 1000));
    hostRenderRemainTag(remainingSec);
    if (remainingSec <= 0) stopHostCountdown();
  };
  tick();
  hostState.countdownTimer = setInterval(tick, 250);
}

function stopHostCountdown() {
  if (hostState.countdownTimer) {
    clearInterval(hostState.countdownTimer);
    hostState.countdownTimer = null;
  }
}

// =========================================================
// HOST — Lifecycle
// =========================================================
async function hostStartGame() {
  if (!hostState.code) return;

  const nonHost = Object.values(hostState.playersCache || {}).filter(p => !p.isHost).length;
  if (nonHost < 1) { toast('Butuh minimal 1 pemain untuk memulai.'); return; }

  try {
    await loadPoolFromSettings(hostState.code);
  } catch (e) {
    console.error(e);
    toast('Gagal memuat pool kanji.');
    return;
  }

  try {
    const metaSnap = await get(ref(db, `rooms/${hostState.code}/meta`));
    const meta = metaSnap.val() || {};
    if (typeof meta.maxRounds === 'number') {
      hostState.maxRounds = Math.max(
        MIN_ROUNDS, Math.min(MAX_ROUNDS_LIMIT, meta.maxRounds)
      );
    }
  } catch (e) { console.warn('[host] read maxRounds:', e); }

  hostState.used = new Set();
  hostState.usedTargets = new Set();
  hostState.roundNumber = 0;
  hostState.processedRounds = new Set();
  hostState.finished = false;
  hostState.currentRound = null;
  hostState.roundEnded = false;
  hostState.forceFinish = false;
  hostState.awaitingTargetPick = false;

  const updates = {
    'meta/status': 'playing',
    'meta/startedAt': Date.now(),
    'currentRound': null,
    'picks': null,
  };
  Object.entries(hostState.playersCache || {}).forEach(([uid, p]) => {
    if (!p.isHost) updates[`players/${uid}/score`] = 0;
  });

  try {
    await update(ref(db, `rooms/${hostState.code}`), updates);
  } catch (e) {
    console.error(e);
    toast('Gagal memulai permainan.');
    return;
  }
  hostState.metaStatus = 'playing';

  hostShowGame();
  await startRound(1);
}

// [H1] Ronde dimulai: tampilkan picker interaktif, tunggu host klik kanji.
async function startRound(n) {
  if (!hostState.code || hostState.finished) return;

  const maxRounds = hostState.maxRounds || DEFAULT_MAX_ROUNDS;
  if (n > maxRounds) {
    console.info(`[host] startRound(${n}) melebihi maxRounds (${maxRounds}) — mengakhiri.`);
    await finishGame();
    return;
  }

  hostHideRoundResult();

  hostState.roundEnded = false;
  hostState.roundNumber = n;
  hostState.awaitingTargetPick = true;

  const el = document.getElementById('hostMeaning');
  if (el) renderPrompt(el, '', 'Pilih soal…');

  hostRenderPickerSelectable();

  const statusEl = document.getElementById('hostStatus');
  if (statusEl) {
    statusEl.textContent = `Ronde ${n} / ${maxRounds} — klik kanji untuk jadi soal`;
  }
  updateFinishButton();
}

// [H1] Host sudah klik kanji → mulai ronde dengan target tersebut.
async function beginRound(n, targetId) {
  if (!hostState.code || hostState.finished) return;
  if (!hostState.awaitingTargetPick) return;
  if (hostState.roundNumber !== n) return;

  const available = (hostState.pool || []).filter(id => !hostState.used.has(id));
  if (!available.includes(targetId)) {
    toast('Kanji tidak tersedia.');
    return;
  }

  const target = KANJI.find(k => k.id === targetId);
  if (!target) return;

  const distractorPool = available.filter(id => id !== targetId);
  const distractorIds = sample(distractorPool, Math.min(FIELD_SIZE - 1, distractorPool.length));

  if (distractorIds.length < FIELD_SIZE - 1) {
    toast('Kanji tidak cukup untuk membuat 20 kartu.');
    await finishGame();
    return;
  }

  const allIds = shuffle([targetId, ...distractorIds]);
  const cards = {};
  for (const id of allIds) {
    const k = KANJI.find(x => x.id === id);
    if (!k) continue;
    cards[id] = { kanji: k.kanji, meaning: k.meaning || '' };
  }

  const playersNow = hostState.playersCache || {};
  const roundPlayers = {};
  let totalPlayers = 0;
  for (const [uid, p] of Object.entries(playersNow)) {
    if (!p.isHost) { roundPlayers[uid] = true; totalPlayers++; }
  }

  const round = {
    number: n,
    targetMeaning: target.meaning || '',
    targetReading: getReading(target),
    targetCardId: targetId,
    cards,
    startedAt: Date.now(),
    totalPlayers,
    roundPlayers,
    answerCount: 0,
    firstCorrectUid: null,
    endedAt: null,
    processed: false,
    remaining: 15,
  };

  hostState.used.add(targetId);
  distractorIds.forEach(id => hostState.used.add(id));
  hostState.usedTargets.add(targetId);
  hostState.awaitingTargetPick = false;

  try {
    await update(ref(db, `rooms/${hostState.code}`), {
      currentRound: round,
    });
  } catch (e) {
    console.error(e);
    hostState.used.delete(targetId);
    distractorIds.forEach(id => hostState.used.delete(id));
    hostState.usedTargets.delete(targetId);
    hostState.awaitingTargetPick = true;
    toast('Gagal memulai ronde: ' + (e.message || ''));
    return;
  }

  hostRenderActiveRound(round);
  startHostCountdown();

  if (hostState.roundTimer) clearTimeout(hostState.roundTimer);
  const expectedNumber = n;
  hostState.roundTimer = setTimeout(() => {
    if (hostState.currentRound && hostState.currentRound.number === expectedNumber) {
      endRound(expectedNumber);
    }
  }, ROUND_TIMEOUT_MS);
}

async function endRound(roundNumber) {
  if (!hostState.code) return;
  if (hostState.roundEnded) return;

  const round = hostState.currentRound;
  if (!round || round.number !== roundNumber) return;
  // [F1] Loose equality
  if (round.endedAt != null) return;

  hostState.roundEnded = true;
  if (hostState.roundTimer) { clearTimeout(hostState.roundTimer); hostState.roundTimer = null; }
  stopHostCountdown();

  const code = hostState.code;
  const now = Date.now();

  try {
    await update(ref(db, `rooms/${code}/currentRound`), { endedAt: now });
  } catch (e) { console.warn('[host] set endedAt gagal:', e); }

  await sleep(ROUND_GRACE_MS);

  // [F2] Baca picks & players SECARA TERPISAH.
  // Jika picks gagal dibaca (PERMISSION_DENIED / network), skip penalti −1
  // untuk semua pemain. Lebih baik under-penalize daripada over-penalize.
  let picks = {};
  let picksReadOk = false;
  let players = hostState.playersCache || {};

  try {
    const picksSnap = await get(ref(db, `rooms/${code}/picks`));
    picks = picksSnap.val() || {};
    picksReadOk = true;
  } catch (e) {
    console.warn('[host] read picks gagal — skip penalti timeout:', e);
  }

  try {
    const playersSnap = await get(ref(db, `rooms/${code}/players`));
    players = playersSnap.val() || players;
  } catch (e) {
    console.warn('[host] read players gagal:', e);
  }

  // [F3] Terapkan −1 untuk pemain tanpa pick di ronde ini.
  // Skip jika picks tidak terbaca (hindari over-penalize).
  // Pemain yang join di tengah ronde (tidak di roundPlayers) dikecualikan.
  if (picksReadOk) {
    for (const [uid, p] of Object.entries(players)) {
      if (p.isHost) continue;
      if (round.roundPlayers && !round.roundPlayers[uid]) continue;
      const pick = picks?.[uid]?.[roundNumber];
      if (!pick) {
        await addScore(code, uid, ROUND_ANSWER_POINTS.TIMEOUT);
      }
    }
  } else {
    console.warn('[host] picks tidak terbaca — penalti timeout ronde ini DILEWATI');
  }

  try {
    await update(ref(db, `rooms/${code}/currentRound`), { processed: true });
  } catch (e) { console.warn('[host] set processed gagal:', e); }

  hostRenderRoundResult(round, picks, players);

  if (hostState.forceFinish) {
    hostState.forceFinish = false;
    await finishGame();
    return;
  }

  await sleep(NEXT_ROUND_DELAY);

  if (hostState.finished) return;

  const maxRounds = hostState.maxRounds || DEFAULT_MAX_ROUNDS;
  if (roundNumber >= maxRounds) {
    console.info(`[host] batas ronde (${maxRounds}) tercapai — mengakhiri permainan.`);
    await finishGame();
    return;
  }

  const remaining = (hostState.pool || []).filter(id => !hostState.used.has(id));
  if (remaining.length < MIN_POOL) {
    await finishGame();
  } else {
    await startRound(roundNumber + 1);
  }
}

function hostRenderRoundResult(round, picks, players) {
  const panel = document.getElementById('roundResult');
  if (!panel) return;

  const roundNum = round.number;
  const firstUid = round.firstCorrectUid;
  const target = round.cards?.[round.targetCardId]
              || KANJI.find(k => k.id === round.targetCardId);

  const rrNum     = document.getElementById('rrRoundNum');
  const rrKanji   = document.getElementById('rrCorrectKanji');
  const rrMeaning = document.getElementById('rrCorrectMeaning');
  const rrTable   = document.getElementById('rrPlayerTable');

  const maxRounds = hostState.maxRounds || DEFAULT_MAX_ROUNDS;
  if (rrNum)     rrNum.textContent     = `${roundNum} / ${maxRounds}`;
  if (rrKanji)   rrKanji.textContent   = target?.kanji   || '?';
  if (rrMeaning) rrMeaning.textContent = target?.meaning || '';

  if (rrTable) {
    const rows = [];
    for (const [uid, p] of Object.entries(players || {})) {
      if (p.isHost) continue;
      const pick = picks?.[uid]?.[roundNum];
      let answerText, points;
      if (!pick) {
        answerText = '— tidak menjawab';
        points = ROUND_ANSWER_POINTS.TIMEOUT;
      } else if (pick.correct) {
        const card = round.cards?.[pick.cardId];
        answerText = `✓ ${card?.kanji || pick.cardId}`;
        points = (uid === firstUid)
          ? ROUND_ANSWER_POINTS.FIRST
          : ROUND_ANSWER_POINTS.NEXT;
      } else {
        const card = round.cards?.[pick.cardId];
        answerText = `✗ ${card?.kanji || pick.cardId}`;
        points = ROUND_ANSWER_POINTS.WRONG;
      }
      rows.push({
        uid, name: p.name || '?', answerText, points,
        score: Number(p.score) || 0,
      });
    }
    rows.sort((a, b) => b.score - a.score);

    rrTable.innerHTML = `
      <table class="rr-table">
        <thead><tr>
          <th>Nama</th><th>Jawaban</th><th>Poin</th><th>Skor</th>
        </tr></thead>
        <tbody>
          ${rows.map(r => `
            <tr class="${r.points < 0 ? 'negative' : ''}">
              <td>${escHtml(r.name)}</td>
              <td>${escHtml(r.answerText)}</td>
              <td>${r.points > 0 ? '+' : ''}${r.points}</td>
              <td>${r.score}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>`;
  }

  panel.hidden = false;
}

function hostHideRoundResult() {
  const panel = document.getElementById('roundResult');
  if (panel) panel.hidden = true;
}

async function finishGame() {
  if (!hostState.code) return;
  hostState.finished = true;
  if (hostState.roundTimer) { clearTimeout(hostState.roundTimer); hostState.roundTimer = null; }
  stopHostCountdown();
  try {
    await update(ref(db, `rooms/${hostState.code}/meta`), { status: 'finished' });
  } catch (e) { console.warn('[host] finish:', e); }
  hostState.metaStatus = 'finished';
  hostShowResult();
}

async function handleFinishClick() {
  if (!hostState.code) return;

  if (hostState.awaitingTargetPick) {
    await finishGame();
    return;
  }

  const round = hostState.currentRound;
  // [F1] Loose equality
  if (round && round.endedAt == null) {
    hostState.forceFinish = true;
    await endRound(round.number);
  } else {
    await finishGame();
  }
}

async function hostPlayAgain() {
  if (!hostState.code) return;
  hostState.used = new Set();
  hostState.usedTargets = new Set();
  hostState.roundNumber = 0;
  hostState.finished = false;
  hostState.currentRound = null;
  hostState.roundEnded = false;
  hostState.forceFinish = false;
  hostState.awaitingTargetPick = false;
  if (hostState.roundTimer) { clearTimeout(hostState.roundTimer); hostState.roundTimer = null; }
  stopHostCountdown();
  hostHideRoundResult();

  const updates = {
    'meta/status': 'playing',
    'meta/startedAt': Date.now(),
    'currentRound': null,
    'picks': null,
  };
  Object.entries(hostState.playersCache || {}).forEach(([uid, p]) => {
    if (!p.isHost) updates[`players/${uid}/score`] = 0;
  });

  try {
    await update(ref(db, `rooms/${hostState.code}`), updates);
  } catch (e) {
    console.warn('[host] playAgain:', e);
    toast('Gagal reset permainan.');
    return;
  }
  hostState.metaStatus = 'playing';
  hostShowGame();
  await startRound(1);
}

async function hostDisband() {
  const code = hostState.code;
  hostCleanup();
  if (code) { try { await remove(ref(db, `rooms/${code}`)); } catch (e) { console.warn(e); } }
  location.href = 'index.html';
}

async function hostKickPlayer(uid) {
  if (!hostState.code || !uid) return;
  if (!confirm('Keluarkan pemain ini?')) return;
  try {
    await remove(ref(db, `rooms/${hostState.code}/players/${uid}`));
    toast('Pemain dikeluarkan.');
  } catch (e) { toast('Gagal: ' + (e.message || '')); }
}

function hostShowReview() {
  const dialog = document.getElementById('reviewDialog');
  const content = document.getElementById('reviewContent');
  if (!dialog || !content) return;

  const flags = hostState.flags || {};
  const entries = Object.entries(flags);
  if (entries.length === 0) {
    content.innerHTML = '<p class="hint">Belum ada aktivitas mencurigakan.</p>';
  } else {
    content.innerHTML = entries.map(([uid, pf]) => {
      const name = hostState.playersCache[uid]?.name || uid.slice(0, 6);
      const items = Object.entries(pf || {}).map(([fid, f]) => `
        <div class="flag-row">
          <div class="fr-name">${escHtml(f.type || '?')}</div>
          <div class="fr-detail">Ronde ${f.round ?? '?'}<br>${new Date(f.at || 0).toLocaleTimeString()}</div>
        </div>
      `).join('');
      return `<div class="flag-group">
        <h4 style="margin:8px 0 4px;font-size:14px;">${escHtml(name)} (${Object.keys(pf || {}).length})</h4>
        ${items}
      </div>`;
    }).join('');
  }
  dialog.showModal();
}

// =========================================================
// PLAYER
// =========================================================
async function playerJoinRoom(rawCode, rawName) {
  const code = String(rawCode || '').trim().toUpperCase();
  const name = String(rawName || '').trim().slice(0, 16);
  if (code.length !== 4) throw new Error('Kode room harus 4 huruf.');
  if (!name) throw new Error('Nama harus diisi.');

  const metaSnap = await get(ref(db, `rooms/${code}/meta`));
  if (!metaSnap.exists()) throw new Error('Room tidak ditemukan.');
  const meta = metaSnap.val();

  const playersSnap = await get(ref(db, `rooms/${code}/players`));
  const players = playersSnap.val() || {};
  const existing = players[myUid];

  if (!existing) {
    if (meta.status !== 'lobby') throw new Error('Permainan sudah berjalan.');
    const nonHostCount = Object.values(players).filter(p => !p.isHost).length;
    if (nonHostCount >= (meta.maxPlayers || MAX_PLAYERS)) throw new Error('Room penuh.');
    await set(ref(db, `rooms/${code}/players/${myUid}`), {
      name, score: 0, isHost: false, online: true, joinedAt: Date.now(),
    });
    onDisconnect(ref(db, `rooms/${code}/players/${myUid}/online`)).set(false);
  } else {
    await set(ref(db, `rooms/${code}/players/${myUid}/online`), true);
  }

  playerState.code = code;
  playerState.uid = myUid;
  playerState.name = existing?.name || name;
  playerState.isHost = false;
  playerState.metaStatus = meta.status;
  playerState.maxRounds = typeof meta.maxRounds === 'number'
    ? Math.max(MIN_ROUNDS, Math.min(MAX_ROUNDS_LIMIT, meta.maxRounds))
    : DEFAULT_MAX_ROUNDS;
  playerState.lastRoundNumber = 0;
  playerState.lastCardsKey = null;
  playerState.clickedThisRound = false;
  playerState.picks = {};
  playerState.roundEndedShown = null;

  saveSession();

  const btnLeave = document.getElementById('btnLeaveGame');
  if (btnLeave && !btnLeave._wired) {
    btnLeave._wired = true;
    btnLeave.addEventListener('click', () => {
      if (confirm('Keluar dari permainan?')) playerLeave();
    });
  }

  if (!playerState.antiCheat) {
    playerState.antiCheat = createAntiCheat({
      onFlag: (type, extra) => reportPlayerFlag(type, extra),
      getContext: () => ({ code: playerState.code, round: playerState.currentRound?.number }),
      // [F1] Loose equality
      isRoundActive: () => {
        const r = playerState.currentRound;
        return !!(r && r.endedAt == null && Date.now() < r.startedAt + ROUND_TIMEOUT_MS);
      },
    });
    playerState.antiCheat.start();
  }

  playerWatchRoom();
}

function playerWatchRoom() {
  playerState.unsub.forEach(fn => { try { fn(); } catch {} });
  playerState.unsub = [];
  const code = playerState.code;

  playerState.unsub.push(onValue(ref(db, `rooms/${code}/meta`), (snap) => {
    const meta = snap.val();
    if (!meta) { toast('Room dibubarkan.'); playerLeave(); return; }
    const prev = playerState.metaStatus;
    playerState.metaStatus = meta.status;
    playerState.maxRounds = typeof meta.maxRounds === 'number'
      ? Math.max(MIN_ROUNDS, Math.min(MAX_ROUNDS_LIMIT, meta.maxRounds))
      : DEFAULT_MAX_ROUNDS;

    if (prev === 'finished' && meta.status !== 'finished') {
      playerState.picks = {};
      playerState.lastRoundNumber = 0;
      playerState.lastCardsKey = null;
      playerState.clickedThisRound = false;
      playerState.roundEndedShown = null;
    }

    if (meta.status === 'finished') playerShowResult();
    else if (meta.status === 'lobby') {
      if (playerState.currentScreen !== 'screen-multi-join') playerShowLobby();
    }
  }));

  playerState.unsub.push(onValue(ref(db, `rooms/${code}/players`), (snap) => {
    const players = snap.val() || {};
    playerState.players = players;
    if (!players[myUid]) { toast('Anda dikeluarkan.'); playerLeave(); return; }
    if (playerState.currentScreen === 'screen-multi-lobby') playerRenderLobby();
    if (playerState.currentScreen === 'screen-game') playerRenderScores();
    if (playerState.currentScreen === 'screen-result') playerRenderResult();
  }));

  playerState.unsub.push(onValue(ref(db, `rooms/${code}/currentRound`), (snap) => {
    const round = snap.val();
    const prev = playerState.currentRound;
    playerState.currentRound = round;

    if (!round) {
      stopPlayerCountdown();
      if (playerState.currentScreen !== 'screen-game') {
        playerShowGame();
      }
      playerRenderGame();
      updatePlayerAnswerBadge(null);
      return;
    }

    const isNewRound = !prev || prev.number !== round.number;
    if (isNewRound) {
      playerState.lastRoundNumber = round.number;
      playerState.lastCardsKey = null;
      playerState.clickedThisRound = false;
      playerState.roundEndedShown = null;
      if (round.number === 1) playerState.picks = {};
    }

    if (playerState.metaStatus === 'finished') {
      playerShowResult();
    } else {
      playerShowGame();
      playerRenderGame();
    }

    // [F1] Loose equality
    if (round.endedAt == null) {
      startPlayerCountdown();
    } else {
      stopPlayerCountdown();
      if (playerState.roundEndedShown !== round.number) {
        playerState.roundEndedShown = round.number;
        showRoundEnded(round);
      }
    }

    updatePlayerAnswerBadge(round);
  }));

  playerState.unsub.push(onValue(ref(db, `rooms/${code}/picks/${myUid}`), (snap) => {
    const allPicks = snap.val() || {};
    playerState.picks = allPicks;
    const round = playerState.currentRound;
    if (!round) return;
    const pick = allPicks[round.number];
    if (!pick) return;
    const fieldEl = document.getElementById('field') || document.getElementById('cardField');
    playerState.clickedThisRound = true;
    lockField(fieldEl, pick);
  }));

  playerShowLobby();
}

function playerShowScreen(id) { showScreen(id); playerState.currentScreen = id; }

function playerShowJoinForm({ prefilledRoom = null } = {}) {
  playerShowScreen('screen-multi-join');
  const codeInput = document.getElementById('joinCode');
  const nameInput = document.getElementById('joinName');
  const btnJoin   = document.getElementById('btnJoin');
  if (codeInput && prefilledRoom) codeInput.value = prefilledRoom.toUpperCase();
  if (nameInput) nameInput.value = playerState.name || '';
  if (btnJoin && !btnJoin._wired) {
    btnJoin._wired = true;
    btnJoin.addEventListener('click', async () => {
      const code = (document.getElementById('joinCode')?.value || '').trim();
      const name = (document.getElementById('joinName')?.value || '').trim();
      try {
        btnJoin.disabled = true;
        await playerJoinRoom(code, name);
      } catch (e) {
        toast(e.message || 'Gagal bergabung.');
      } finally {
        btnJoin.disabled = false;
      }
    });
  }
}

function playerShowLobby() {
  if (playerState.currentScreen !== 'screen-multi-lobby') {
    stopPlayerCountdown();
  }
  playerShowScreen('screen-multi-lobby');
  playerRenderLobby();
}

function playerShowGame() {
  if (playerState.currentScreen !== 'screen-game') {
    playerShowScreen('screen-game');
    playerState.lastCardsKey = null;
  }
}

function playerShowResult() {
  stopPlayerCountdown();
  playerShowScreen('screen-result');
  playerRenderResult();
}

function playerRenderLobby() {
  const roomEl = document.getElementById('lobbyCode');
  if (roomEl) roomEl.textContent = playerState.code || '----';
  const listEl = document.getElementById('lobbyPlayers');
  const countEl = document.getElementById('lobbyCount');
  const entries = Object.entries(playerState.players || {});
  if (countEl) countEl.textContent = entries.length;
  if (listEl) {
    listEl.innerHTML = entries.map(([uid, p]) => `
      <li class="lobby-item ${uid === myUid ? 'you' : ''} ${p.online ? '' : 'offline'}">
        <span class="player-name">${escHtml(p.name || '?')}${p.isHost ? ' 👑' : ''}</span>
      </li>
    `).join('');
  }
}

function playerRenderGame() {
  const round = playerState.currentRound;
  const meaningEl = document.getElementById('meaning') || document.getElementById('prompt');
  const fieldEl = document.getElementById('field') || document.getElementById('cardField');

  if (!round) {
    renderPrompt(meaningEl, '', 'Menunggu soal dari wasit…');
    if (fieldEl) fieldEl.innerHTML = '<p class="hint">Menunggu wasit memilih kanji…</p>';
    playerRenderScores();
    return;
  }

  renderPrompt(meaningEl, round.targetReading, round.targetMeaning);

  const cardIds = Object.keys(round.cards || {});
  const cardsKey = cardIds.join(',');
  if (cardsKey !== playerState.lastCardsKey) {
    playerState.lastCardsKey = cardsKey;
    renderField(fieldEl, cardIds, round.cards);
    wireFieldClicks();
  }

  playerRenderScores();

  const pick = playerState.picks[round.number];
  if (pick) {
    playerState.clickedThisRound = true;
    lockField(fieldEl, pick);
  }

  // [F1] Loose equality
  if (round.endedAt != null) {
    highlightCorrectCard(fieldEl, round.targetCardId);
  }
}

function playerRenderScores() {
  const el = document.getElementById('scores') || document.getElementById('playerScores');
  if (!el) return;
  renderScores(el, playerState.players, myUid, {});
}

function playerRenderResult() {
  const el = document.getElementById('resultList');
  if (!el) return;
  const list = Object.entries(playerState.players || {})
    .filter(([_, p]) => !p.isHost)
    .sort((a, b) => (Number(b[1].score) || 0) - (Number(a[1].score) || 0));
  el.innerHTML = list.map(([uid, p], i) => {
    const score = Number(p.score) || 0;
    const medal = i === 0 ? '🥇' : i === 1 ? '🥈' : i === 2 ? '🥉' : `${i + 1}.`;
    return `
      <div class="result-row ${uid === myUid ? 'you' : ''} ${score < 0 ? 'negative' : ''}">
        <span class="rank">${medal}</span>
        <span class="name">${escHtml(p.name || '?')}</span>
        <span class="pts ${score < 0 ? 'negative' : ''}">${score}</span>
      </div>`;
  }).join('');
}

function updatePlayerAnswerBadge(round) {
  const container = document.getElementById('playerAnswerBadge');
  if (!container) return;

  const maxRounds = playerState.maxRounds || DEFAULT_MAX_ROUNDS;
  const roundInfo = round ? ` · Ronde ${round.number} / ${maxRounds}` : '';

  if (!round) {
    const cEl = document.getElementById('playerAnswerCount');
    const tEl = document.getElementById('playerTotalPlayers');
    if (cEl && tEl) {
      cEl.textContent = '0';
      tEl.textContent = '0';
      const info = container.querySelector('.round-info-player');
      if (info) info.textContent = '';
    } else {
      container.textContent = '';
    }
    return;
  }

  const cEl = document.getElementById('playerAnswerCount');
  const tEl = document.getElementById('playerTotalPlayers');
  if (cEl && tEl) {
    cEl.textContent = String(round.answerCount || 0);
    tEl.textContent = String(round.totalPlayers || 0);
    let info = container.querySelector('.round-info-player');
    if (!info) {
      info = document.createElement('span');
      info.className = 'round-info-player';
      info.style.cssText = 'margin-left:8px;color:#6b4a2a;font-weight:600;';
      container.appendChild(info);
    }
    info.textContent = roundInfo;
  } else {
    container.textContent =
      `Menjawab: ${round.answerCount || 0} / ${round.totalPlayers || 0}${roundInfo}`;
  }
}

function startPlayerCountdown() {
  stopPlayerCountdown();
  const r = playerState.currentRound;
  // [F1] Loose equality
  if (!r || r.endedAt != null) return;
  const tick = () => {
    const elapsed = Date.now() - r.startedAt;
    const remainingSec = Math.max(0, Math.ceil((ROUND_TIMEOUT_MS - elapsed) / 1000));

    const bigEl = document.getElementById('playerRoundTimer')
              || document.getElementById('roundTimer');
    if (bigEl) bigEl.textContent = String(remainingSec);

    const tagEl = document.getElementById('playerRemainTag');
    if (tagEl) tagEl.innerHTML = `SISA<br>${remainingSec}`;

    if (remainingSec <= 0) {
      stopPlayerCountdown();
      const fieldEl = document.getElementById('field') || document.getElementById('cardField');
      lockAllCards(fieldEl);
    }
  };
  tick();
  playerState.countdownTimer = setInterval(tick, 250);
}

function stopPlayerCountdown() {
  if (playerState.countdownTimer) {
    clearInterval(playerState.countdownTimer);
    playerState.countdownTimer = null;
  }
}

function showRoundEnded(round) {
  const fieldEl = document.getElementById('field') || document.getElementById('cardField');
  highlightCorrectCard(fieldEl, round.targetCardId);
  const card = round.cards?.[round.targetCardId];
  const msg = `Ronde ${round.number} selesai — kartu benar: ${card?.kanji || '?'} (${card?.meaning || ''})`;
  toast(msg, '');
}

function wireFieldClicks() {
  const fieldEl = document.getElementById('field') || document.getElementById('cardField');
  if (!fieldEl) return;
  fieldEl.querySelectorAll('.card').forEach(btn => {
    if (btn._wired) return;
    btn._wired = true;
    btn.addEventListener('click', () => handleCardClick(btn));
  });
}

async function handleCardClick(btn) {
  const cardId = btn.dataset.id;
  const round = playerState.currentRound;
  const code = playerState.code;
  if (!cardId || !round || !code) return;

  // [F1] Loose equality
  if (round.endedAt != null) {
    toast('Terlambat — ronde sudah berakhir.', 'warn');
    return;
  }
  if (Date.now() >= round.startedAt + ROUND_TIMEOUT_MS) {
    toast('Waktu habis.', 'warn');
    return;
  }
  if (playerState.clickedThisRound || playerState.picks[round.number]) return;
  if (btn.disabled || btn.classList.contains('correct') || btn.classList.contains('wrong')) return;

  if (round.roundPlayers && !round.roundPlayers[myUid]) {
    toast('Ronde sedang berlangsung — tunggu ronde berikutnya.', 'warn');
    return;
  }

  const fieldEl = document.getElementById('field') || document.getElementById('cardField');
  const correct = (cardId === round.targetCardId);
  const pick = { cardId, correct, at: Date.now() };

  playerState.clickedThisRound = true;
  playerState.picks[round.number] = pick;
  lockField(fieldEl, pick);

  const pickRef = ref(db, `rooms/${code}/picks/${myUid}/${round.number}`);
  try {
    await set(pickRef, pick);
  } catch (e) {
    console.warn('[pick] write failed:', e.message);
    try {
      const snap = await get(pickRef);
      const existing = snap.val();
      if (existing) {
        playerState.picks[round.number] = existing;
        lockField(fieldEl, existing);
      }
    } catch {}
    toast('Terlambat — ronde sudah berakhir.', 'warn');
    return;
  }

  try {
    await runTransaction(
      ref(db, `rooms/${code}/currentRound/answerCount`),
      (cur) => (typeof cur === 'number' ? cur : 0) + 1
    );
  } catch (e) { console.warn('[answerCount] tx gagal:', e); }

  if (correct) {
    let isFirst = false;
    try {
      const tx = await runTransaction(
        ref(db, `rooms/${code}/currentRound/firstCorrectUid`),
        (cur) => (cur === null || cur === undefined) ? myUid : cur
      );
      isFirst = (tx.snapshot.val() === myUid);
    } catch (e) { console.warn('[firstCorrectUid] tx gagal:', e); }

    const poin = isFirst ? ROUND_ANSWER_POINTS.FIRST : ROUND_ANSWER_POINTS.NEXT;
    await addScore(code, myUid, poin);
    toast(isFirst ? `🏆 Pertama! +${poin} poin` : `✅ Benar! +${poin} poin`, '');
  } else {
    await addScore(code, myUid, ROUND_ANSWER_POINTS.WRONG);
    toast(`❌ Salah! ${ROUND_ANSWER_POINTS.WRONG} poin`, 'warn');
  }
}

async function playerLeave() {
  stopPlayerCountdown();
  if (playerState.antiCheat) { try { playerState.antiCheat.stop(); } catch {} playerState.antiCheat = null; }
  playerState.unsub.forEach(fn => { try { fn(); } catch {} });
  playerState.unsub = [];
  const code = playerState.code;
  const uid  = playerState.uid;
  playerState.code = null; playerState.uid = null;
  playerState.currentRound = null; playerState.players = {};
  playerState.lastCardsKey = null; playerState.lastRoundNumber = 0;
  playerState.clickedThisRound = false; playerState.currentScreen = null;
  playerState.picks = {};
  playerState.roundEndedShown = null;
  clearSession();
  if (code && uid) { try { await remove(ref(db, `rooms/${code}/players/${uid}`)); } catch {} }
  location.href = 'play.html?mode=multi';
}

// =========================================================
// INIT
// =========================================================
export async function initHost() {
  hostRenderBookList();
  hostWireSetupControls();

  try {
    await signIn();
    myUid = auth.currentUser.uid;
    console.info('[host] auth OK, uid:', myUid);
  } catch (e) {
    console.error('[host] auth gagal:', e);
    toast('Gagal autentikasi. Periksa koneksi & Firebase.');
  }
}

function hostWireSetupControls() {
  const btnAll         = document.getElementById('btnAll');
  const btnNone        = document.getElementById('btnNone');
  const btnCreate      = document.getElementById('btnCreateRoom');
  const maxInput       = document.getElementById('maxPlayersInput');
  const maxRoundsInput = document.getElementById('maxRoundsInput');

  if (btnAll) btnAll.onclick = () => {
    document.querySelectorAll('#bookList input[type="checkbox"]').forEach(c => { c.checked = true; });
    hostUpdatePool();
  };
  if (btnNone) btnNone.onclick = () => {
    document.querySelectorAll('#bookList input[type="checkbox"]').forEach(c => {
      c.checked = false;
      if (c.classList.contains('book-check')) c.indeterminate = false;
    });
    hostUpdatePool();
  };
  if (btnCreate) btnCreate.onclick = async () => {
    const pool = hostState._pendingPool || [];
    const maxPlayers = Math.max(2, Math.min(MAX_PLAYERS, Number(maxInput?.value) || 8));
    const maxRounds = Math.max(
      MIN_ROUNDS,
      Math.min(MAX_ROUNDS_LIMIT, Number(maxRoundsInput?.value) || DEFAULT_MAX_ROUNDS)
    );
    if (pool.length < MIN_POOL) { toast(`Pilih minimal ${MIN_POOL} kanji.`); return; }
    try {
      btnCreate.disabled = true;
      await hostCreateRoom(pool, maxPlayers, maxRounds);
    } catch (e) {
      console.error(e);
      toast(e.message || 'Gagal membuat room.');
      btnCreate.disabled = false;
    }
  };

  const btnStart   = document.getElementById('btnStartGame');
  const btnFinish  = document.getElementById('btnFinishGame');
  const btnReview  = document.getElementById('btnReviewFlags');
  const btnAgain   = document.getElementById('btnPlayAgain');
  const btnCopy    = document.getElementById('btnCopyCode');

  if (btnStart)  btnStart.onclick  = hostStartGame;
  if (btnFinish) btnFinish.onclick = handleFinishClick;
  if (btnReview) btnReview.onclick = hostShowReview;
  if (btnAgain)  btnAgain.onclick  = hostPlayAgain;
  if (btnCopy) btnCopy.onclick = () => {
    const txt = (document.getElementById('roomCode')?.textContent || '').trim();
    if (!txt || txt === '----') return;
    navigator.clipboard?.writeText(txt).then(
      () => toast('Kode disalin!'),
      () => toast('Gagal menyalin.')
    );
  };

  document.querySelectorAll('[data-disband]').forEach(btn => {
    btn.onclick = () => {
      if (confirm('Bubarkan room? Semua pemain akan dikeluarkan.')) hostDisband();
    };
  });

  document.getElementById('btnCloseReview')?.addEventListener('click', () => {
    document.getElementById('reviewDialog')?.close();
  });

  if (maxRoundsInput) {
    maxRoundsInput.addEventListener('input', updateRoundsEstimate);
    maxRoundsInput.addEventListener('change', updateRoundsEstimate);
  }
  updateRoundsEstimate();
}

export async function initPlayer({ prefilledRoom = null } = {}) {
  await signIn();
  myUid = auth.currentUser.uid;

  const session = readSession();
  if (session && Date.now() - session.savedAt < SESSION_TTL_MS) {
    try {
      playerState.name = session.name;
      await playerJoinRoom(session.code, session.name);
      return;
    } catch (e) {
      console.warn('session reconnect failed:', e);
      clearSession();
    }
  }
  playerShowJoinForm({ prefilledRoom });
}
