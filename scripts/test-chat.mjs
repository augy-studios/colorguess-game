#!/usr/bin/env node
// Tests the chat helpers that need no browser: the cleaning filter and rate
// limit in js/chat-core.js, and the host's relay and removal list in
// js/chat-relay.js.
//
// Run: node scripts/test-chat.mjs

import { cleanChat, makeRateLimit, CHAT_MAX, QUICK_CHAT } from "../main-site/js/chat-core.js";
import { makeChatRelay, makeBanList } from "../main-site/js/chat-relay.js";

let failures = 0;
function check(label, ok) {
  if (!ok) {
    failures++;
    console.error(`  FAIL ${label}`);
  }
}

// cleanChat
check("plain text passes", cleanChat("hello there") === "hello there");
check("whitespace is collapsed", cleanChat("  lots   of\nspace  ") === "lots of space");
check("non strings are dropped", cleanChat(42) === null && cleanChat(null) === null && cleanChat({}) === null);
check("empty is dropped", cleanChat("   ") === null);
check("capped at the limit", [...cleanChat("x".repeat(500))].length === CHAT_MAX);
check("links are replaced", !/evil/.test(cleanChat("go to https://evil.com/x now")));
check("bad words are masked", cleanChat("what the fuck") !== "what the fuck");
check("quick chats are all clean", QUICK_CHAT.every((q) => cleanChat(q) === q));

// rate limit: 3 in 5 seconds
const limit = makeRateLimit();
check("three allowed", [0, 1, 2].every((i) => limit.allow("a", 1000 + i)));
check("fourth refused", limit.allow("a", 1003) === false);
check("another sender unaffected", limit.allow("b", 1003) === true);
check("allowed again later", limit.allow("a", 7000) === true);

// the host relay
const relay = makeChatRelay();
const first = relay.handle(1, "Bob", "hi <b>all</b>", 0);
check("relay sends", first.kind === "send" && first.message.type === "chat" && first.message.from === 1);
check("name comes from the host's list", first.message.name === "Bob");
check("text stays plain", first.message.text === "hi <b>all</b>");
check("non text dropped", relay.handle(1, "Bob", { evil: true }, 1).kind === "drop");
relay.handle(1, "Bob", "two", 2);
relay.handle(1, "Bob", "three", 3);
check("slow when over the limit", relay.handle(1, "Bob", "four", 4).kind === "slow");
check("host id 0 is limited separately", relay.handle(0, "Host", "hello", 3).kind === "send");
relay.forget(1);
check("forgetting resets the sender", relay.handle(1, "Bob", "again", 5).kind === "send");

// removal

