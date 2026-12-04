-- OTA平台状态与PMS本地入住状态彻底分离；多房订单按预订房间建立独立入住单元。
-- 可重复执行前请先检查列是否存在；本迁移按一次性D1迁移执行。
ALTER TABLE online_orders ADD COLUMN platform_status TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE online_orders ADD COLUMN platform_status_raw TEXT NOT NULL DEFAULT '';
ALTER TABLE online_orders ADD COLUMN platform_raw_json TEXT NOT NULL DEFAULT '{}';

UPDATE online_orders
SET platform_status = CASE status
  WHEN 0 THEN 'accepted'
  WHEN 1 THEN 'cancelled'
  WHEN 2 THEN 'checked_in'
  WHEN 3 THEN 'new'
  ELSE 'unknown'
END,
platform_status_raw = CAST(status AS TEXT),
platform_raw_json = '{}';

CREATE TABLE online_order_rooms (
  id TEXT PRIMARY KEY,
  order_no TEXT NOT NULL,
  slot_no INTEGER NOT NULL CHECK(slot_no > 0),
  checkin_status TEXT NOT NULL DEFAULT 'pending'
    CHECK(checkin_status IN ('pending','checked_in','checked_out')),
  room_no TEXT NOT NULL DEFAULT '',
  checkin_time TEXT NOT NULL DEFAULT '',
  checkout_time TEXT NOT NULL DEFAULT '',
  checkin_operation_id TEXT NOT NULL DEFAULT '',
  checkout_operation_id TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(order_no, slot_no),
  FOREIGN KEY(order_no) REFERENCES online_orders(order_no)
);
CREATE INDEX idx_online_order_rooms_order ON online_order_rooms(order_no, slot_no);
CREATE INDEX idx_online_order_rooms_room ON online_order_rooms(room_no, checkin_status);
CREATE UNIQUE INDEX idx_online_order_rooms_checkin_operation
  ON online_order_rooms(checkin_operation_id) WHERE checkin_operation_id <> '';

CREATE TABLE online_order_room_history (
  id TEXT PRIMARY KEY,
  order_no TEXT NOT NULL,
  order_room_id TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK(event_type IN ('checkin','room_swap','checkout')),
  old_room_no TEXT NOT NULL DEFAULT '',
  new_room_no TEXT NOT NULL DEFAULT '',
  event_time TEXT NOT NULL,
  operator_id TEXT NOT NULL DEFAULT '',
  operator_name TEXT NOT NULL DEFAULT '',
  operation_id TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT ''
);
CREATE INDEX idx_online_order_room_history_order ON online_order_room_history(order_no, event_time);

-- 迁移前已经核销的房间保留为历史已入住单元；尚未核销的房间创建待办理单元。
WITH RECURSIVE seq(order_no, slot_no, max_slots, redeemed) AS (
  SELECT order_no, 1, MAX(1, booked_rooms, redeemed_rooms), MAX(0, redeemed_rooms)
  FROM online_orders
  UNION ALL
  SELECT order_no, slot_no + 1, max_slots, redeemed
  FROM seq WHERE slot_no < max_slots
)
INSERT INTO online_order_rooms(
  id, order_no, slot_no, checkin_status, room_no, checkin_time, checkout_time,
  checkin_operation_id, checkout_operation_id, created_at, updated_at
)
SELECT
  'legacy:' || order_no || ':' || slot_no,
  order_no,
  slot_no,
  CASE WHEN slot_no <= redeemed THEN 'checked_in' ELSE 'pending' END,
  CASE WHEN redeemed = 1 AND slot_no = 1 THEN trim(used_room) ELSE '' END,
  CASE WHEN slot_no <= redeemed THEN created_at ELSE '' END,
  '',
  CASE WHEN slot_no <= redeemed THEN 'legacy:' || order_no || ':' || slot_no ELSE '' END,
  '',
  created_at,
  updated_at
FROM seq
JOIN online_orders USING(order_no);

