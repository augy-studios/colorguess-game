// A browser's skill for online matches: a percentile from 0 to 1 (1 is best)
// worked out in the database from the leaderboard games this client_key
// played, see colorguessr_match_skill in migrations/003. Null when unrated,
// or when the function is not applied yet, so matchmaking still works.

import { rpc } from "./supabase.js";

export async function skillFor(clientKey) {
  try {
    const value = await rpc("colorguessr_match_skill", { p_client_key: clientKey });
    return typeof value === "number" && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : null;
  } catch (err) {
    console.warn("skill unavailable:", err.message);
    return null;
  }
}
