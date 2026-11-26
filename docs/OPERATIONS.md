# Operating L5 Fitness

What to do to keep it running, safe and recoverable. Targets below are the blueprint's proposals (99.9% availability, recovery point 24 hours, recovery time 4 hours); check them against what hosting and Neon plans actually give you.

## Before every release

Run from `L5Fitness-api` against a **throwaway** database (never production):

```sh
COACHING_TEST_DATABASE_URL='postgresql://…/a_scratch_db' npm run test:release
```

This runs every test, including `tests/acceptance.test.js`, which starts the real API over HTTP and checks:

- nobody gets in without signing in; a member, a dietitian and the admin each reach only their own part
- a request sent twice (a retry after a dropped connection) saves once: meals, water, weigh-ins, readings, workouts
- the language is kept on the server; a report's weekly average, baseline and change match what was logged
- cancelling asks first and ends nothing until the gym confirms; a health pause stops reminders and "no activity" cases
- a person cannot fill storage; unused photos and old retry keys are cleared
- the export has everything of theirs, and deleting an account removes it and keeps the same sign-in out

In `L5Fitness-app`:

```sh
npm run check:release     # types, lint, translations complete, and every button labelled for a screen reader
```

Then by hand, on a real phone, in Malayalam:

1. First setup screen: pick Malayalam. Every question after it is in Malayalam, including the health check.
2. Add a meal from the food list, offline (aeroplane mode). It says it is saved on the phone. Switch the network on: it is sent once.
3. Type "chest pain" in the AI coach: the emergency box opens at once with the right number.
4. Pause the plan from Profile, then check the dietitian sees it and your reminders stop.
5. Settings, Download my data, and the Day 30 summary PDF opens.

Apply database changes first (`npm run migrate`), then deploy the API, then the console and app.

## Things that run by themselves (in the API process)

| Job | How often | What it does |
|---|---|---|
| Rules engine | every 30 minutes | opens and closes cases, works out each member's stage (`RULES_ENGINE=off` stops it) |
| Reminders | every 10 minutes | calls and live sessions about an hour before they start |
| Cleanup | every 6 hours | removes photos nobody used and retry keys older than a week |

If the API ever runs as more than one copy, these run in each. They are safe to repeat (a case is never opened twice), but move them to one worker first.

## Environment

Required: `DATABASE_URL` (or `DATABASE_URL_UNPOOLED` and `DATABASE_URL_POOLED`), the storage variables, `FIREBASE_PROJECT_ID`. Set in production:

- `TRUST_PROXY=1` so rate limits see each person's real address
- `ADMIN_TOTP_SECRET` (from `npm run admin:totp`) so the admin signs in with a code as well as a password
- `ANTHROPIC_API_KEY` to switch on the AI coach and meal-photo suggestions (neither has been run against a real key yet)
- `CASES_NOTIFY_MEMBERS=1` only when you want members to get a gentle push when a case opens
- `GYM_TIME_ZONE` (default Asia/Kolkata) for "today" in the seven-day numbers and class times

## Backups and the restore drill

Neon keeps a history of the database, so a copy from an earlier moment can be made as a **branch**. A backup you have never restored is a hope, so rehearse it (once before launch, then every quarter):

1. In the Neon console, create a branch of `production` from a point in the past (an hour or a day ago). Follow Neon's current documentation for the exact steps, as they change.
2. Copy that branch's connection string.
3. Check it:

   ```sh
   cd L5Fitness-api
   npm run backup:verify -- "postgresql://…the restored branch…"
   ```

   It counts rows in every table in both databases (it never reads anyone's data) and fails if a table or a migration is missing from the copy, or if the copy has more rows than production. Fewer rows are normal: they are what was written after the restore point.
4. Write down how long it took from "we need the data back" to "the checker passed". That is your real recovery time. If it is more than 4 hours, say so and plan for it.
5. Delete the practice branch.

To really recover: restore from the branch, point `DATABASE_URL` at it, redeploy, and tell the dietitians what time the data goes back to. Uploaded photos are in the storage bucket, not the database, and are not covered by a database restore: check the bucket's own versioning or backup setting.

## When something is wrong

- **A member says they cannot log in**: check the account is not disabled in Members, and that a deleted account is not being reused (a deleted account cannot come back with the same sign-in).
- **Members get no reminders**: the member may have quiet hours or a snooze set, or the plan may be paused for health (reminders are held back on purpose).
- **Cases look wrong**: the case drawer shows why it opened. "Check everyone now" (Cases, admin) runs the rules again.
- **Someone asks who looked at their data**: Safety, Access log (admin). Live chat over the socket is not in it.
