-- 交班核对计入网吧外设租金及押金收退
CREATE TABLE IF NOT EXISTS cafe_rental_finance_events (
  event_id TEXT PRIMARY KEY,
  rental_id TEXT NOT NULL,
  event_kind TEXT NOT NULL,
  amount REAL NOT NULL DEFAULT 0,
  deposit REAL NOT NULL DEFAULT 0,
  channel TEXT NOT NULL DEFAULT '',
  biz_date TEXT NOT NULL,
  shift_name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  handover_id TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_cafe_rental_finance_shift
  ON cafe_rental_finance_events(biz_date, shift_name, handover_id);

ALTER TABLE cafe_rental_finance_events ADD COLUMN guest_name TEXT NOT NULL DEFAULT '';
ALTER TABLE cafe_rental_finance_events ADD COLUMN machine_no TEXT NOT NULL DEFAULT '';
ALTER TABLE cafe_rental_finance_events ADD COLUMN peri_name TEXT NOT NULL DEFAULT '';
ALTER TABLE cafe_rental_finance_events ADD COLUMN qty INTEGER NOT NULL DEFAULT 0;
ALTER TABLE cafe_rental_finance_events ADD COLUMN operator TEXT NOT NULL DEFAULT '';
