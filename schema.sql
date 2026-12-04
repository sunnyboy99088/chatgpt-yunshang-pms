-- 云上电竞酒店 PMS D1 完整结构快照
-- 根据线上 D1 数据库的实际 sqlite_master 结构生成。
-- 仅包含业务表、索引、触发器；Cloudflare 内部 _cf_KV 与 SQLite 自动索引不包含在内。
-- 本文件用于全新空 D1 数据库初始化，不要在现有生产库直接重复执行。

PRAGMA foreign_keys = ON;

-- ==================== TABLES ====================
CREATE TABLE cafe_rentals (
  id TEXT PRIMARY KEY,
  guest_name TEXT NOT NULL,
  id_card TEXT NOT NULL,
  phone TEXT NOT NULL,
  machine_no TEXT NOT NULL,
  peri_id TEXT NOT NULL,
  peri_name TEXT NOT NULL,
  qty INTEGER NOT NULL DEFAULT 1,
  rent_fee REAL NOT NULL DEFAULT 0,
  deposit REAL NOT NULL DEFAULT 0,
  channel TEXT NOT NULL,
  rent_time TEXT NOT NULL,
  operator TEXT NOT NULL
);

CREATE TABLE cafe_rental_finance_events (
  event_id TEXT PRIMARY KEY,
  rental_id TEXT NOT NULL,
  event_kind TEXT NOT NULL,
  amount REAL NOT NULL DEFAULT 0,
  deposit REAL NOT NULL DEFAULT 0,
  channel TEXT NOT NULL DEFAULT '',
  biz_date TEXT NOT NULL,
  shift_name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  handover_id TEXT NOT NULL DEFAULT '',
  guest_name TEXT NOT NULL DEFAULT '',
  machine_no TEXT NOT NULL DEFAULT '',
  peri_name TEXT NOT NULL DEFAULT '',
  qty INTEGER NOT NULL DEFAULT 0,
  operator TEXT NOT NULL DEFAULT ''
);
CREATE INDEX idx_cafe_rental_finance_shift ON cafe_rental_finance_events(biz_date,shift_name,handover_id);
\nCREATE TABLE finance_audit_events (
  event_id TEXT PRIMARY KEY, ledger_id TEXT NOT NULL, event_kind TEXT NOT NULL,
  amount REAL NOT NULL DEFAULT 0, deposit REAL NOT NULL DEFAULT 0,
  biz_date TEXT NOT NULL DEFAULT '', shift_name TEXT NOT NULL DEFAULT '',
  operator_id TEXT NOT NULL DEFAULT '', operator_name TEXT NOT NULL DEFAULT '',
  operator_role TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE finance_business_operations (
  operation_id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  operation_type TEXT NOT NULL,
  ledger_id TEXT NOT NULL,
  room_id TEXT NOT NULL DEFAULT '',
  operator_id TEXT NOT NULL,
  operator_name TEXT NOT NULL,
  operator_role TEXT NOT NULL,
  created_at TEXT NOT NULL,
  result_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE inventory_audit_events (
  event_id TEXT PRIMARY KEY, event_kind TEXT NOT NULL, peripheral_name TEXT NOT NULL DEFAULT '',
  quantity INTEGER NOT NULL DEFAULT 0, amount REAL NOT NULL DEFAULT 0,
  operator_id TEXT NOT NULL DEFAULT '', operator_name TEXT NOT NULL DEFAULT '',
  operator_role TEXT NOT NULL DEFAULT '', event_time TEXT NOT NULL,
  business_date TEXT NOT NULL DEFAULT '', shift_name TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}'
);

CREATE TABLE ledger_attribution_adjustments (
  adjustment_id TEXT PRIMARY KEY,
  ledger_id TEXT NOT NULL,
  room_id TEXT NOT NULL DEFAULT '',
  guest_name TEXT NOT NULL DEFAULT '',
  old_biz_date TEXT NOT NULL,
  old_shift TEXT NOT NULL,
  new_biz_date TEXT NOT NULL,
  new_shift TEXT NOT NULL,
  old_receipt_biz_date TEXT NOT NULL DEFAULT '',
  old_receipt_shift TEXT NOT NULL DEFAULT '',
  new_receipt_biz_date TEXT NOT NULL,
  new_receipt_shift TEXT NOT NULL,
  fee REAL NOT NULL DEFAULT 0,
  deposit REAL NOT NULL DEFAULT 0,
  reason TEXT NOT NULL,
  operator_id TEXT NOT NULL,
  operator_name TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE ledger_attribution_authorizations (
  ledger_id TEXT NOT NULL,
  authorization_token TEXT NOT NULL UNIQUE,
  PRIMARY KEY(ledger_id, authorization_token)
);

CREATE TABLE ledger_records (
  id TEXT PRIMARY KEY,
  biz_date TEXT NOT NULL,
  biz_time TEXT NOT NULL,
  shift TEXT NOT NULL,
  room_id TEXT NOT NULL,
  guest_name TEXT NOT NULL,
  id_card TEXT NOT NULL,
  pay_mode TEXT NOT NULL CHECK(pay_mode IN ('offline', 'online')),
  channel TEXT NOT NULL,
  biz_type TEXT NOT NULL,
  description TEXT NOT NULL,
  std_fee REAL NOT NULL DEFAULT 0,
  fee REAL NOT NULL DEFAULT 0,
  deposit REAL NOT NULL DEFAULT 0,
  cashier TEXT NOT NULL,
  audit_status TEXT NOT NULL DEFAULT 'pending',
  locked INTEGER NOT NULL DEFAULT 0,
  receipt_biz_date TEXT NOT NULL DEFAULT '',
  receipt_shift TEXT NOT NULL DEFAULT '',
  admin_adjustment_token TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  ota_platform TEXT NOT NULL DEFAULT '',
  ota_order_no TEXT NOT NULL DEFAULT '',
  ota_room_unit_id TEXT NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX idx_ledger_ota_room_unit_unique ON ledger_records(ota_room_unit_id) WHERE ota_room_unit_id <> '';
CREATE INDEX idx_ledger_ota_order ON ledger_records(ota_platform, ota_order_no, biz_date, shift);

CREATE TABLE login_attempts (
  bucket_key TEXT PRIMARY KEY,
  window_started_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE online_orders (
  order_no TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  status INTEGER NOT NULL DEFAULT 0, -- 兼容旧版平台状态码；新代码使用 platform_status
  platform_status TEXT NOT NULL DEFAULT 'unknown',
  platform_status_raw TEXT NOT NULL DEFAULT '',
  platform_raw_json TEXT NOT NULL DEFAULT '{}',
  guest_name TEXT NOT NULL,
  id_card TEXT NOT NULL,
  phone TEXT NOT NULL,
  room_type_hint TEXT NOT NULL DEFAULT '',
  days INTEGER NOT NULL DEFAULT 1,
  bottom_price REAL NOT NULL DEFAULT 0,
  used INTEGER NOT NULL DEFAULT 0,
  used_room TEXT NOT NULL DEFAULT '',
  reserved_room TEXT NOT NULL DEFAULT '',
  booked_rooms INTEGER NOT NULL DEFAULT 1,
  booked_rooms_2 INTEGER NOT NULL DEFAULT 0,
  redeemed_rooms INTEGER NOT NULL DEFAULT 0 CHECK(redeemed_rooms >= 0),
  platform_stay_range TEXT NOT NULL DEFAULT '',
  actual_stay_range TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT ''
);

CREATE TABLE online_order_rooms (
  id TEXT PRIMARY KEY,
  order_no TEXT NOT NULL,
  slot_no INTEGER NOT NULL CHECK(slot_no > 0),
  checkin_status TEXT NOT NULL DEFAULT 'pending' CHECK(checkin_status IN ('pending','checked_in','checked_out')),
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

CREATE TABLE payment_channels (
  id TEXT PRIMARY KEY,
  channel_type TEXT NOT NULL CHECK(channel_type IN ('offline', 'online')),
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE peripheral_categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE peripheral_incidents (
  id TEXT PRIMARY KEY,
  incident_type TEXT NOT NULL CHECK(incident_type IN ('damage', 'repair')),
  peri_id TEXT NOT NULL,
  peri_name TEXT NOT NULL,
  qty INTEGER NOT NULL DEFAULT 1,
  source_label TEXT NOT NULL DEFAULT '',
  guest_name TEXT NOT NULL DEFAULT '',
  fault TEXT NOT NULL DEFAULT '',
  contact TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  handle_note TEXT NOT NULL DEFAULT '',
  created_time TEXT NOT NULL,
  operator TEXT NOT NULL
);

CREATE TABLE peripheral_logs (
  id TEXT PRIMARY KEY,
  log_type TEXT NOT NULL CHECK(log_type IN ('borrow', 'stock')),
  log_time TEXT NOT NULL,
  target_type TEXT NOT NULL DEFAULT '',
  target_no TEXT NOT NULL DEFAULT '',
  guest_name TEXT NOT NULL DEFAULT '',
  peri_name TEXT NOT NULL,
  action TEXT NOT NULL,
  qty INTEGER NOT NULL DEFAULT 0,
  total_after INTEGER NOT NULL DEFAULT 0,
  amount REAL NOT NULL DEFAULT 0,
  operator TEXT NOT NULL,
  peri_id TEXT NOT NULL DEFAULT '',
  peri_img_snapshot TEXT NOT NULL DEFAULT ''
);

CREATE TABLE peripherals (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL,
  img_data TEXT NOT NULL DEFAULT '',
  rent_fee REAL NOT NULL DEFAULT 5,
  total INTEGER NOT NULL DEFAULT 1,
  available INTEGER NOT NULL DEFAULT 1,
  repair INTEGER NOT NULL DEFAULT 0,
  damaged INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL
);

CREATE TABLE pms_active_shift (
  id INTEGER PRIMARY KEY CHECK(id = 1),
  shift_name TEXT NOT NULL CHECK(shift_name IN ('白班','夜班')),
  business_date TEXT NOT NULL,
  opened_by TEXT NOT NULL,
  opened_by_name TEXT NOT NULL,
  opened_at TEXT NOT NULL
);

CREATE TABLE rooms (
  id TEXT PRIMARY KEY,
  room_no TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL,
  today_day_price REAL NOT NULL DEFAULT 228,
  max_check_in_days INTEGER NOT NULL DEFAULT 1,
  today_hour_price REAL NOT NULL DEFAULT 88,
  default_day_price REAL NOT NULL DEFAULT 228,
  default_hour_price REAL NOT NULL DEFAULT 88,
  ota_bottom_ref REAL NOT NULL DEFAULT 198,
  status TEXT NOT NULL DEFAULT 'free' CHECK(status IN ('free', 'reserved', 'occupied', 'cleaning')),
  pc_cpu TEXT NOT NULL DEFAULT '',
  pc_gpu TEXT NOT NULL DEFAULT '',
  pc_monitor TEXT NOT NULL DEFAULT '',
  pc_ram TEXT NOT NULL DEFAULT '',
  stay_json TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE "shift_handover_records" (
  handover_id TEXT PRIMARY KEY,
  biz_date TEXT NOT NULL,
  shift_name TEXT NOT NULL,
  cashier_id TEXT NOT NULL,
  cashier_name TEXT NOT NULL,
  pms_by_channel_json TEXT NOT NULL DEFAULT '{}',
  actual_by_channel_json TEXT NOT NULL DEFAULT '{}',
  pms_offline_total REAL NOT NULL DEFAULT 0,
  actual_offline_total REAL NOT NULL DEFAULT 0,
  overage REAL NOT NULL DEFAULT 0,
  shortage REAL NOT NULL DEFAULT 0,
  channel_mismatch INTEGER NOT NULL DEFAULT 0,
  locked_ledger_ids_json TEXT NOT NULL DEFAULT '[]',
  ledger_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  deposit_net REAL NOT NULL DEFAULT 0,
  deposit_held_balance REAL NOT NULL DEFAULT 0
 );

CREATE TABLE stay_time_corrections (
  correction_id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  guest_name TEXT NOT NULL,
  old_checkin_time TEXT NOT NULL,
  old_checkout_time TEXT NOT NULL,
  new_checkout_time TEXT NOT NULL,
  reason TEXT NOT NULL,
  operator_id TEXT NOT NULL,
  operator_name TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE sync_lock (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  lock_token TEXT NOT NULL DEFAULT '',
  expires_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE system_config (
  cfg_key TEXT PRIMARY KEY,
  cfg_value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

// OTA 接口默认配置：全新数据库初始化时即写入；后续管理员自定义配置不会被覆盖。
INSERT OR IGNORE INTO system_config(cfg_key,cfg_value,updated_at) VALUES
('ota_interface_rules_ctrip', '{"requestMethod":"POST","listRequestMethod":"POST","detailRequestMethod":"POST","detailPath":"/restapi/soa2/27204/getOrderDetail","listEndpointPath":"","listPath":"orderList","listRequestTemplate":{},"detailRequestTemplate":{},"fields":{"orderId":["orderId","orderID","detail.orderID","detail.orderId"],"formID":["formID","formId"],"hotel":["hotel","hotelID","hotelId"],"guestName":["clientName","guestName"],"roomName":["roomName"],"arrival":["arrival"],"departure":["departure"],"nights":["liveDays","nights"],"quantity":["quantity"],"statusType":["orderStatusType"],"statusDesc":["orderStatusDesc"]},"costPriority":["totalCost","orderRateInfo.costRateInfo.finalTotal","orderRoomPrices.costPrice*quantity","preTaxCost"],"statusRules":[{"type":"CheckIn","descriptions":["已入住","已过离店日期"],"result":"checked_in"},{"type":"Receipt","descriptions":["已过离店日期"],"result":"checked_in"},{"type":"Canceled","descriptions":["已取消"],"result":"cancelled"},{"type":"","descriptions":["已确认","待入住","已接单"],"result":"accepted"}]}', strftime('%Y-%m-%dT%H:%M:%fZ','now')),
('ota_interface_rules_meituan', '{"requestMethod":"POST","listRequestMethod":"POST","detailRequestMethod":"POST","detailPath":"","listEndpointPath":"","listPath":"","listRequestTemplate":{},"detailRequestTemplate":{},"fields":{"orderId":["orderId","orderNo"],"guestName":["contacts.0.name"],"roomName":["roomName"],"arrival":["checkInDateString"],"departure":["checkOutDateString"],"quantity":["roomCount"],"statusType":["status","checkInStatus"]},"costPriority":["realFloorPrice"],"statusRules":[]}', strftime('%Y-%m-%dT%H:%M:%fZ','now'));

CREATE TABLE user_sessions (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  username TEXT UNIQUE NOT NULL,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('admin', 'director', 'cashier')),
  password_salt TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

-- ==================== INDEXES ====================
CREATE INDEX idx_finance_audit_events_date_shift ON finance_audit_events(biz_date, shift_name);
CREATE INDEX idx_finance_audit_events_ledger ON finance_audit_events(ledger_id);
CREATE INDEX idx_finance_operations_created ON finance_business_operations(created_at);
CREATE INDEX idx_handover_records_shift ON shift_handover_records(biz_date,shift_name);
CREATE INDEX idx_incidents_status_time ON peripheral_incidents(status, created_time DESC);
CREATE INDEX idx_inventory_audit_events_date_shift ON inventory_audit_events(business_date, shift_name);
CREATE INDEX idx_ledger_adjustments_ledger ON ledger_attribution_adjustments(ledger_id, created_at DESC);
CREATE INDEX idx_ledger_date_time ON ledger_records(biz_date DESC, biz_time DESC);
CREATE INDEX idx_ledger_receipt_shift ON ledger_records(receipt_biz_date, receipt_shift, pay_mode);
CREATE INDEX idx_ledger_room ON ledger_records(room_id, biz_date DESC);
CREATE INDEX idx_ledger_guest_lookup ON ledger_records(guest_name, id_card, phone);
CREATE INDEX idx_online_order_rooms_order ON online_order_rooms(order_no, slot_no);
CREATE INDEX idx_online_order_rooms_room ON online_order_rooms(room_no, checkin_status);
CREATE UNIQUE INDEX idx_online_order_rooms_checkin_operation ON online_order_rooms(checkin_operation_id) WHERE checkin_operation_id <> '';
CREATE INDEX idx_online_order_room_history_order ON online_order_room_history(order_no, event_time);
CREATE INDEX idx_peripheral_logs_peri ON peripheral_logs(peri_id, log_time DESC);
CREATE INDEX idx_peripheral_logs_time ON peripheral_logs(log_time DESC);
CREATE INDEX idx_rooms_status_roomno ON rooms(status, room_no);
CREATE INDEX idx_sessions_user_expiry ON user_sessions(user_id, expires_at);
CREATE INDEX idx_stay_time_corrections_room ON stay_time_corrections(room_id, created_at DESC);

-- ==================== TRIGGERS ====================
CREATE TRIGGER trg_finance_events_no_delete BEFORE DELETE ON finance_audit_events BEGIN SELECT RAISE(ABORT, 'finance audit events are append-only'); END;

CREATE TRIGGER trg_finance_events_no_update BEFORE UPDATE ON finance_audit_events BEGIN SELECT RAISE(ABORT, 'finance audit events are append-only'); END;

CREATE TRIGGER trg_finance_operations_no_delete BEFORE DELETE ON finance_business_operations BEGIN SELECT RAISE(ABORT, 'finance business operations are append-only'); END;

CREATE TRIGGER trg_finance_operations_no_update BEFORE UPDATE ON finance_business_operations BEGIN SELECT RAISE(ABORT, 'finance business operations are append-only'); END;

CREATE TRIGGER trg_handover_record_core_immutable
 BEFORE UPDATE OF handover_id,biz_date,shift_name,cashier_id,cashier_name,actual_by_channel_json,actual_offline_total,created_at
 ON shift_handover_records BEGIN SELECT RAISE(ABORT, 'handover receipt facts are immutable'); END;

CREATE TRIGGER trg_handover_record_no_delete
 BEFORE DELETE ON shift_handover_records BEGIN SELECT RAISE(ABORT, 'handover records are append-only'); END;

CREATE TRIGGER trg_inventory_events_no_delete BEFORE DELETE ON inventory_audit_events BEGIN SELECT RAISE(ABORT, 'inventory audit events are append-only'); END;

CREATE TRIGGER trg_inventory_events_no_update BEFORE UPDATE ON inventory_audit_events BEGIN SELECT RAISE(ABORT, 'inventory audit events are append-only'); END;

CREATE TRIGGER trg_ledger_attribution_adjustments_no_delete BEFORE DELETE ON ledger_attribution_adjustments BEGIN SELECT RAISE(ABORT, 'ledger attribution adjustments are append-only'); END;

CREATE TRIGGER trg_ledger_attribution_adjustments_no_update BEFORE UPDATE ON ledger_attribution_adjustments BEGIN SELECT RAISE(ABORT, 'ledger attribution adjustments are append-only'); END;

CREATE TRIGGER trg_ledger_attribution_authorized_update BEFORE UPDATE OF biz_date, shift ON ledger_records WHEN NOT EXISTS (SELECT 1 FROM ledger_attribution_authorizations a WHERE a.ledger_id=OLD.id AND a.authorization_token=NEW.admin_adjustment_token) BEGIN SELECT RAISE(ABORT, 'ledger attribution changes require super-admin authorization'); END;

CREATE TRIGGER trg_ledger_immutable_update BEFORE UPDATE OF biz_time,room_id,guest_name,id_card,phone,pay_mode,channel,biz_type,description,std_fee,fee,deposit,cashier ON ledger_records BEGIN SELECT RAISE(ABORT, 'ledger business facts are immutable'); END;

CREATE TRIGGER trg_ledger_no_delete BEFORE DELETE ON ledger_records BEGIN SELECT RAISE(ABORT, 'ledger records are append-only'); END;

CREATE TRIGGER trg_ledger_receipt_shift_authorized_update BEFORE UPDATE OF receipt_biz_date,receipt_shift ON ledger_records WHEN NOT ((OLD.receipt_biz_date='' OR OLD.receipt_shift='') AND NEW.admin_adjustment_token='') AND NOT EXISTS (SELECT 1 FROM ledger_attribution_authorizations a WHERE a.ledger_id=OLD.id AND a.authorization_token=NEW.admin_adjustment_token) BEGIN SELECT RAISE(ABORT, 'receipt shift changes require super-admin authorization'); END;

CREATE TRIGGER trg_ledger_receipt_shift_default AFTER INSERT ON ledger_records WHEN NEW.receipt_biz_date='' OR NEW.receipt_shift='' BEGIN UPDATE ledger_records SET receipt_biz_date=CASE WHEN NEW.receipt_biz_date='' THEN NEW.biz_date ELSE NEW.receipt_biz_date END,receipt_shift=CASE WHEN NEW.receipt_shift='' THEN NEW.shift ELSE NEW.receipt_shift END WHERE id=NEW.id; END;

CREATE TRIGGER trg_peripheral_logs_no_delete BEFORE DELETE ON peripheral_logs BEGIN SELECT RAISE(ABORT, 'peripheral logs are append-only'); END;

CREATE TRIGGER trg_peripheral_logs_no_update BEFORE UPDATE ON peripheral_logs BEGIN SELECT RAISE(ABORT, 'peripheral logs are append-only'); END;

CREATE TRIGGER trg_stay_time_corrections_no_delete BEFORE DELETE ON stay_time_corrections BEGIN SELECT RAISE(ABORT, 'stay time corrections are append-only'); END;

CREATE TRIGGER trg_stay_time_corrections_no_update BEFORE UPDATE ON stay_time_corrections BEGIN SELECT RAISE(ABORT, 'stay time corrections are append-only'); END;
CREATE TRIGGER trg_inventory_events_sync_version AFTER INSERT ON inventory_audit_events BEGIN
  INSERT INTO system_config(cfg_key,cfg_value,updated_at)
  VALUES('syncVersion', json_quote(CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)), strftime('%Y-%m-%d %H:%M:%S','now'))
  ON CONFLICT(cfg_key) DO UPDATE SET cfg_value=excluded.cfg_value, updated_at=excluded.updated_at;
END;
