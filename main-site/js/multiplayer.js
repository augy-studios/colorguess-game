// Network games for up to eight players: one device hosts and up to seven
// join with a six character code, over net.js. The host is authoritative,
// per docs/STUN-p2p-spec.md: every player is shown the same question at the same
// time, guests send their picks, and the host decides when a question ends,
// records every answer and sends the whole state back, 20 times a second and
// on every change. A guest shows nothing as decided until a snapshot says so.
//
// The questions themselves never travel: every device builds them from the
// seed, so a snapshot says only which one is up and how long is left.
//
// Messages, beyond the spec's hello, state, bye and full:
//
//   { type: "answer", q, pick, t }   guest to host, a pick for question q
//   { type: "ping" }                 guest to host, the guest's heartbeat
//   { type: "old", v }               host to guest, a different protocol
//   { type: "chat", text }           guest to host, a chat line (raw)
//   { type: "chat", from, name, text } host to every guest, the cleaned line
//   { type: "chatSlow" }             host to one guest, over the rate limit
//   { type: "kicked" }               host to one guest, removed from the game
//   { type: "host-reload" }          host to all, its page is unloading: rejoin
//   { type: "bye" }                  host to all, it left on purpose
//
// Chat is peer to peer only and never stored. The host cleans, rate limits
// and relays it; names come from its own player list.
//
// Seats are kept by a random key each browser holds, sent when it connects,
// so a guest whose page reloads comes back to its own seat and answers.
//
// Joining follows docs/CFTURN-p2p-spec.md: a direct, STUN only attempt first,
// and if that reports unreachable, one more attempt through the Cloudflare
// relay. The guest stays "connecting" across the switch. A relay that cannot
// be had (switched off, rate limited, offline) ends in the same unreachable
// message as the STUN only build. Only guests use the relay; the host is
// unchanged.

import {
  Host,
  Guest,
  generateCode,
  isValidCode,
  normaliseCode,
  getRelayIceServers,
  isRelayed,
  CODE_LENGTH,
  PROTOCOL_VERSION,
  RELAY_TIMEOUT_MS,
} from "./net.js";
import * as game from "./game.js";
import { parseSeed, MAX_QUESTIONS } from "./seed.js";
import { LEVELS, validAnswer, validAnswers } from "./quiz.js";
import { tally } from "./score.js";
import { api, clientKey } from "./api.js";
import { MatchSearch, formatWait, ONLINE_KEY, packResume, parseResume } from "./matchmaking.js";
import { getSettings } from "./settings.js";
import { qrToSvg } from "./qr.js";
import { copyText, escapeHtml, hydrateIcons, store } from "./ui.js";
import { cleanChat, chatEnabled } from "./chat-core.js";
import { makeChatRelay, makeBanList } from "./chat-relay.js";
import { getPlayerId } from "./player-id.js";
import * as chat from "./chat.js";

