# Acceptance and personal plans

Deploy the API database migration before starting the updated API, then deploy the console and app:

```sh
npm run migrate
npm run build
```

Migration `011_client_acceptance_training.sql` adds explicit acceptance. Existing assignments become pending; a dietitian must accept them in Clients before they can manage or deliver personalized plans. Existing diet items and workout logs are retained. Assigning a different dietitian resets acceptance; assigning the same one preserves it.

Members complete their fitness profile and enable sharing. Dietitians see identity-only pending requests for unassigned members and members assigned to them. Accepting a request atomically claims it, after which the member’s health profile, diet editor and daily exercise editor become available in the console and mobile staff view. Admins can assign members and manage accepted clients but cannot accept on behalf of a dietitian.

Diet is shown in the member’s Diet tab. The exercise plan for the phone’s current day, including exercises/sets/reps/rest notes, is shown on Home and stays available during a workout. Plans reload on screen focus or pull-to-refresh. Generic gym-wide weekday plans are no longer used as personal Home plans. The workout catalog remains available.

No-consent, awaiting-acceptance, accepted-with-no-plan and planned states are distinct. Revoking sharing or disabling a dietitian hides personalized plans. Previously completed workout logs stay available.

Integration tests use a disposable schema on an explicitly supplied test database; they never load `.env` or access Firebase/S3. All SQL migrations are applied to that schema, then the tests exercise the real controllers/models. The schema is removed afterward.

```sh
COACHING_TEST_DATABASE_URL='postgresql://localhost/l5_test' npm run test:coaching
```

Use a separate local/test database; do not point this command at production. Coverage: pre-acceptance guards, consent, admin role restrictions, simultaneous acceptance, ownership, diet/exercise delivery, validation, personal workout logging, reassignment, disabled dietitians and sharing withdrawal.

## Health screening and clinical pauses (migration 018)

