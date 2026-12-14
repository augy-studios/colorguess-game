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
const bans = makeBanList();
bans.ban("peer1", "KEYKEYKEYKEY");
check("banned by peer id", bans.has("peer1"));
check("banned by key under a new peer id", bans.has("peer2", "KEYKEYKEYKEY"));
check("others are not banned", !bans.has("peer3", "OTHEROTHER12"));
bans.clear();
check("cleared with the session", !bans.has("peer1", "KEYKEYKEYKEY"));

if (failures) {
  console.error(`${failures} chat check(s) failed`);
  process.exit(1);
}
console.log("chat ok");
