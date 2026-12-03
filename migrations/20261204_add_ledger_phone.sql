-- 为财务流水补充手机号，供历史客户资料自动匹配使用。
ALTER TABLE ledger_records ADD COLUMN phone TEXT NOT NULL DEFAULT '';

UPDATE ledger_records
SET phone = COALESCE(
  (SELECT c.phone FROM cafe_rentals c
   WHERE c.id_card = ledger_records.id_card AND c.phone <> ''
   ORDER BY c.rent_time DESC LIMIT 1),
  (SELECT o.phone FROM online_orders o
   WHERE o.id_card = ledger_records.id_card AND o.phone <> ''
   ORDER BY o.updated_at DESC, o.created_at DESC LIMIT 1),
  (SELECT json_extract(r.stay_json, '$.phone') FROM rooms r
   WHERE json_valid(r.stay_json)
     AND json_extract(r.stay_json, '$.idCard') = ledger_records.id_card
     AND COALESCE(json_extract(r.stay_json, '$.phone'), '') <> ''
   ORDER BY r.updated_at DESC LIMIT 1),
  ''
)
WHERE phone = '';

CREATE INDEX IF NOT EXISTS idx_ledger_guest_lookup
ON ledger_records(guest_name, id_card, phone);

DROP TRIGGER IF EXISTS trg_ledger_immutable_update;
CREATE TRIGGER trg_ledger_immutable_update BEFORE UPDATE OF biz_time,room_id,guest_name,id_card,phone,pay_mode,channel,biz_type,description,std_fee,fee,deposit,cashier ON ledger_records BEGIN SELECT RAISE(ABORT, 'ledger business facts are immutable'); END;