// hidden player id
const pidMod = await import("../main-site/js/player-id.js");
const fakeStorage = (initial) => {
  const m = new Map(initial ? [["uwugames.playerId", initial]] : []);
  return { m, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)) };
};
globalThis.localStorage = fakeStorage();
const pm1 = await import("../main-site/js/player-id.js?a");
const pidFirst = pm1.getPlayerId();
check("pid: stable across calls", pm1.getPlayerId() === pidFirst && localStorage.m.get("uwugames.playerId") === pidFirst);
check("pid: read back by a fresh load", (await import("../main-site/js/player-id.js?b")).getPlayerId() === pidFirst);
globalThis.localStorage = fakeStorage("junk!!");
const pm2 = await import("../main-site/js/player-id.js?c");
const pidSecond = pm2.getPlayerId();
check("pid: junk replaced", pidSecond !== "junk!!" && pm2.validPlayerId(pidSecond) && localStorage.m.get("uwugames.playerId") === pidSecond);
delete globalThis.localStorage;
check("validPlayerId: good", pidMod.validPlayerId("abcd1234-efgh") === "abcd1234-efgh");
check(
  "validPlayerId: rejects bad",
  [null, undefined, 5, {}, [], "short", "x".repeat(65), "has space 1234", "semi;colon-1234", "emoji-1234567-\u{1F600}"].every((b) => pidMod.validPlayerId(b) === null)
);
const hpid = "11111111-2222-3333-4444-555555555555";
const pb = makeBanList();
pb.ban("peerA", "KEYKEYKEYKEY", hpid);
check("pid ban: refused under a new peer id and key", pb.has("peerZ", "OTHEROTHER12", hpid));
check("pid ban: other and junk pids fine", !pb.has("peerZ", "OTHEROTHER12", "99999999-2222-3333-4444-555555555555") && !pb.has("peerZ", "OTHEROTHER12", "bad hpid") && !pb.has("peerZ", "OTHEROTHER12"));
pb.ban("p", "k", "junk");
check("pid ban: junk hpid not stored", pb.pids().length === 1);
const pb2 = makeBanList();
pb2.restorePids(JSON.parse(JSON.stringify(pb.pids())));
check("pid ban: survives a host reload on the same code", pb2.has("new", "new", hpid));
pb2.restorePids("nope");
pb2.restorePids(Array.from({ length: 80 }, (_, i) => `abcdefgh-${i}`));
check("pid ban: capped at 50", pb2.pids().length === 50);
pb2.clear();
check("pid ban: cleared with the session", !pb2.has("new", "new", hpid) && pb2.pids().length === 0);
const bans = makeBanList();
bans.ban("peer1", "KEYKEYKEYKEY");
check("banned by peer id", bans.has("peer1"));
check("banned by key under a new peer id", bans.has("peer2", "KEYKEYKEYKEY"));
check("others are not banned", !bans.has("peer3", "OTHEROTHER12"));
bans.clear();
check("cleared with the session", !bans.has("peer1", "KEYKEYKEYKEY"));

