-- Online matches: a browser's skill in Color Guess Game, for matchmaking.
-- Run after 002_uwugames_matchmaking.sql. Safe to run again.
--
-- A leaderboard row is tied to a browser through its ticket (same game_id and
-- seat), so skill comes only from games this client_key played and submitted.
-- A browser's measure is the mean of its best three leaderboard scores (fewer
-- if it has fewer), the same scale the best board ranks on. Its skill is the
-- share of browsers with a lower measure, ties counting half, from 0 to 1
-- (1 is best). A browser with nothing on the board is null (unrated); the
-- only rated browser is 0.5.

create or replace function colorguessr_match_skill(p_client_key text)
returns real
language sql
stable
as $$
  with ranked as (
    select t.client_key, l.score,
           row_number() over (partition by t.client_key order by l.score desc) as rn
    from colorguessr_leaderboard l
    join colorguessr_tickets t on t.game_id = l.game_id and t.seat = l.seat
  ),
  measure as (
    select client_key, avg(score)::numeric as m
    from ranked
    where rn <= 3
    group by client_key
  ),
  me as (select m from measure where client_key = p_client_key)
  select (
    case
      when not exists (select 1 from me) then null
      when (select count(*) from measure) < 2 then 0.5
      else (
        (select count(*) from measure where m < (select m from me))
        + 0.5 * ((select count(*) from measure where m = (select m from me)) - 1)
      ) / ((select count(*) from measure) - 1)
    end
  )::real;
$$;

revoke all on function colorguessr_match_skill(text) from public, anon, authenticated;
grant execute on function colorguessr_match_skill(text) to service_role;
