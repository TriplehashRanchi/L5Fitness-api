/**
 * "Today" for 7-day windows in SQL. The database clock runs in UTC, so `current_date` flips at 5:30 am
 * for a gym in India and the last-7-days numbers would be off by a day for the first hours of every
 * morning. This is today's date at the gym (GYM_TIME_ZONE), as a SQL expression to put in a query.
 */
const env = require('../config/env');

// The zone name goes into SQL text, so only a plain zone name such as Asia/Kolkata is accepted.
const zone = /^[A-Za-z]+(?:[_/+-][A-Za-z0-9]+)*$/.test(env.gymTimeZone) ? env.gymTimeZone : 'Asia/Kolkata';

const GYM_TODAY = `(now() at time zone '${zone}')::date`;

module.exports = { GYM_TODAY };
