#!/usr/bin/env node
// Tests what is remembered about an online match so a reload can reopen it:
// what is kept, when it is too old, and what is refused.
//
// Run: node scripts/test-resume.mjs

import { packResume, parseResume, RESUME_MAX_MS, ONLINE_KEY } from "../main-site/js/matchmaking.js";

let failures = 0;
function check(label, ok) {
  if (!ok) {
    failures++;
    console.error(`  FAIL ${label}`);
  }
}

const now = 1_700_000_000_000;
const match = {
  role: "host",
  code: "BXK4M9",
  size: 4,
  players: [{ name: "Ann", host: true }],
  settings: { difficulty: "Normal", questions: 10 },
  plan: { seed: null, difficulty: "normal", count: 10 },
};

const host = parseResume(packResume(match, now), now + 1000);
check("host match comes back", host?.role === "host" && host.code === "BXK4M9" && host.size === 4);
check("host settings come back", host?.plan?.difficulty === "normal" && host.plan.count === 10);
check("the plan keeps no seed", host?.plan && !("seed" in host.plan));

const guest = parseResume(packResume({ ...match, role: "guest", plan: null }, now), now + 1000);
check("guest match comes back without a plan", guest?.role === "guest" && guest.plan === null);

const party = parseResume(packResume({ role: "host", code: "ABCDEF", size: 8, players: [], settings: {}, plan: { seed: "x", difficulty: "normal", count: 10 } }, now), now + 1000);
check("party host record comes back without a seed", party?.role === "host" && party.code === "ABCDEF" && party.size === 8 && !("seed" in party.plan));

check("fresh at 14 minutes", parseResume(packResume(match, now), now + RESUME_MAX_MS - 1000) !== null);
check("too old after 15 minutes", parseResume(packResume(match, now), now + RESUME_MAX_MS + 1) === null);
check("a host with no settings is refused", parseResume(packResume({ ...match, plan: null }, now), now) === null);
check("bad code refused", parseResume(JSON.stringify({ role: "host", code: "<b>", at: now, plan: match.plan }), now) === null);
check("bad role refused", parseResume(JSON.stringify({ role: "x", code: "BXK4M9", at: now }), now) === null);
check("junk refused", parseResume("not json", now) === null && parseResume(null, now) === null && parseResume("7", now) === null);
check("size is kept in range", parseResume(packResume({ ...match, size: 99 }, now), now).size === 8);
check("the key is per tab and namespaced", ONLINE_KEY === "colorguessr.onlineMatch");

if (failures) {
  console.error(`${failures} resume check(s) failed`);
  process.exit(1);
}
console.log("resume ok");
