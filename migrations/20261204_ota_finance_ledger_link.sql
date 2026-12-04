-- OTA入住财务流水逐房单元关联：仅办理PMS入住时写入流水；待入住订单不入账。
ALTER TABLE ledger_records ADD COLUMN ota_platform TEXT NOT NULL DEFAULT '';
ALTER TABLE ledger_records ADD COLUMN ota_order_no TEXT NOT NULL DEFAULT '';
ALTER TABLE ledger_records ADD COLUMN ota_room_unit_id TEXT NOT NULL DEFAULT '';
CREATE UNIQUE INDEX IF NOT EXISTS idx_ledger_ota_room_unit_unique ON ledger_records(ota_room_unit_id) WHERE ota_room_unit_id <> '';
CREATE INDEX IF NOT EXISTS idx_ledger_ota_order ON ledger_records(ota_platform, ota_order_no, biz_date, shift);