`018_health_screening_pause.sql` adds optional screening answers to `body_profiles` (medicines, pregnancy, injury, a doctor's restriction; blank means unknown, never "no") and the `health_pauses` table. Apply it with `npm run migrate` before starting the updated API.

- A dietitian sees a "review before prescribing" flag for higher-risk answers (`reviewReasons`) and marks them reviewed; changing an answer asks for a new review. An older app that sends no screening fields keeps the saved answers.
- A member can pause their plan (illness, injury, clinician's advice) and say they feel ready; only a dietitian or the admin restarts it. While a pause is open, diet, exercise and target reminders are not sent (chat, assignments and the pause notices still are).
- The member app opens an emergency box (call 112, or the local number) when a message to the AI coach or the dietitian sounds urgent.

`tests/clinical.test.js` covers this and runs with the other tests in `npm run test:coaching`.

## Access log, consent, data export, admin two-step (migration 019)

`019_audit_consent.sql` adds `access_log` and `consents`. Apply it with `npm run migrate` before starting the updated API (the consent checks read the new table).

- **Access log:** every request to `/dietitian/clients/:id/*` and `/admin/members/:id/*`, plus bulk plans and the prize claims list, is written to `access_log` after it succeeds. Repeated reads of the same thing within five minutes count once; changes always count. The admin reads it in the console under Safety, Access log. Live chat over the socket is not logged.
- **Consent:** four purposes (`health_data`, `wearables`, `marketing`, `call_recording`), history kept. Taking back `wearables` makes `PUT /me/steps` answer 403; taking back `health_data` hides medical notes and screening answers from staff and from the AI coach. The member always gets their own data.
- **Export:** `GET /me/export` returns everything stored about the member (one request every 30 seconds).
- **Admin two-step:** run `npm run admin:totp`, scan the address in an authenticator app and set `ADMIN_TOTP_SECRET`. The console then asks for the 6-digit code after a correct password. Dietitians sign in with Google, so use Google's 2-Step Verification for them.
- **Day windows:** the "last 7 days" numbers use the gym's date (`GYM_TIME_ZONE`, default Asia/Kolkata), not the database's UTC date.
- Set `TRUST_PROXY=1` on the host so rate limits see each person's real address.

`tests/privacy.test.js` covers this.

## Rules engine, cases and the member lifecycle (migration 020)

`020_cases_lifecycle.sql` adds `cases`, `case_events` and `member_lifecycle`. Apply it with `npm run migrate` before starting the updated API (the clients list and client page read them).

- `services/rules.js` looks at every client every 30 minutes (and straight away when a pause starts or ends, a case is resolved, or health answers change) and opens a case per member and reason: no first action in 24h, no plan progress for 2 days, no activity for 3 days, under half the 7-day plan done, no weight progress for 2 to 3 weeks, plus the clinical ones (plan paused, health answers to review). A member never has two open cases for one reason. When the reason goes away the case closes itself. A paused member is never chased for inactivity. It never changes a plan, target or calorie number.
- Members quiet for 30 days or more are "churned", not cases. "Membership ends in 14 days" is not built: there is no membership yet (Phase 3).
- Each case is given to the member's dietitian with one business day (Monday to Friday) for first contact; one not touched a day after that becomes "escalated" for the admin. Staff record every action (contacted with channel and what was said, waiting with a date, note, escalate, resolve with an outcome); the admin can hand a case to another dietitian. Clinical cases close by themselves (restart the plan, mark the health check reviewed).
- The "contacted in time" figure on the Cases page is the pilot's intervention SLA (goal 90%).
- Lifecycle stages: new, activated, active, at_risk, paused, reactivated, maintenance, churned. A coach can override the stage with a reason for 7, 14 or 30 days.
- Environment: `RULES_ENGINE=off` switches the engine off. `CASES_NOTIFY_MEMBERS=1` also sends members a gentle push when a "no first action" or "plan not started" case opens (off by default). Dietitians get one message when new cases open for them.

`tests/cases.test.js` covers this.

## Tracking and results (migration 021)

`021_tracking_results.sql` adds `measurements`, `daily_checkins`, `weekly_actions`, `weekly_action_ticks`, `weekly_reviews` and quiet-hour columns on `members`. Apply it with `npm run migrate` before starting the updated API. The API also needs `npm install` (new package: `pdfkit`).

- **Readings:** waist, blood pressure, blood sugar, HbA1c and cholesterol, each with unit, date, who entered it, and whether someone checked it against a report (`origin`: self, device, verified). A member can correct or delete their own unchecked readings; a checked one is locked. Nothing is labelled good or bad. When a member withdraws health-data consent, staff no longer see clinical readings (waist stays).
- **Daily check-in:** sleep hours and 1 to 5 for sleep, energy, hunger, stress; every answer optional, a missing day is unknown.
- **Week (Monday to Sunday):** a dietitian agrees up to 10 actions for this or a coming week (water, steps, meal plan, workout, meal log, weigh-in, check-in, or a custom one the member ticks). They are counted from what the member logged. The result card shows weight by weekly average against the starting weight, waist, plan adherence, wellbeing, the coach's barriers and feedback, and next week's actions. Strength is not tracked yet, so workout days stand in for effort.
- **30/60/90-day summary:** `POST /me/summaries/:days/link` (ready on day N of the programme) or the dietitian's `.../summaries/:days/link` (any time, "so far") returns a five-minute link to `GET /files/summary?t=...`, a PDF that groups numbers as self-reported, phone-counted and checked against a report. The link is its own proof, so anyone who holds it can open it for five minutes.
- **Quiet hours and snooze:** `PUT /me/reminders`. During quiet hours or a snooze, pushes are held back and the message waits in the inbox (the member's phone offset is sent by the app; India time until then).

`tests/progress.test.js` covers this.

## Plans, memberships, renewals and metrics (migration 022)

`022_plans_memberships.sql` adds `plans` and `memberships` and lets a case be opened for `renewal_due`. Apply it with `npm run migrate` before starting the updated API.

**There are no payments yet** (the payment provider was left out on purpose). The admin records a membership by hand; a price on a plan is for showing only.

- **Plans** are written by the admin (name, length, optional price, what it includes, refund terms, pause terms). Nothing is built in. A retired plan stays on the memberships already using it.
- **Memberships:** the admin records a plan on a member (starts today, or the day after the current one ends for a renewal; overlaps are refused) and can cancel. The member sees their plan, end date, inclusions, pause and refund terms, and can ask to cancel at any time; the dietitian is told, and the admin confirms. Members with no membership recorded are unaffected: **nothing in the app is locked by a membership**, so safety guidance, the emergency card and data export are always available.
- **Health pauses add days:** resuming a pause for illness, injury or a doctor's advice adds the pause's days to the end of the membership (and moves a queued renewal back). A pause for "something else" does not.
- **Renewal case:** the rules engine opens a low-priority `renewal_due` case for the dietitian 14 days before the end (a progress review first, a renewal chat only if wanted). It is never opened while the member is unwell or has health answers waiting, or after they asked to cancel, and it does not make the member "at risk".
- **Renewals list (admin):** members whose plan ends soon, with contact, plan, dates, stage, plan completion and marketing consent, and no health data. An offer shows as "Fine to make" only for someone who agreed to offers, is following the plan (70% of meals over four weeks) and is not unwell; otherwise "Not now" with a reason that never says why a person is unwell. A separate sales login is not built: the list is admin-only, and its API already keeps to what a sales role may see.
- **Metrics (admin):** activation, weekly adherence, day-30 retention, contacted-in-time, outcome coverage and renewal, each with the blueprint's target and the number of people behind it (empty when nobody can be measured yet), plus stage counts and cancellations. Revenue, paid conversion and unit economics need payments.

`tests/membership.test.js` covers this.

## Community, milestones, calls, live sessions and families (migration 023)

`023_community_sessions_family.sql` adds `cohorts`, `cohort_members`, `missions`, `mission_joins`, `badges`, `appointment_slots`, `live_sessions`, `live_rsvps`, `families`, `family_members`, `family_invites`, and a fifth consent purpose, `community`. Apply it with `npm run migrate` before starting the updated API.

- **Everything is opt-in, and no health or weight data is ever shown to other people.** A member joins one regional group (made by the admin) by agreeing to be shown under a name they choose (unique inside the group, 2 to 24 letters or numbers). Others see that name and a count of actions, never an id, email, weight, health detail or photo. Taking back the `community` consent (Settings) or leaving removes them from the group and every leaderboard; the admin can remove a name that is not fit to show.
- **Fitathon missions** count steps, days trained, days with 1.5 L of water, days with a meal logged, or check-in days between two dates, with a goal per person. They show a leaderboard (top 10 and your own place) and how many reached the goal together. A member whose plan is paused for health is not ranked and cannot join a mission until they are back.
- **Milestones** (badges): first step, 7- and 30-day streaks, perfect week, 10 check-ins, 10 training days, 30 meal-log days, 100,000 steps, day 30/60/90, a finished mission. They reward doing things, never weight loss. A badge is earned once.
- **Calls:** a dietitian offers times; their own accepted clients can book one at least two hours ahead (two at a time) and give it back with the same notice. The "how to join" note is shown only to the person who booked. A reminder goes out about an hour before (quiet hours and snooze apply). The dietitian sees whether the client allows call recording.
- **Live sessions:** a title, time, optional place limit and group, and an https join link that only people with a place see. Everyone with a place is reminded and told if it is cancelled.
- **Family:** up to 6 people, each with their own account, profile and consents. Invitations go to a verified email and are accepted by the invited person. By default nothing is shown; each person may turn on one summary (agreed actions done this week and their streak). Weight, health and meal photos are never in it. Anyone can leave; if the owner leaves the next person takes over.
- The reminders for calls and sessions run from `services/reminders.js` every 10 minutes.

`tests/community.test.js` covers this.

## Languages, the South Indian food library and meal estimates (migration 024)

`024_food_language.sql` adds `foods`, structured items and ranges on `meals`, `members.language` and `time_zone`, and `body_profiles.fasting` and `shift_work`. After `npm run migrate`, load the starter library with `npm run seed:foods` (foods already there are left alone, so console edits are safe; `-- --update` replaces them with the file).

- **Library:** 49 dishes (matta rice, idli, dosa, puttu, appam, sambar, rasam, fish curry, curd rice and more), each named in English, Malayalam, Tamil, Kannada and Telugu, with calories and protein as a **range** for one household portion (katori, piece, glass...). The numbers are estimates from common Indian food tables and typical home recipes: **a dietitian should review them before launch**, and the admin edits them under Food library in the console.
- **Meals from foods:** the member picks foods, a portion, a count in halves, and how much oil and coconut. The server works out the range (the phone cannot send its own numbers) and keeps a copy of what was eaten, so history survives later library edits. The dietitian sees the items and range. Calories are always shown as "about X to Y".
- **Photo suggestions:** `POST /meals/suggest` asks the OpenAI model to propose library foods from a meal photo. It only suggests (the member checks and changes each one), never returns numbers of its own, and drops anything not in the library. It needs `OPENAI_API_KEY` like the AI coach; it was run against the real API on 2026-12-04 (strict JSON schema output). The tests use a stand-in.
- **Languages:** English, Malayalam, Tamil, Kannada, Telugu. The app follows the phone's language until the member picks one (first setup screen, or Settings). The choice and the phone's time zone go to the server, so a dietitian sees which language to write in. Translated so far: tabs, the emergency card and sheet, the daily check-in, the setup questions and the health check, Profile card titles, Settings section titles, and Add meal. The other screens (Community, Calls, Family, Week, Readings, Cases...) are English for now. **A native speaker should review the Malayalam, Tamil, Kannada and Telugu, especially the emergency and health wording, before launch.** Missing keys fall back to English.
- **Eating patterns:** fasting (ekadashi, Ramadan, one day a week, intermittent, other) and night-shift work are optional setup questions shown to the dietitian. Time zones are stored for each member.
- **Offline:** the library is kept on the phone and searched there, in any of the five languages.
- Not built: voice notes (needs a native audio module and a new build), a large-text mode beyond the system's, and a low-data mode.

`tests/food.test.js` covers this. `src/lib/i18n` has a check script idea: every translation keeps the English placeholders (it was run by hand: 169 keys, all four languages complete).

## Release readiness: safe retries, offline logging, cleanup, restore drill (migration 025)

`025_idempotency.sql` adds `idempotency_keys`. Apply it with `npm run migrate` **before** deploying the API (a request that carries a key writes to it). See `docs/OPERATIONS.md` for the release checklist, the scheduled jobs and the restore drill.

- **Safe retries:** `POST /meals`, `/water`, `/me/weight`, `/me/measurements` and `/workout-logs` accept an `Idempotency-Key` header (a UUID the phone makes). The same key again returns the first answer (header `Idempotent-Replay: true`) and saves nothing twice; two at once save one; a failed request frees the key; a key belongs to one route and one person. Keys are kept a week.
- **Offline logging (app):** a meal without a photo, a drink of water and the daily check-in are kept on the phone when there is no signal, **encrypted** (AES-256-GCM, key in the phone's secure store), and sent later with the same key. They are sent when the app opens, comes to the front, gets a connection, and every minute while waiting. Home says how many are waiting. A meal with a photo needs a connection (the photo is uploaded first). The server only accepts a meal from the last two days, so older waiting items are dropped and the member is told. Weigh-ins, readings and workouts are protected from duplicates on the server but are not yet queued on the phone.
- **Storage:** 60 new photos a day and 1 GB in total per person. Photos left half-uploaded for a day, or unused for three (not on a meal or a prize claim), are deleted every six hours with their record.
- **Sign in with Apple** (iPhone): written, but it needs "Sign in with Apple" switched on for the app in the Apple Developer account and the Apple provider switched on in Firebase, then a new build. Before App Store submission, account deletion must also revoke the Apple token (not done).
- **Restore drill:** `npm run backup:verify -- "<restored copy's connection string>"` counts rows in both databases (no personal data is read) and fails if the copy lacks a table or a migration or has more rows than live.
- **Release gate:** API `npm run test:release` (64 tests, including `tests/acceptance.test.js` over real HTTP: who can reach what, retries, deletion, report accuracy, cancellation, a health pause, storage limits). App `npm run check:release` (types, lint, translations complete, every button labelled, outbox tests).

## The 90-day habit challenge

No migration. The challenge on Home rewards habits, never weight loss, and **no money or prize is given** (the client asked for this on 2026-11-26; the old prize claim screens and routes are gone, and the `challenge_claims` table is kept unused).

- A day counts when at least 3 of 4 habits are done: a meal logged or ticked, 1.5 L of water, movement (a workout or 5,000 steps) and the daily check-in. 75 such days out of 90 complete it. The numbers are in `models/challenge.model.js`.
- A pause for illness, injury or a doctor's advice moves the end back by the days paused. A paused member cannot start.

`tests/challenge.test.js` covers this.

