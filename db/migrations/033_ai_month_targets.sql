-- 033: with each month plan, L5 Coach also sets the member's daily targets (steps, water, calories, protein,
-- workouts a week, sleep), worked out in code from their body, goal, health and recent steps, and writes a few
-- personal suggestions that explain them. A dietitian's own targets (client_targets) always win over these.
--   targets: { steps, waterMl, calories, proteinG, weeklyWorkouts, sleepHours }
--   advice:  [{ topic, text }]   in the member's language
alter table ai_plan_cycles add column targets jsonb;
alter table ai_plan_cycles add column advice jsonb;