// The hidden id rides the hello, not the connect metadata; the Host seats
// nobody before the hello passes the ban check. Fake PeerJS, fake clock.
{
  const { readFileSync } = await import("node:fs");
  const mp = readFileSync(new URL("../main-site/js/multiplayer.js", import.meta.url), "utf8");
  const netSrc = readFileSync(new URL("../main-site/js/net.js", import.meta.url), "utf8");
  check("meta: no pid in connect metadata", !/metadata\??\.pid/.test(mp + netSrc) && !/key: seatKey\(\), pid/.test(mp));
  check("meta: guest sends pid in its hello", /hello: \{ pid: getPlayerId\(\) \}/.test(mp) && /\.\.\.this\.helloExtra, type: "hello"/.test(netSrc));

  class FakeLink {
    constructor(peer, metadata) { this.peer = peer; this.metadata = metadata; this.h = {}; this.sent = []; this.closed = false; }
    on(e, f) { this.h[e] = f; }
    send(m) { this.sent.push(m); }
    close() { if (!this.closed) { this.closed = true; this.h.close?.(); } }
  }
  class FakePeer {
    constructor() { FakePeer.last = this; this.h = {}; }
    on(e, f) { this.h[e] = f; }
    once(e, f) { this.h[e] = f; }
    destroy() {}
  }
  globalThis.window = { Peer: FakePeer };
  const clock = { t: 0, q: [] };
  const realSet = globalThis.setTimeout, realClear = globalThis.clearTimeout;
  globalThis.setTimeout = (f, ms) => { const e = { f, at: clock.t + ms }; clock.q.push(e); return e; };
  globalThis.clearTimeout = (e) => { clock.q = clock.q.filter((x) => x !== e); };
  const advance = (ms) => {
    clock.t += ms;
    for (const e of clock.q.filter((x) => x.at <= clock.t)) { clock.q = clock.q.filter((x) => x !== e); e.f(); }
  };
  const net = await import("../main-site/js/net.js");
  const pidB = "11111111-2222-3333-4444-555555555555";
  const hello = (extra) => ({ type: "hello", v: net.PROTOCOL_VERSION, ...extra });
  const dial = (h, peer, key) => {
    const l = new FakeLink(peer, { key, name: "x" });
    FakePeer.last.h.connection(l);
    l.h.open();
    return l;
  };

  const h = new net.Host({ maxGuests: 3 });
  await h.start("ABCDEF");
  const list = makeBanList();
  list.ban("old-peer", "OLDKEYOLDKEY", pidB);
  h.refuse = (id, md, pid) => list.has(id, md?.key, pid);
  const joins = [], msgs = [];
  h.addEventListener("join", (e) => joins.push(e.detail));
  h.addEventListener("message", (e) => msgs.push(e.detail));

  const good = dial(h, "good", "GOODKEYGOOD1");
  check("open link alone is not seated", h.links.size === 0 && joins.length === 0);
  good.h.data({ type: "answer", q: 0, t: 1 });
  check("pre-hello traffic ignored", msgs.length === 0);
  good.h.data(hello({ pid: "99999999-2222-3333-4444-555555555555" }));
  check("good hello seats it", h.links.get("good") === good && joins.length === 1 && joins[0].pid === "99999999-2222-3333-4444-555555555555" && msgs.length === 1);
  check("pid not in metadata", !("pid" in joins[0].metadata));

  const bad = dial(h, "new-peer", "NEWKEYNEWKEY");
  bad.h.data(hello({ pid: pidB }));
  check("banned pid in hello refused with kicked", bad.sent[0]?.type === "kicked" && bad.closed && !h.links.has("new-peer") && joins.length === 1);

  const old = dial(h, "oldv", "OLDVKEYOLDV1");
  old.h.data({ type: "hello", v: 1 });
  check("old version told, not seated", old.sent[0]?.type === "old" && !h.links.has("oldv"));

  const silent = dial(h, "silent", "SILENTKEYSIL");
  advance(net.HELLO_WAIT_MS - 1);
  check("pending link survives to 10 s", !silent.closed);
  advance(1);
  check("link with no hello dropped at 10 s", silent.closed && !h.links.has("silent"));


  const stopper = dial(h, "stopper", "STOPKEYSTOP1");
  h.close();
  check("pending links cleared on close", stopper.closed && h.pending.size === 0 && clock.q.length === 0);

  // A full house: its own guest coming back replaces its link, a stranger gets full.
  const fh = new net.Host({ maxGuests: 2 });
  await fh.start("FULLHS");
  const fjoins = [];
  fh.addEventListener("join", (e) => fjoins.push(e.detail));
  const pidA = "aaaaaaaa-2222-3333-4444-555555555555", pidC = "cccccccc-2222-3333-4444-555555555555";
  const a1 = dial(fh, "a1", "AKEYAKEYAKEY"); a1.h.data(hello({ pid: pidA }));
  const b1 = dial(fh, "b1", "BKEYBKEYBKEY"); b1.h.data(hello({ pid: "bbbbbbbb-2222-3333-4444-555555555555" }));
  const c1 = dial(fh, "c1", "CKEYCKEYCKEY"); c1.h.data(hello({ pid: pidC }));
  check("third device told full, seated guests untouched", c1.sent[0]?.type === "full" && c1.closed && fh.links.has("a1") && fh.links.has("b1") && !a1.closed && !b1.closed);
  const a2 = dial(fh, "a2", "AKEYAKEYAKEY"); a2.h.data(hello({ pid: pidA }));
  check("same guest at the cap replaces its own link", fh.links.get("a2") === a2 && !fh.links.has("a1") && fh.links.has("b1") && !b1.closed && fh.links.size === 2);
  const c2 = dial(fh, "c2", "CKEYCKEYCKEY"); c2.h.data(hello());
  check("no pid, new key: a different player", c2.sent[0]?.type === "full");
  const seatOf = (held, id) => net.seatDecision({ maxGuests: 1, held, ...id }).action;
  check("seatDecision single guest", seatOf([{ id: "x", pid: "p1" }], { pid: "p1" }) === "replace" && seatOf([{ id: "x", pid: "p1" }], { pid: "p2" }) === "full" && seatOf([], { pid: "p2" }) === "seat" && seatOf([{ id: "x", pid: "p1" }], {}) === "full");
  globalThis.setTimeout = realSet;
  globalThis.clearTimeout = realClear;
  delete globalThis.window;
}

if (failures) {
  console.error(`${failures} chat check(s) failed`);
  process.exit(1);
}
console.log("chat ok");
