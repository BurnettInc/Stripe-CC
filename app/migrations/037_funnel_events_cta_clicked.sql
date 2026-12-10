-- Owner ask 2026-12-04: we get 10-25 landing visits a day and zero installs
-- since 11/12, and we cannot tell whether a visitor ever clicks the install
-- CTA. This makes that click countable.
--
-- A cta_clicked row is recorded BEFORE there is a merchant (merchant_id NULL),
-- but migration 033 declared funnel_events.merchant_id NOT NULL. SQLite cannot
-- drop a NOT NULL constraint in place, so this rebuilds the table with the
-- same shape plus two changes:
--   * merchant_id becomes nullable (NULL = pre-install landing event).
--   * destination carries the CTA's resolved href, normalized to
--     host+path (plus ?src=demo for the demo CTAs) — i.e. WHICH install link
--     the visitor clicked. Existing lifecycle events keep destination ''.
--
-- Idempotency is preserved: the UNIQUE(merchant_id, event) index still means
-- "at most one row per merchant per lifecycle event", and because SQLite
-- treats NULLs as distinct it places no limit on anonymous cta_clicked rows —
-- exactly what click counting needs. The rebuild is INSERT ... SELECT, so no
-- existing rows are lost.
CREATE TABLE IF NOT EXISTS funnel_events_new (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  merchant_id INTEGER REFERENCES merchants(id),
  event TEXT NOT NULL,
  visitor_id TEXT DEFAULT '',
  destination TEXT DEFAULT '',
  ts TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT INTO funnel_events_new (id, merchant_id, event, visitor_id, destination, ts)
  SELECT id, merchant_id, event, visitor_id, '', ts FROM funnel_events;
DROP TABLE funnel_events;
ALTER TABLE funnel_events_new RENAME TO funnel_events;
CREATE UNIQUE INDEX IF NOT EXISTS uq_funnel_events_merchant_event ON funnel_events(merchant_id, event);
CREATE INDEX IF NOT EXISTS idx_funnel_events_ts ON funnel_events(ts);
CREATE INDEX IF NOT EXISTS idx_funnel_events_event_ts ON funnel_events(event, ts);