const HOST_CODE_KEY = "colorguessr.hostCode";
const LAST_CODE_KEY = "colorguessr.lastCode";
const SEAT_KEY = "colorguessr.seatKey";
// sessionStorage: the hidden ids of players this host removed (a JSON array,
// at most 50), so a reload that hosts the same code keeps them out.
const BANNED_PIDS_KEY = "colorguessr.bannedPids";
// sessionStorage: the code that last needed the relay, so a reconnect in this
// tab goes straight to it instead of failing the direct path for 15 seconds.
const RELAY_KEY = "colorguessr.relayCode";
// Relay credentials are fetched ahead while a slow direct attempt runs.
const PREFETCH_AFTER_MS = 5000;
const MAX_GUESTS = 7;
const SNAPSHOT_MS = 50;
const TICK_MS = 100;
const PING_MS = 1000;
const HOST_SILENCE_MS = 8000;
// Time, not missed snapshots: at 20 a second a few missed ones is an
// ordinary wifi stall, and a background host tab only ticks once a second.
const GUEST_STALE_MS = 2000;
// No snapshot this long in a game: the host is gone, hang up and rejoin.
const HOST_DEAD_MS = 6000;
// A guest that lost the host keeps asking for the same code this long.
const REJOIN_FOR_MS = 120000;
const REJOIN_DELAYS = [1500, 3000, 5000];
const COUNTDOWN_MS = 3000;
const REVEAL_MS = 2500;
// Allowed for a pick to travel to the host, on top of the time limit.
const GRACE_MS = 400;
const NAME_MAX = 20;
// Online matches: the host starts when the match is full, or after this long
// with at least two players. A guest retries a host that has not reached the
// broker yet.
const MATCH_WAIT_MS = 30000;
const MATCH_FULL_DELAY_MS = 1500;
const JOIN_RETRY_MS = 2000;
const JOIN_RETRY_FOR_MS = 20000;
const PHASES = ["lobby", "countdown", "ask", "answer", "over"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const $ = (id) => document.getElementById(id);

let role = null; // "host" | "guest" | null
let host = null;
let guest = null;
let code = "";
// host: the next game, { seed, difficulty, count }; seed null for the server
// to pick.
let plan = null;
// host: who is connected, by peer id: { id, key, name, lastHeard }.
let players = new Map();
// host: the game under way or just finished. See startGame().
let sess = null;
let netGame = 0;
let starting = false;
let retriedTaken = false;
// guest
let lastState = 0;
let reconnects = 0;
let wasConnected = false;
let rejoinSince = 0;
let rejoinTimer = null;
let rejoinBlocked = false; // full, old or removed: do not ask again
let hostGoneAt = 0;
let joinedFor = null;
let wakeLock = null;
// guest: which attempt is running, and the relay bookkeeping around it.
let mode = "direct"; // "direct" | "relay"
let attemptId = 0;
let fetchingRelay = false;
let viaRelay = false;
let prefetch = null;
let prefetchTimer = null;
// An online match, from the search to its game: { plan, size, detail, ... }.
// Null for hosting and joining with a code.
let online = null;
let search = null;
let searchStatus = null; // { at, waitedMs, searching }
let autoTimer = null;
let joinRetryTimer = null;
// host, after a reload: the note under the code, and the retry for a code the
// broker has not let go of yet.
let resumeNote = "";
let resumeHost = null; // { code, since }
const HOST_RETRY_MS = 2000;
const HOST_RETRY_FOR_MS = 20000;
// Chat. host: the relay with its rate limit, the players removed, and the
// number each browser key was given (0 is the host). guest: its own number
// and who the last snapshot listed.
let relay = makeChatRelay();
let banned = makeBanList();
let nums = new Map();
let nextNum = 1;
let myNum = null;
let roster = [];

/* ---- names and keys ---- */

function cleanName(value, fallback) {
  const name = typeof value === "string" ? Array.from(value.replace(/[\u0000-\u001f\u007f]/g, "").replace(/\s+/g, " ").trim()).slice(0, NAME_MAX).join("").trim() : "";
  return name || fallback;
}

function myName() {
  return getSettings().name ?? (role === "host" ? "Host" : "Guest");
}

function seatKey() {
  let key = store.get(SEAT_KEY);
  if (!/^[A-Za-z0-9]{12}$/.test(key ?? "")) {
    const bytes = crypto.getRandomValues(new Uint8Array(12));
    key = Array.from(bytes, (b) => "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789"[b % 56]).join("");
    store.set(SEAT_KEY, key);
  }
  return key;
}

/* ---- the adapter game.js calls ---- */

const adapter = {
  host(next) {
    cancelSearch();
    online = null;
    startHosting(next);
  },
  find(plan, size) {
    findMatch(plan, size);
  },
  answer(i, pick, t) {
    if (role === "host") recordAnswer(sess?.seats[0], i, pick, t);
    else guest?.send({ type: "answer", q: i, pick, t });
  },
  leave() {
    cancelSearch();
    online = null;
    forgetMatch();
    chat.reset();
    if (role === "host") stopHosting();
    else if (role === "guest") leaveGuest();
  },
  nextGame() {
    if (role === "host") startGame();
  },
  canKick: () => role === "host",
  kickAsk(n) {
    confirmKick(n);
  },
};

/* ---- hosting ---- */

function readStored(key) {
  const value = store.get(key);
  return isValidCode(value) ? normaliseCode(value) : null;
}

function joinLink(c) {
  return `${location.origin}/?join=${c}`;
}

async function startHosting(next, { fixedCode = null, resume = false } = {}) {
  closeAll();
  role = "host";
  plan = { ...next };
  players = new Map();
  sess = null;
  resetChatState();
  // The same code again after a reload keeps its removed players out; a
  // brand-new game starts with none saved.
  if (resume) banned.restorePids(readBannedPids());
  else session.remove(BANNED_PIDS_KEY);
  // An online match hosts under the code the server gave out, and leaves the
  // player's own host code alone.
  code = fixedCode ?? readStored(HOST_CODE_KEY) ?? generateCode();
  if (!fixedCode) store.set(HOST_CODE_KEY, code);
  // A reopened match: the same code under an ordinary party's lobby, with the
  // start left to the host's own button.
  if (resume) {
    resumeNote = `Reopened your game. Players can rejoin with code ${code}.`;
    resumeHost ??= { code, since: Date.now() };
  } else {
    resumeNote = "";
    resumeHost = null;
  }

  game.showPanel("net");
  $("netTitle").textContent = "Host a game";
  $("hostView").classList.remove("hidden");
  $("hostCode").textContent = code;
  $("hostQr").innerHTML = qrToSvg(joinLink(code));
  $("copyLinkLabel").textContent = "Copy link";
  $("newCodeBtn").classList.toggle("hidden", resume);
  $("netStartBtn").classList.remove("hidden");
  $("netRetryBtn").classList.add("hidden");
  renderOnline();
  renderLobby();
  setNetStatus(navigator.onLine === false ? "Multiplayer needs a connection to pair." : "Setting up the code.");
  if (online) {
    clearTimeout(autoTimer);
    autoTimer = setTimeout(autoStartOnline, MATCH_WAIT_MS);
  }

  const mine = new Host({ maxGuests: MAX_GUESTS });
  host = mine;
  mine.addEventListener("status", ({ detail }) => {
    if (host !== mine) return;
    if (detail.taken && online) {
      onlineFailed("That match could not be set up.");
      return;
    }
    if (detail.taken && resumeHost) {
      // Our own old registration may still be on the broker: ask again.
      if (Date.now() - resumeHost.since < HOST_RETRY_FOR_MS) {
        setNetStatus("Reopening your match.");
        clearTimeout(joinRetryTimer);
        joinRetryTimer = setTimeout(() => host === mine && startHosting(plan, { fixedCode: resumeHost.code, resume: true }), HOST_RETRY_MS);
      } else {
        stopHosting();
        setNetStatus("Could not reopen your match. The code is in use.", true);
      }
      return;
    }
    if (detail.taken && !retriedTaken) {
      // Another tab holds it, or the broker has not let go of it yet.
      retriedTaken = true;
      restartWithFreshCode();
      return;
    }
    if (detail.status === "waiting") retriedTaken = false;
    onHostStatus(detail);
  });
  // Asked when a link says hello, before it is seated or displaces anyone.
  mine.refuse = (id, metadata, pid) => banned.has(id, keyOf(metadata, id), pid);
  mine.addEventListener("join", ({ detail }) => {
    if (host === mine) onJoin(detail.id, detail.metadata, detail.pid);
  });
  mine.addEventListener("leave", ({ detail }) => {
    if (host === mine) onLeave(detail.id);
  });
  mine.addEventListener("message", ({ detail }) => {
    if (host === mine) onHostMessage(detail.message, detail.from);
  });

  try {
    await mine.start(code);
  } catch {
    if (host !== mine) return;
    host = null;
    setNetStatus("Could not load pairing. Check your connection.", true);
  }
}

function onHostStatus({ status, message }) {
  if (status === "error") {
    if (game.multi.isPlaying()) renderBar(message);
    else setNetStatus(message, true);
    return;
  }
  if (status === "connected") acquireWakeLock();
  renderLobby();
  renderBar();
}

const keyOf = (metadata, id) => (typeof metadata?.key === "string" && /^[A-Za-z0-9]{12}$/.test(metadata.key) ? metadata.key : id);

// `pid` is from the guest's hello, checked by the Host before this is called.
function onJoin(id, metadata, pid) {
  const key = keyOf(metadata, id);
  if (banned.has(id, key, pid)) {
    // Removed by the host earlier: told once, then refused again.
    refuse(id);
    return;
  }
  // The same browser twice: the newer link takes over.
  for (const [otherId, p] of players) {
    if (p.key === key && otherId !== id) {
      players.delete(otherId);
      const link = host?.links.get(otherId);
      if (link) host.drop(link);
    }
  }
  const name = cleanName(metadata?.name, `Player ${players.size + 2}`);
  if (!nums.has(key)) nums.set(key, nextNum++);
  players.set(id, { id, key, pid, num: nums.get(key), name, lastHeard: Date.now() });
  chat.system(`${name} joined`);
  // Back in its seat, if it had one.
  const seat = sess?.seats.find((s) => s.key === key);
  if (seat) {
    seat.id = id;
    seat.connected = true;
    pushStandings();
  }
  renderLobby();
  broadcast();
  if (online && !online.started && players.size + 1 >= online.size) {
    clearTimeout(autoTimer);
    autoTimer = setTimeout(autoStartOnline, MATCH_FULL_DELAY_MS);
  }
}

function onLeave(id) {
  const gone = players.get(id);
  if (gone) {
    relay.forget(gone.num);
    chat.system(`${gone.name} left`);
  }
  players.delete(id);
  const seat = sess?.seats.find((s) => s.id === id);
  if (seat) {
    seat.connected = false;
    pushStandings();
  }
  renderLobby();
  renderBar();
  broadcast();
}

function restartWithFreshCode() {
  store.remove(HOST_CODE_KEY);
  startHosting(plan);
}

function stopHosting() {
  clearTimeout(autoTimer);
  clearTimeout(joinRetryTimer);
  // Told first, so guests see "Host left" and not a frozen board.
  const old = host;
  old?.send({ type: "bye" });
  host = null;
  if (old) setTimeout(() => old.close(), 250);
  role = null;
  sess = null;
  players = new Map();
  resumeNote = "";
  resumeHost = null;
  forgetMatch();
  resetChatState();
  session.remove(BANNED_PIDS_KEY);
  releaseWakeLock();
}

function renderLobby() {
  const list = $("players");
  let entries =
    role === "host"
      ? [{ name: myName(), me: true, host: true }, ...[...players.values()].map((p) => ({ name: p.name, n: p.num, kick: true }))]
      : lobbyFromHost ?? [];
  // An online match shows who it found until the lobby itself has others.
  if (online?.detail && entries.length < 2) {
    entries = online.detail.players.map((p) => ({ name: cleanName(p.name, "Player"), host: p.host, me: role === "host" && p.host }));
  }
  list.innerHTML = entries
    .map(
      (p) =>
        `<li><span data-icon="user"></span><span class="pl-name">${escapeHtml(p.name)}</span>${p.host ? `<span class="pl-tag">host</span>` : ""}${
          p.me ? `<span class="pl-tag">you</span>` : ""
        }${p.kick ? `<button class="pl-kick" type="button" data-kick="${p.n}" aria-label="Remove ${escapeHtml(p.name)}">Remove</button>` : ""}</li>`
    )
    .join("");
  hydrateIcons(list);
  if (role !== "host") return;
  const n = players.size;
  $("netStartBtn").disabled = n === 0 || starting;
  if (host?.status === "waiting" || host?.status === "connected") {
    if (online) setNetStatus(`${n + 1} of ${online.size} players. Starting when everyone is in.`);
    else setNetStatus(n === 0 ? "Waiting for players to join." : `${n + 1} of 8 players. Start when everyone is in.`);
  }
}

// The game starts when the host says so, with everyone connected then.
// Later players wait for the next game.
async function startGame() {
  if (role !== "host" || starting) return;
  const guests = [...players.values()].slice(0, MAX_GUESTS);
  if (!guests.length) {
    // Everyone left after the last game: back to the code, to wait for more.
    sess = null;
    game.showPanel("net");
    renderLobby();
    setNetStatus("Wait for at least one other player to join.", true);
    return;
  }
  starting = true;
  if (online) online.started = true;
  clearTimeout(autoTimer);
  $("netStartBtn").disabled = true;
  setNetStatus("Starting.");
  try {
    const { seed, ticket } = await game.getTicket("multi", plan);
    sess = {
      netGame: ++netGame,
      seed,
      gameId: ticket?.gameId ?? null,
      seats: [
        { seat: 0, id: null, key: null, num: 0, name: myName(), answers: [], connected: true },
        ...guests.map((p, i) => ({ seat: i + 1, id: p.id, key: p.key, num: p.num, name: p.name, answers: [], connected: true })),
      ],
      phase: "countdown",
      q: -1,
      askedAt: 0,
      phaseEnds: Date.now() + COUNTDOWN_MS,
      board: [],
    };
    // Every game after the first gets a fresh seed the server picks.
    plan.seed = null;
    game.multi.begin({ seed, role: "host", ticket, netGame: sess.netGame });
    pushStandings();
    broadcast();
    renderBar();
  } finally {
    starting = false;
    renderLobby();
  }
}

const limitMs = () => LEVELS[sess.seed.difficulty].limit * 10;

function askNext(i) {
  sess.phase = "ask";
  sess.q = i;
  sess.askedAt = Date.now();
  sess.phaseEnds = sess.askedAt + limitMs() + GRACE_MS;
  game.multi.ask(i, limitMs());
  pushStandings();
  broadcast();
}

function revealNow() {
  const limit = LEVELS[sess.seed.difficulty].limit;
  for (const s of sess.seats) if (s.answers.length <= sess.q) s.answers.push([-1, limit]);
  sess.phase = "answer";
  sess.phaseEnds = Date.now() + REVEAL_MS;
  game.multi.reveal(sess.q, sess.seats[0].answers);
  pushStandings();
  broadcast();
}

function finishGame() {
  sess.phase = "over";
  pushStandings();
  // The host reports every seat's answers with its own, so the API can check
  // each guest's submission against what the host saw.
  game.multi.over(
    sess.seats[0].answers,
    sess.seats.map((s) => ({ seat: s.seat, answers: s.answers }))
  );
  broadcast();
}

function recordAnswer(seat, i, pick, t) {
  if (!sess || sess.phase !== "ask" || !seat || i !== sess.q || seat.answers.length !== i || pick === -1) return;
  if (!Number.isInteger(t)) return;
  // A pick can claim to be no quicker than the host could have seen it.
  const seen = Math.round((Date.now() - sess.askedAt + GRACE_MS) / 10);
  const answer = [pick, Math.max(0, Math.min(t, seen, LEVELS[sess.seed.difficulty].limit))];
  if (!validAnswer(sess.seed, answer)) return;
  seat.answers.push(answer);
  pushStandings();
  broadcast();
}

// Scores change only when an answer comes in or a question ends, so they are
// worked out then, not for every snapshot.
function pushStandings() {
  const over = sess.phase === "over";
  sess.board = sess.seats.map((s) => {
    const t = tally(sess.seed, s.answers);
    return {
      seat: s.seat,
      n: s.num,
      name: s.name,
      score: over ? t.total : t.subtotal,
      answered: sess.phase === "ask" && s.answers.length > sess.q,
      connected: s.connected,
    };
  });
  game.multi.standings(sess.board.map((p) => ({ ...p, me: p.seat === 0 })));
}

function snapshotFor(id) {
  if (!sess) {
    return {
      type: "state",
      game: 0,
      phase: "lobby",
      q: -1,
      msLeft: 0,
      seed: null,
      gameId: null,
      seat: null,
      players: [
        { name: myName(), score: 0, host: true, n: 0 },
        ...[...players.values()].map((p) => ({ name: p.name, score: 0, me: p.id === id, n: p.num })),
      ],
      mine: [],
    };
  }
  const mine = sess.seats.find((s) => s.id === id && s.seat > 0) ?? null;
  const now = Date.now();
  const msLeft = sess.phase === "ask" ? Math.max(0, sess.phaseEnds - GRACE_MS - now) : Math.max(0, sess.phaseEnds - now);
  return {
    type: "state",
    game: sess.netGame,
    phase: sess.phase,
    q: sess.q,
    msLeft: sess.phase === "over" ? 0 : msLeft,
    seed: sess.seed.text,
    gameId: sess.gameId,
    seat: mine ? mine.seat : null,
    players: sess.board.map((p) => ({ n: p.n, name: p.name, score: p.score, answered: p.answered, connected: p.connected, me: mine?.seat === p.seat })),
    mine: mine ? mine.answers : [],
  };
}

function broadcast() {
  if (role !== "host" || !host) return;
  for (const id of host.links.keys()) host.send(snapshotFor(id), id);
}

function onHostMessage(message, from) {
  if (banned.has(from)) return;
  const p = players.get(from);
  if (p) p.lastHeard = Date.now();

  switch (message.type) {
    case "hello":
      if (message.v !== PROTOCOL_VERSION) {
        host.send({ type: "old", v: PROTOCOL_VERSION }, from);
        return;
      }
      host.send(snapshotFor(from), from);
      return;
    case "answer": {
      const seat = sess?.seats.find((s) => s.id === from && s.seat > 0);
      if (Number.isInteger(message.q) && Number.isInteger(message.t)) recordAnswer(seat, message.q, message.pick, message.t);
      return;
    }
    case "chat":
      // Only players the host knows, with their name from the host's list.
      if (p) hostChat(p.num, p.name, message.text, from);
      return;
    case "bye": {
      // Leaving on purpose: the seat is freed, and the code stays live for
      // everyone else.
      const link = host.links.get(from);
      if (link) host.drop(link);
      onLeave(from);
      return;
    }
    default:
      // ping, and anything this build does not know: ignored, never thrown on.
      return;
  }
}

function hostTick() {
  if (role !== "host" || !host) return;
  const now = Date.now();
  // A guest silent this long has probably gone; its link is closed.
  for (const [id, p] of players) {
    if (now - p.lastHeard > HOST_SILENCE_MS) {
      const link = host.links.get(id);
      if (link) host.drop(link);
      onLeave(id);
    }
  }
  if (!sess) return;
  if (sess.phase === "countdown") {
    game.multi.countdown(sess.phaseEnds - now);
    if (now >= sess.phaseEnds) askNext(0);
  } else if (sess.phase === "ask") {
    const everyone = sess.seats.filter((s) => s.connected || s.seat === 0).every((s) => s.answers.length > sess.q);
    if (everyone || now >= sess.phaseEnds) revealNow();
  } else if (sess.phase === "answer" && now >= sess.phaseEnds) {
    if (sess.q + 1 < sess.seed.count) askNext(sess.q + 1);
    else finishGame();
  }
}

/* ---- joining ---- */

let lobbyFromHost = null;

const session = {
  get(key) {
    try {
      return sessionStorage.getItem(key);
    } catch {
      return null;
    }
  },
  set(key, value) {
    try {
      sessionStorage.setItem(key, value);
    } catch {
      // Not remembered: the next reconnect tries direct first.
    }
  },
  remove(key) {
    try {
      sessionStorage.removeItem(key);
    } catch {
      // Nothing to forget.
    }
  },
};

// `forceRelay` skips the direct attempt, for testing from the console.
export async function join(input, { forceRelay = false, fromSearch = false, rejoin = false } = {}) {
  const c = normaliseCode(input);
  if (!isValidCode(c)) {
    const field = $("joinInput");
    field.classList.remove("shake");
    void field.offsetWidth;
    field.classList.add("shake");
    field.focus();
    $("joinNote").textContent = `A code is ${CODE_LENGTH} characters.`;
    return;
  }
  $("joinNote").textContent = "";
  if (role !== "guest" || code !== c) reconnects = 0;
  if (!rejoin) resetRejoin();
  if (!fromSearch && !online?.detail) online = null;
  closeAll();
  role = "guest";
  code = c;
  lastState = 0;

  if (!game.multi.inGame()) {
    game.showPanel("net");
    $("netTitle").textContent = "Join a game";
    $("hostView").classList.add("hidden");
    $("newCodeBtn").classList.add("hidden");
    $("netStartBtn").classList.add("hidden");
    lobbyFromHost = null;
    renderOnline();
    renderLobby();
  }
  $("netRetryBtn").classList.add("hidden");
  setNetStatus(navigator.onLine === false ? "Multiplayer needs a connection to pair." : `Connecting to ${c}.`);

  // Skip the direct attempt if this code needed the relay last time.
  const relayFirst = forceRelay || session.get(RELAY_KEY) === c;
  await attempt(relayFirst ? "relay" : "direct");
}

function resetRejoin() {
  clearTimeout(rejoinTimer);
  wasConnected = false;
  rejoinSince = 0;
  rejoinBlocked = false;
  hostGoneAt = 0;
  reconnects = 0;
}

// Ask for the same code again, backing off, for about two minutes. False
// when it is time to give up.
function scheduleRejoin() {
  if (role !== "guest" || rejoinBlocked) return false;
  const now = Date.now();
  rejoinSince ||= now;
  if (now - rejoinSince > REJOIN_FOR_MS) return false;
  const c = code;
  const delay = REJOIN_DELAYS[Math.min(reconnects, REJOIN_DELAYS.length - 1)];
  reconnects++;
  clearTimeout(rejoinTimer);
  rejoinTimer = setTimeout(() => role === "guest" && code === c && join(c, { rejoin: true }), delay);
  return true;
}

// The host is gone or silent: hang up the dead link and keep trying.
function hostGone() {
  if (role !== "guest" || rejoinBlocked) return;
  hostGoneAt ||= Date.now();
  attemptId++;
  guest?.close();
  guest = null;
  if (!scheduleRejoin()) giveUpRejoin();
  renderBar();
}

// Out of tries: back to the join screen with the retry button.
function giveUpRejoin() {
  clearTimeout(rejoinTimer);
  leaveGuest();
  game.endGame();
  game.showPanel("net");
  $("netTitle").textContent = "Join a game";
  $("hostView").classList.add("hidden");
  $("newCodeBtn").classList.add("hidden");
  $("netStartBtn").classList.add("hidden");
  lobbyFromHost = null;
  renderLobby();
  setNetStatus("Host disconnected. Could not reconnect.", true);
  showRetry();
}

async function attempt(next) {
  const id = ++attemptId;
  mode = next;
  viaRelay = false;
  clearTimeout(prefetchTimer);
  const old = guest;
  guest = null;
  old?.close();

  let iceServers; // undefined: STUN only
  if (mode === "relay") {
    fetchingRelay = true;
    if (!game.multi.isPlaying()) setNetStatus("Trying another route.");
    renderBar();
    const pending = prefetch;
    prefetch = null;
    iceServers = await (pending || getRelayIceServers());
    fetchingRelay = false;
    if (id !== attemptId || role !== "guest") return; // left, or superseded
    if (!iceServers) {
      // Relay unavailable: reported exactly as the STUN only build does.
      onGuestStatus({ status: "unreachable", relay: true });
      return;
    }
  }

  const mine = new Guest();
  guest = mine;
  mine.addEventListener("status", ({ detail }) => {
    if (guest === mine) onGuestStatus({ ...detail, relay: mode === "relay" });
  });
  mine.addEventListener("message", ({ detail }) => {
    if (guest === mine) onGuestMessage(detail.message);
  });

  try {
    await mine.connect(code, { name: myName(), key: seatKey() }, {
      hello: { pid: getPlayerId() },
      iceServers,
      timeoutMs: mode === "relay" ? RELAY_TIMEOUT_MS : undefined,
    });
    if (!online) store.set(LAST_CODE_KEY, code);
  } catch {
    if (guest !== mine) return;
    guest = null;
    setNetStatus("Could not load pairing. Check your connection.", true);
    showRetry();
  }
}

const UNREACHABLE =
  "Could not reach the other device. Try joining the same wifi, or turn on a hotspot on one and join it from the other. Check the code is still the one on screen.";

function onGuestStatus({ status, message, relay, type }) {
  const inGame = game.multi.isPlaying();

  if (status === "connecting" && mode === "direct") {
    // Warm the relay credentials while a slow direct attempt is still running.
    clearTimeout(prefetchTimer);
    const mine = guest;
    prefetchTimer = setTimeout(() => {
      if (mode === "direct" && guest === mine && mine?.status === "connecting") prefetch = getRelayIceServers();
    }, PREFETCH_AFTER_MS);
  } else if (status !== "connecting") {
    clearTimeout(prefetchTimer);
  }

  // An online host may not have reached the broker yet: ask again.
  if (status === "error" && type === "peer-unavailable" && online && !online.connected && !inGame) {
    if (Date.now() - online.joinStart < JOIN_RETRY_FOR_MS) {
      setNetStatus("Connecting to the host.");
      clearTimeout(joinRetryTimer);
      joinRetryTimer = setTimeout(() => role === "guest" && online && join(code, { fromSearch: true }), JOIN_RETRY_MS);
      return;
    }
    onlineFailed("Could not reach the host of the match.");
    return;
  }

  // The direct path failed: one retry through the relay, never more. The
  // user sees "connecting" throughout, never this unreachable.
  if (status === "unreachable" && mode === "direct") {
    attempt("relay");
    return;
  }

  // Lost the host mid-game: peer-unavailable just means it has not
  // registered again yet. Keep asking.
  if ((status === "error" || status === "unreachable") && (inGame || wasConnected) && !rejoinBlocked) {
    hostGoneAt ||= Date.now();
    if (!scheduleRejoin()) giveUpRejoin();
    renderBar();
    return;
  }

  if (status === "connecting" && relay && !inGame) {
    setNetStatus("Trying another route.");
  } else if (status === "connected") {
    reconnects = 0;
    rejoinSince = 0;
    hostGoneAt = 0;
    wasConnected = true;
    if (online) online.connected = true;
    if (relay) session.set(RELAY_KEY, code);
    else session.remove(RELAY_KEY);
    prefetch = null;
    acquireWakeLock();
    if (!inGame) setNetStatus("Connected. Waiting for the host to start.");
    // A relay attempt keeps the STUN entries, so a direct pair can still win.
    const mine = guest;
    if (relay) {
      isRelayed(mine?.link).then((yes) => {
        if (guest !== mine || mine.status !== "connected") return;
        viaRelay = yes;
        if (!game.multi.isPlaying() && !lobbyFromHost) {
          setNetStatus(yes ? "Connected via relay. Waiting for the host to start." : "Connected. Waiting for the host to start.");
        }
        renderBar();
      });
    }
  } else if (status === "dropped") {
    // Probably coming back: ask again, backing off, for a couple of minutes.
    hostGoneAt ||= Date.now();
    if (!scheduleRejoin()) giveUpRejoin();
  } else if (status === "unreachable" || status === "error") {
    const text = status === "unreachable" ? UNREACHABLE : message;
    if (inGame) {
      renderBar(text);
    } else if (online && !online.connected) {
      onlineFailed(text);
    } else {
      setNetStatus(text, true);
      showRetry();
    }
  }
  renderBar();
}

function cleanPlayers(list) {
  return list.map((p) => ({
    name: cleanName(p.name, "Player"),
    score: p.score,
    answered: p.answered === true,
    connected: p.connected !== false,
    me: p.me === true,
    host: p.host === true,
    n: Number.isInteger(p.n) && p.n >= 0 && p.n < 100 ? p.n : null,
  }));
}

function validSnapshot(s) {
  if (!Number.isInteger(s.game) || s.game < 0 || !PHASES.includes(s.phase)) return false;
  if (!Number.isInteger(s.q) || s.q < -1 || s.q >= MAX_QUESTIONS) return false;
  if (typeof s.msLeft !== "number" || !(s.msLeft >= 0 && s.msLeft <= 60000)) return false;
  if (!Array.isArray(s.players) || s.players.length < 1 || s.players.length > MAX_GUESTS + 1) return false;
  const okPlayer = (p) =>
    p && typeof p === "object" && typeof p.name === "string" && p.name.length <= 64 && Number.isInteger(p.score) && p.score >= 0 && p.score < 1e8;
  if (!s.players.every(okPlayer)) return false;
  if (s.phase === "lobby") return true;
  const seed = parseSeed(s.seed);
  if (!seed || s.q >= seed.count) return false;
  if (s.seat !== null && !(Number.isInteger(s.seat) && s.seat >= 1 && s.seat <= MAX_GUESTS)) return false;
  if (s.gameId !== null && !(typeof s.gameId === "string" && UUID.test(s.gameId))) return false;
  return validAnswers(seed, s.mine);
}

function onGuestMessage(message) {
  switch (message.type) {
    case "state":
      if (!validSnapshot(message)) return;
      lastState = Date.now();
      applySnapshot(message);
      return;
    case "full":
      stopRejoin("This game is full.");
      return;
    case "old":
      stopRejoin("The host's device is on a different version. Reload both and try again.");
      return;
    case "host-reload":
      hostGone();
      return;
    case "bye":
      online = null;
      stopRejoin("Host left the game.", true);
      return;
    case "chat":
      if (Number.isInteger(message.from) && typeof message.name === "string" && typeof message.text === "string") {
        chat.receive({ n: message.from, name: cleanName(message.name, "Player"), text: message.text, me: message.from === myNum });
      }
      return;
    case "chatSlow":
      chat.slowDown();
      return;
    case "kicked":
      onKicked();
      return;
    default:
      return;
  }
}

// No more asking: the host said no, or left. Back to the join screen.
function stopRejoin(text, endBoard = false) {
  rejoinBlocked = true;
  clearTimeout(rejoinTimer);
  clearTimeout(joinRetryTimer);
  attemptId++;
  const inGame = game.multi.inGame();
  leaveGuest();
  if (inGame || endBoard) game.endGame();
  game.showPanel("net");
  $("netTitle").textContent = "Join a game";
  $("hostView").classList.add("hidden");
  $("newCodeBtn").classList.add("hidden");
  $("netStartBtn").classList.add("hidden");
  lobbyFromHost = null;
  renderLobby();
  setNetStatus(text, true);
  showRetry();
}

function applySnapshot(s) {
  const list = cleanPlayers(s.players);
  roster = list.filter((p) => p.n !== null).map((p) => ({ n: p.n, name: p.name, me: p.me }));
  myNum = list.find((p) => p.me)?.n ?? myNum;
  chat.refreshPeople();
  if (s.phase === "lobby" || s.seat === null) {
    lobbyFromHost = list;
    if (!game.multi.inGame()) {
      game.showPanel("net");
      renderLobby();
      setNetStatus(
        s.phase === "lobby" || s.phase === "over"
          ? "Connected. Waiting for the host to start."
          : "A game is under way. You will play in the next one."
      );
    }
    return;
  }

  const seed = parseSeed(s.seed);
  let g = game.current();
  if (!g || g.mode !== "multi" || g.netGame !== s.game) {
    g = game.multi.begin({ seed, role: "guest", netGame: s.game });
    joinedFor = null;
  }
  // This player's own start ticket, for the leaderboard.
  if (s.gameId && joinedFor !== s.game) {
    joinedFor = s.game;
    const forGame = g;
    api
      .join(s.gameId, s.seat)
      .then(() => {
        if (game.current() === forGame) game.multi.setTicket({ gameId: s.gameId });
      })
      .catch(() => {
        // Not scored for this player; the game plays the same.
      });
  }
  const mine = s.mine.map(([pick, t]) => [pick, t]);
  if (s.phase === "countdown") game.multi.countdown(s.msLeft);
  else if (s.phase === "ask") game.multi.ask(s.q, s.msLeft);
  else if (s.phase === "answer") game.multi.reveal(s.q, mine);
  else if (s.phase === "over") game.multi.over(mine);
  game.multi.standings(list);
  renderBar();
}

function leaveGuest() {
  clearTimeout(rejoinTimer);
  wasConnected = false;
  rejoinSince = 0;
  hostGoneAt = 0;
  attemptId++;
  clearTimeout(prefetchTimer);
  prefetch = null;
  fetchingRelay = false;
  guest?.leave();
  guest = null;
  role = null;
  roster = [];
  myNum = null;
  forgetMatch();
  chat.reset();
  store.remove(LAST_CODE_KEY);
  session.remove(RELAY_KEY);
  releaseWakeLock();
}

/* ---- online matches ---- */

function cancelSearch() {
  search?.cancel();
  search = null;
  searchStatus = null;
}

function describeSettings(settings) {
  const parts = [];
  if (settings?.difficulty) parts.push(String(settings.difficulty));
  if (settings?.questions) parts.push(`${settings.questions} questions`);
  return parts.join(", ");
}

// The panel's title and the line marking the session as an online match.
function renderOnline() {
  const line = $("netMatch");
  if (!online?.detail) {
    line.textContent = resumeNote;
    line.classList.toggle("hidden", !resumeNote);
    return;
  }
  $("netTitle").textContent = "Online match";
  $("hostView").classList.add("hidden");
  $("newCodeBtn").classList.add("hidden");
  const options = describeSettings(online.detail.settings);
  line.textContent = `Match found.${options ? ` The host plays ${options}.` : ""}`;
  line.classList.remove("hidden");
}

function showRetry() {
  const searchAgain = Boolean(online && !online.connected && !online.started && !online.resumed);
  $("netRetryLabel").textContent = searchAgain ? "Search again" : "Try again";
  $("netRetryBtn").classList.remove("hidden");
}

// Kept for this tab, so a reload can reopen the match as a party.
function rememberMatch(detail, plan) {
  session.set(ONLINE_KEY, packResume({ role: detail.role, code: detail.code, size: detail.size, players: detail.players, settings: detail.settings, plan }));
}

function readBannedPids() {
  try {
    const list = JSON.parse(session.get(BANNED_PIDS_KEY) ?? "[]");
    return Array.isArray(list) ? list.slice(0, 50) : [];
  } catch {
    return [];
  }
}

// So a reload hosts this code again, like a reopened online match.
function keepPartyForReload() {
  const base = parseResume(session.get(ONLINE_KEY));
  if (base?.role === "host" && base.code === code) return;
  session.set(ONLINE_KEY, packResume({ role: "host", code, size: MAX_GUESTS + 1, players: [], settings: {}, plan }));
}

function forgetMatch() {
  session.remove(ONLINE_KEY);
}

// After a reload: host again under the same code, or rejoin it. Never a new
// search. Nothing here when the player came through a join link.
function resumeMatch(joinCode) {
  const r = parseResume(session.get(ONLINE_KEY));
  // A shared replay in the address never resumes a match.
  if (r && /[?&](watch|r)=/.test(location.search)) return false;
  if (!r || joinCode || (r.role === "host" && !LEVELS[r.plan.difficulty])) {
    forgetMatch();
    return false;
  }
  if (r.role === "host") {
    startHosting({ seed: null, difficulty: r.plan.difficulty, count: r.plan.count }, { fixedCode: r.code, resume: true });
    return true;
  }
  online = { plan: null, size: r.size, detail: null, started: false, connected: false, joinStart: Date.now(), resumed: true };
  join(r.code, { fromSearch: true });
  return true;
}

function onlineFailed(message) {
  clearTimeout(joinRetryTimer);
  clearTimeout(autoTimer);
  // A reopened match has no search to go back to: an ordinary retry.
  if (online?.resumed) online = null;
  if (role === "host") stopHosting();
  else if (role === "guest") leaveGuest();
  setNetStatus(message, true);
  showRetry();
}

function findMatch(plan, size) {
  closeAll();
  role = null;
  const wanted = Math.max(2, Math.min(MAX_GUESTS + 1, Math.floor(size) || 2));
  const settings = { difficulty: LEVELS[plan.difficulty]?.name ?? plan.difficulty, questions: plan.count };
  online = { plan, size: wanted, detail: null, started: false, connected: false, joinStart: 0 };

  game.showPanel("net");
  $("netTitle").textContent = "Find a match";
  $("hostView").classList.add("hidden");
  $("newCodeBtn").classList.add("hidden");
  $("netStartBtn").classList.add("hidden");
  $("netRetryBtn").classList.add("hidden");
  $("netMatch").classList.add("hidden");
  lobbyFromHost = null;
  renderLobby();

  const mine = new MatchSearch({
    clientKey: clientKey(),
    size: wanted,
    code: generateCode(),
    name: getSettings().name ?? "",
    settings,
  });
  search = mine;
  searchStatus = { at: Date.now(), waitedMs: 0, searching: 0 };
  renderSearch();
  mine.addEventListener("status", ({ detail }) => {
    if (search !== mine) return;
    searchStatus = { at: Date.now(), waitedMs: detail.waitedMs, searching: detail.searching };
    renderSearch();
  });
  mine.addEventListener("error", ({ detail }) => {
    if (search !== mine) return;
    search = null;
    searchStatus = null;
    setNetStatus(detail.message, true);
    showRetry();
  });
  mine.addEventListener("matched", ({ detail }) => {
    if (search !== mine) return;
    search = null;
    searchStatus = null;
    onMatched(detail);
  });
  mine.start();
}

function renderSearch() {
  if (!search || !searchStatus) return;
  const waited = searchStatus.waitedMs + (Date.now() - searchStatus.at);
  const others = searchStatus.searching;
  const text = `Searching for players… ${formatWait(waited)}`;
  setNetStatus(others > 0 ? `${text} ${others} other${others === 1 ? " is" : "s are"} searching.` : text);
}

// Once a second, and if the panel was closed some other way, the search ends.
function tickSearch() {
  if (!search) return;
  if ($("net").classList.contains("hidden")) {
    cancelSearch();
    online = null;
    return;
  }
  renderSearch();
}

function onMatched(detail) {
  if (!online) return;
  online.detail = detail;
  online.size = detail.size;
  online.joinStart = Date.now();
  rememberMatch(detail, online.plan);
  if (detail.role === "host") startHosting(online.plan, { fixedCode: detail.code });
  else join(detail.code, { fromSearch: true });
}

// Everyone is in, or the wait is over: start with whoever is there, or give
// up if nobody came.
function autoStartOnline() {
  if (!online || online.started || role !== "host") return;
  if (players.size >= 1) startGame();
  else onlineFailed("Nobody joined the match.");
}

/* ---- chat and removing players ---- */

function resetChatState() {
  relay = makeChatRelay();
  banned = makeBanList();
  nums = new Map();
  nextNum = 1;
  chat.reset();
}

// The host's own lines and every guest's go through the same path.
function hostChat(num, name, raw, from = null) {
  const result = relay.handle(num, name, raw);
  if (result.kind === "slow") {
    if (from) host?.send({ type: "chatSlow" }, from);
    else chat.slowDown();
    return;
  }
  if (result.kind !== "send") return;
  // Relayed for everyone, even when this screen has chat off.
  host?.send(result.message);
  if (chatEnabled()) chat.receive({ n: num, name, text: result.message.text, me: num === 0 });
}

function sendChat(text) {
  if (!chatEnabled()) return;
  if (role === "host") hostChat(0, myName(), text);
  else if (role === "guest") {
    const clean = cleanChat(text);
    if (clean !== null) guest?.send({ type: "chat", text: clean });
  }
}

function chatRoster() {
  if (role === "host") return [{ n: 0, name: myName(), me: true }, ...[...players.values()].map((p) => ({ n: p.num, name: p.name, me: false }))];
  return roster;
}

// The guest is told once, and its link closed a moment later so that the
// message gets there first.
function refuse(id) {
  host?.send({ type: "kicked" }, id);
  setTimeout(() => host?.dropPeer(id), 300);
}

function kickPlayer(n) {
  if (role !== "host") return;
  const p = [...players.values()].find((x) => x.num === n);
  if (!p) return;
  banned.ban(p.id, p.key, p.pid);
  session.set(BANNED_PIDS_KEY, JSON.stringify(banned.pids()));
  chat.system(`${p.name} was removed`);
  host.send({ type: "kicked" }, p.id);
  // As when a guest leaves: seat freed, link closed, the code stays live.
  const link = host.links.get(p.id);
  setTimeout(() => {
    if (host && link && host.links.get(p.id) === link) host.drop(link);
  }, 300);
  onLeave(p.id);
}

function onKicked() {
  if (role !== "guest") return;
  rejoinBlocked = true;
  clearTimeout(rejoinTimer);
  clearTimeout(joinRetryTimer);
  online = null;
  leaveGuest();
  game.endGame();
  game.showPanel("net");
  $("netTitle").textContent = "Removed";
  $("hostView").classList.add("hidden");
  $("newCodeBtn").classList.add("hidden");
  $("netStartBtn").classList.add("hidden");
  $("netRetryBtn").classList.add("hidden");
  $("netMatch").classList.add("hidden");
  lobbyFromHost = null;
  renderLobby();
  setNetStatus("The host removed you from the game.", true);
}

// The chat button shows while there is somebody to talk to.
function syncChat() {
  chat.setActive((role === "host" && Boolean(host?.links.size)) || (role === "guest" && guest?.status === "connected"));
}

function confirmKick(n, name) {
  const p = [...players.values()].find((x) => x.num === n);
  if (!p) return;
  if (confirm(`Remove ${name ?? p.name}?`)) kickPlayer(n);
}

/* ---- both ---- */

function closeAll() {
  search?.cancel();
  search = null;
  clearTimeout(joinRetryTimer);
  clearTimeout(autoTimer);
  clearTimeout(rejoinTimer);
  // A relay fetch still in flight belongs to the attempt being closed.
  attemptId++;
  clearTimeout(prefetchTimer);
  fetchingRelay = false;
  host?.close();
  host = null;
  guest?.close();
  guest = null;
  sess = null;
}

function setNetStatus(text, error = false) {
  const el = $("netStatus");
  el.textContent = text;
  el.classList.toggle("error", error);
}

// The line under the question in a network game.
function renderBar(problem) {
  const bar = $("netBar");
  const g = game.current();
  if (!g || g.mode !== "multi") {
    bar.classList.add("hidden");
    return;
  }
  let tone = "busy";
  let text;
  if (role === "host") {
    const n = host?.links.size ?? 0;
    tone = n ? "ok" : "warn";
    text = n ? `Hosting, ${n} connected` : `Nobody connected. They can rejoin with ${code}.`;
  } else if (role === "guest") {
    const fresh = Date.now() - lastState < GUEST_STALE_MS;
    if (guest?.status === "connected" && fresh) {
      tone = "ok";
      text = viaRelay ? "Connected to the host via relay" : "Connected to the host";
    } else if (guest?.status === "connected") {
      tone = "warn";
      text = "The connection looks stale.";
    } else if (fetchingRelay || (guest?.status === "connecting" && mode === "relay")) {
      text = "Reconnecting. Trying another route.";
    } else if (hostGoneAt) {
      text = "Host disconnected. Reconnecting.";
    } else if (guest?.status === "connecting" || guest?.status === "dropped") {
      text = "Reconnecting.";
    } else {
      tone = "error";
      text = "Disconnected.";
    }
  } else {
    tone = "error";
    text = "Not connected.";
  }
  if (problem) {
    tone = "error";
    text = problem;
  }
  bar.dataset.tone = tone;
  $("netBarText").textContent = text;
  bar.classList.remove("hidden");
}

async function acquireWakeLock() {
  try {
    if (!wakeLock && "wakeLock" in navigator && document.visibilityState === "visible") {
      wakeLock = await navigator.wakeLock.request("screen");
      wakeLock.addEventListener("release", () => {
        wakeLock = null;
      });
    }
  } catch {
    // Refused or unsupported: the screen may sleep, nothing else changes.
  }
}

function releaseWakeLock() {
  wakeLock?.release().catch(() => {});
  wakeLock = null;
}

export function initMultiplayer({ joinCode } = {}) {
  game.setNet(adapter);
  chat.initChat({ send: sendChat, roster: chatRoster, canKick: () => role === "host", kick: confirmKick });
  $("players").addEventListener("click", (e) => {
    const b = e.target.closest("[data-kick]");
    if (b) confirmKick(Number(b.dataset.kick));
  });

  $("joinForm").addEventListener("submit", (e) => {
    e.preventDefault();
    cancelSearch();
    online = null;
    join($("joinInput").value);
  });
  $("joinInput").addEventListener("input", (e) => {
    const c = normaliseCode(e.target.value);
    if (c !== e.target.value) e.target.value = c;
  });
  $("copyLinkBtn").addEventListener("click", async () => {
    $("copyLinkLabel").textContent = (await copyText(joinLink(code))) ? "Copied" : "Copy failed";
  });
  $("newCodeBtn").addEventListener("click", () => {
    if (role === "host" && !sess) restartWithFreshCode();
  });
  $("netStartBtn").addEventListener("click", startGame);
  $("netRetryBtn").addEventListener("click", () => {
    if (online && !online.connected && !online.started && !online.resumed) findMatch(online.plan, online.size);
    else if (code) join(code);
  });
  $("netCancelBtn").addEventListener("click", () => {
    adapter.leave();
    game.endGame();
  });

  // The steady beat, which doubles as the host's heartbeat.
  setInterval(() => role === "host" && sess && broadcast(), SNAPSHOT_MS);
  setInterval(() => {
    tickSearch();
    hostTick();
    syncChat();
    if (role === "guest") {
      // A host that stopped sending snapshots mid-game is gone.
      if (guest?.status === "connected" && game.multi.isPlaying() && lastState && Date.now() - lastState > HOST_DEAD_MS) hostGone();
      renderBar();
    }
  }, TICK_MS);
  setInterval(() => role === "guest" && guest?.send({ type: "ping" }), PING_MS);

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible") return;
    if (role && (host?.links.size || guest?.status === "connected")) acquireWakeLock();
    // Back from the background with a channel that died meanwhile.
    if (role === "guest" && guest?.status === "dropped") join(code, { rejoin: true });
  });

  // Leaving or reloading: tell the guests, so they rejoin instead of freezing.
  window.addEventListener("pagehide", () => {
    if (role !== "host" || !host) return;
    if (host.links.size || sess) keepPartyForReload();
    else if (!online) forgetMatch();
    host.send({ type: "host-reload" });
  });

  // From a join link, or from last time.
  const initial = normaliseCode(joinCode) || readStored(LAST_CODE_KEY) || "";
  if (initial) {
    $("joinInput").value = initial;
    if (joinCode) game.setMode("multi");
  }
  hydrateIcons($("net"));
  resumeMatch(joinCode);
}
