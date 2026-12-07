-- 034: the check-in asks how much alcohol in ml (100 / 200 / 500 ml or their own amount) and what kind, as
-- members think in bottles and glasses rather than "drinks". alcohol_drinks stays, worked out by the server
-- from these (beer 330 ml, wine 150 ml, spirits 30 ml = 1 drink), so the rules and summaries keep working.
alter table daily_checkins add column alcohol_ml smallint check (alcohol_ml between 0 and 5000);
alter table daily_checkins add column alcohol_type text check (alcohol_type in ('beer', 'wine', 'spirits'));
