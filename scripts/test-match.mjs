#!/usr/bin/env node
// Tests POST /api/match's input checks and what it sends the database, with
// fetch stubbed so no database is touched.
//
// Run: node scripts/test-match.mjs

process.env.SUPABASE_URL = "http://stub.invalid";
process.env.SUPABASE_SERVICE_KEY = "stub";

const calls = [];
globalThis.fetch = async (url, init) => {
  const name = String(url).split("/rpc/")[1];
  const args = JSON.parse(init.body);
  calls.push({ name, args });
  if (name === "colorguessr_match_skill") return new Response("0.75");
  return new Response(JSON.stringify({ status: "waiting", ticket: "t", size: args.p_size, waited_ms: 0, searching: 0 }));
};

const { default: handler } = await import("../main-site/api/match.js");

let failures = 0;
function check(label, ok) {
  if (!ok) {
    failures++;
    console.error(`  FAIL ${label}`);
  }
}

async function post(body) {
  let status = 0;
  let json = null;
  const res = {
    setHeader() {},
    status(n) {
      status = n;
      return this;
    },
    json(v) {
      json = v;
      this.headersSent = true;
    },
  };
  await handler({ method: "POST", body, headers: {} }, res);
  return { status, json };
}

const KEY = "abcdefghijklmnop1234";
const base = { action: "poll", client_key: KEY, size: 4, code: "abc234" };

console.log("match endpoint");
check("size 4 ok", (await post(base)).status === 200);
check("size 8 ok", (await post({ ...base, size: 8 })).status === 200);
check("size 9 rejected", (await post({ ...base, size: 9 })).json?.error === "bad_size");
check("size 1 rejected", (await post({ ...base, size: 1 })).json?.error === "bad_size");
check("bad code rejected", (await post({ ...base, code: "a!" })).json?.error === "bad_code");
check("bad key rejected", (await post({ ...base, client_key: "x" })).json?.error === "bad_client_key");
check("bad ticket rejected", (await post({ ...base, ticket: "nope" })).json?.error === "bad_ticket");
check("bad action rejected", (await post({ ...base, action: "x" })).json?.error === "bad_action");

calls.length = 0;
await post({ ...base, name: "  A<b>  c ", settings: { difficulty: "Hard", questions: 10, "bad key!": 1, o: {} } });
const poll = calls.find((c) => c.name === "uwugames_match_poll")?.args;
check("app and skill sent", poll?.p_app === "colorguess" && poll?.p_skill === 0.75);
check("code upper cased", poll?.p_code === "ABC234");
check("name cleaned", poll?.p_name === "Ab c");
check("settings cleaned", JSON.stringify(poll?.p_settings) === JSON.stringify({ difficulty: "Hard", questions: 10 }));

calls.length = 0;
await post({ ...base, ticket: "123e4567-e89b-12d3-a456-426614174000" });
check("no skill lookup once ticketed", !calls.some((c) => c.name === "colorguessr_match_skill"));
await post({ action: "cancel", client_key: KEY, ticket: "123e4567-e89b-12d3-a456-426614174000" });
check("cancel calls the database", calls.some((c) => c.name === "uwugames_match_cancel"));

console.log(failures ? `\n${failures} failed` : "\nall passed.");
process.exit(failures ? 1 : 0);
