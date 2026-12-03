-- 云上电竞酒店 PMS：押金与实际收款班次分离所需字段
-- 适用前提：当前 D1 ledger_records 已确认缺少以下三个字段。
-- 请在 Cloudflare D1 控制台选择 chatgpt-yunshang-pms-db 后，完整执行本文件。
-- 不删除任何业务数据、触发器、审计记录或 Cloudflare 内部对象。

ALTER TABLE ledger_records ADD COLUMN receipt_biz_date TEXT;
ALTER TABLE ledger_records ADD COLUMN receipt_shift TEXT;
ALTER TABLE ledger_records ADD COLUMN admin_adjustment_token TEXT NOT NULL DEFAULT '';

-- 旧流水的实际收款班次先按原业务班次回填，避免历史数据变成 NULL。
UPDATE ledger_records
SET receipt_biz_date = biz_date
WHERE receipt_biz_date IS NULL OR receipt_biz_date = '';

UPDATE ledger_records
SET receipt_shift = shift
WHERE receipt_shift IS NULL OR receipt_shift = '';

UPDATE ledger_records
SET admin_adjustment_token = ''
WHERE admin_adjustment_token IS NULL;

-- 交班快照独立保存本班押金净额与交班时仍在住的押金留存余额。
-- 这两项只记录代管责任，不作为营业收入或线下实收。
ALTER TABLE shift_handover_records ADD COLUMN deposit_net REAL NOT NULL DEFAULT 0;
ALTER TABLE shift_handover_records ADD COLUMN deposit_held_balance REAL NOT NULL DEFAULT 0;
