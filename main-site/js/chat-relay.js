// The host's side of live chat, without the DOM or the network, so it can be
// tested in node. multiplayer.js feeds it what arrives and sends what it
// returns. Chat is never stored anywhere: it lives in memory until the game
// ends.

import { cleanChat, makeRateLimit } from "./chat-core.js";
import { validPlayerId } from "./player-id.js";

export const MAX_BANNED_PIDS = 50;

// Decides what to do with one message from `from` (a player number), whose
// name comes from the host's own player list, never from the message.
//   { kind: "drop" }              not text, or nothing left after cleaning
//   { kind: "slow" }              over the rate limit: tell only the sender
//   { kind: "send", message }     relay to everyone, sender included
export function makeChatRelay(limiter = makeRateLimit()) {
  return {
    handle(from, name, raw, now = Date.now()) {
      const text = cleanChat(raw);
      if (text === null) return { kind: "drop" };
      if (!limiter.allow(from, now)) return { kind: "slow" };
      return { kind: "send", message: { type: "chat", from, name, text } };
    },
    forget(from) {
      limiter.forget(from);
    },
  };
}

// Players the host removed: refused for the rest of the session, by peer id
// by the key the browser sends in its hello, and by its hidden player id
// (js/player-id.js) when it sent a valid one.
export function makeBanList() {
  const ids = new Set();
  const keys = new Set();
  const pids = new Set();
  return {
    ban(id, key, pid) {
      if (id) ids.add(id);
      if (key) keys.add(key);
      if (validPlayerId(pid) && pids.size < MAX_BANNED_PIDS) pids.add(pid);
    },
    has(id, key, pid) {
      const p = validPlayerId(pid);
      return ids.has(id) || (typeof key === "string" && keys.has(key)) || (p !== null && pids.has(p));
    },
    // The banned player ids, kept across a host reload on the same code.
    pids() {
      return [...pids];
    },
    restorePids(list) {
      if (!Array.isArray(list)) return;
      for (const pid of list) if (validPlayerId(pid) && pids.size < MAX_BANNED_PIDS) pids.add(pid);
    },
    clear() {
      ids.clear();
      keys.clear();
      pids.clear();
    },
  };
}
