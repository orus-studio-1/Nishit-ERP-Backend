-- Fiscal years and periods are calendar days (see src/services/accounting/fiscalCalendar.ts):
-- start = 00:00:00.000Z of the first day, end = 23:59:59.999Z of the last day.
-- Rows created by older code used the local midnight of whatever machine created them (e.g. a
-- year starting 2025-03-31T13:00Z from a UTC+11 machine), so their boundaries were hours off and
-- postings late on the last day of a month or year fell into the next one. Snap them to the
-- calendar day they were meant to be. Shifting by 12 hours before taking the date recovers the
-- intended day for any creator time zone between UTC-11 and UTC+11. Idempotent.
UPDATE "FiscalYear"
SET "startDate" = (("startDate" + INTERVAL '12 hours')::date)::timestamp,
    "endDate"   = (("endDate" - INTERVAL '12 hours')::date)::timestamp + INTERVAL '1 day' - INTERVAL '1 millisecond';

UPDATE "Period"
SET "startDate" = (("startDate" + INTERVAL '12 hours')::date)::timestamp,
    "endDate"   = (("endDate" - INTERVAL '12 hours')::date)::timestamp + INTERVAL '1 day' - INTERVAL '1 millisecond';
