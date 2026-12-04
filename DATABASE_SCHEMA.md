# 云上电竞酒店 PMS 数据库表与字段说明

> 本文档根据仓库根目录 `schema.sql` 整理。字段类型、默认值、NOT NULL、CHECK、UNIQUE、主键等约束以 `schema.sql` 为准；线上数据库如有后续变更，应同步更新本文档。金额字段的单位均在说明中标注；时间字段按接口/业务写入格式存储。

## 总览

当前结构快照包含 **24 张业务表**。Cloudflare D1 内部表（例如 `_cf_KV`）和 SQLite 自动生成索引不属于 PMS 业务表。

| 表 | 用途 |
|---|---|
| `cafe_rentals` | 网吧/电竞区外设租赁主记录，保存租赁对象、设备、费用和经办人。 |
| `cafe_rental_finance_events` | 外设租赁相关财务事件流水，按业务日期、班次和交接批次归集。 |
| `finance_audit_events` | 财务流水审核及修正事件的审计记录。 |
| `finance_business_operations` | 财务业务操作幂等记录，防止同一业务请求重复入账。 |
| `inventory_audit_events` | 外设库存变化、报损、维修等库存审计事件。 |
| `ledger_attribution_adjustments` | 财务流水营业日期、班次及收款归属调整记录。 |
| `ledger_attribution_authorizations` | 允许调整指定财务流水归属的一次性授权凭证。 |
| `ledger_records` | 酒店核心收款/退款/押金财务流水。 |
| `login_attempts` | 登录失败次数、限流窗口和临时锁定状态。 |
| `online_orders` | 美团、携程等 OTA 平台订单；平台状态与 PMS 本地入住状态分离。 |
| `online_order_rooms` | OTA订单逐间对应的PMS入住单元，记录待办理、入住中、已退房生命周期。 |
| `online_order_room_history` | OTA订单房间单元的入住、换房、退房历史。 |
| `payment_channels` | 线下/线上收款渠道配置。 |
| `peripheral_categories` | 外设分类字典。 |
| `peripheral_incidents` | 外设报损、维修、返厂等售后事件。 |
| `peripheral_logs` | 外设借还及库存增减操作流水。 |
| `peripherals` | 外设设备档案和总量、可借、维修、报损库存数量。 |
| `pms_active_shift` | 当前服务端营业班次状态，单行记录。 |
| `rooms` | 酒店房间档案、房价、房态、电脑配置和当前入住信息。 |
| `stay_time_corrections` | 入住时间及退房时间人工修正审计记录。 |
| `sync_lock` | 跨请求同步互斥锁状态。 |
| `system_config` | PMS系统级键值配置及同步版本。 |
| `user_sessions` | 登录会话及有效期。 |
| `users` | 系统用户、角色、密码摘要和启用状态。 |

## 字段定义

### `cafe_rentals`

网吧/电竞区外设租赁主记录，保存租赁对象、设备、费用和经办人。

| 字段 | SQLite 定义 | 说明 |
|---|---|---|
| `id` | `id TEXT PRIMARY KEY` | 记录唯一标识 |
| `guest_name` | `guest_name TEXT NOT NULL` | 客人姓名 |
| `id_card` | `id_card TEXT NOT NULL` | 客人身份证号码 |
| `phone` | `phone TEXT NOT NULL` | 联系电话 |
| `machine_no` | `machine_no TEXT NOT NULL` | 电脑/机器编号 |
| `peri_id` | `peri_id TEXT NOT NULL` | 外设档案ID |
| `peri_name` | `peri_name TEXT NOT NULL` | 外设名称 |
| `qty` | `qty INTEGER NOT NULL DEFAULT 1` | 数量 |
| `rent_fee` | `rent_fee REAL NOT NULL DEFAULT 0` | 租赁费用（元） |
| `deposit` | `deposit REAL NOT NULL DEFAULT 0` | 押金金额（元） |
| `channel` | `channel TEXT NOT NULL` | 收款渠道 |
| `rent_time` | `rent_time TEXT NOT NULL` | 租赁时间 |
| `operator` | `operator TEXT NOT NULL` | 操作人 |

### `cafe_rental_finance_events`

外设租赁相关财务事件流水，按业务日期、班次和交接批次归集。

| 字段 | SQLite 定义 | 说明 |
|---|---|---|
| `event_id` | `event_id TEXT PRIMARY KEY` | 事件唯一标识 |
| `rental_id` | `rental_id TEXT NOT NULL` | 关联租赁记录ID |
| `event_kind` | `event_kind TEXT NOT NULL` | 事件类型 |
| `amount` | `amount REAL NOT NULL DEFAULT 0` | 金额（元） |
| `deposit` | `deposit REAL NOT NULL DEFAULT 0` | 押金金额（元） |
| `channel` | `channel TEXT NOT NULL DEFAULT ''` | 收款渠道 |
| `biz_date` | `biz_date TEXT NOT NULL` | 营业日期 |
| `shift_name` | `shift_name TEXT NOT NULL` | 当前营业班次 |
| `created_at` | `created_at TEXT NOT NULL` | 创建时间 |
| `handover_id` | `handover_id TEXT NOT NULL DEFAULT ''` | 关联交接班批次ID |
| `guest_name` | `guest_name TEXT NOT NULL DEFAULT ''` | 客人姓名 |
| `machine_no` | `machine_no TEXT NOT NULL DEFAULT ''` | 电脑/机器编号 |
| `peri_name` | `peri_name TEXT NOT NULL DEFAULT ''` | 外设名称 |
| `qty` | `qty INTEGER NOT NULL DEFAULT 0` | 数量 |
| `operator` | `operator TEXT NOT NULL DEFAULT ''` | 操作人 |

### `finance_audit_events`

财务流水审核及修正事件的审计记录。

| 字段 | SQLite 定义 | 说明 |
|---|---|---|
| `event_id` | `event_id TEXT PRIMARY KEY` | 事件唯一标识 |
| `ledger_id` | `ledger_id TEXT NOT NULL` | 关联财务流水ID |
| `event_kind` | `event_kind TEXT NOT NULL` | 事件类型 |
| `amount` | `amount REAL NOT NULL DEFAULT 0` | 金额（元） |
| `deposit` | `deposit REAL NOT NULL DEFAULT 0` | 押金金额（元） |
| `biz_date` | `biz_date TEXT NOT NULL DEFAULT ''` | 营业日期 |
| `shift_name` | `shift_name TEXT NOT NULL DEFAULT ''` | 当前营业班次 |
| `operator_id` | `operator_id TEXT NOT NULL DEFAULT ''` | 操作人用户ID |
| `operator_name` | `operator_name TEXT NOT NULL DEFAULT ''` | 操作人姓名 |
| `operator_role` | `operator_role TEXT NOT NULL DEFAULT ''` | 操作人角色 |
| `created_at` | `created_at TEXT NOT NULL` | 创建时间 |
| `payload_json` | `payload_json TEXT NOT NULL DEFAULT '{}'` | 事件扩展数据JSON |

### `finance_business_operations`

财务业务操作幂等记录，防止同一业务请求重复入账。

| 字段 | SQLite 定义 | 说明 |
|---|---|---|
| `operation_id` | `operation_id TEXT PRIMARY KEY` | 业务操作唯一ID |
| `idempotency_key` | `idempotency_key TEXT NOT NULL UNIQUE` | 幂等键（唯一） |
| `operation_type` | `operation_type TEXT NOT NULL` | 业务操作类型 |
| `ledger_id` | `ledger_id TEXT NOT NULL` | 关联财务流水ID |
| `room_id` | `room_id TEXT NOT NULL DEFAULT ''` | 房间ID |
| `operator_id` | `operator_id TEXT NOT NULL` | 操作人用户ID |
| `operator_name` | `operator_name TEXT NOT NULL` | 操作人姓名 |
| `operator_role` | `operator_role TEXT NOT NULL` | 操作人角色 |
| `created_at` | `created_at TEXT NOT NULL` | 创建时间 |
| `result_json` | `result_json TEXT NOT NULL DEFAULT '{}'` | 操作结果JSON |

### `inventory_audit_events`

外设库存变化、报损、维修等库存审计事件。

| 字段 | SQLite 定义 | 说明 |
|---|---|---|
| `event_id` | `event_id TEXT PRIMARY KEY` | 事件唯一标识 |
| `event_kind` | `event_kind TEXT NOT NULL` | 事件类型 |
| `peripheral_name` | `peripheral_name TEXT NOT NULL DEFAULT ''` | 该表对应业务数据字段，具体取值由调用此表的业务接口维护。 |
| `quantity` | `quantity INTEGER NOT NULL DEFAULT 0` | 该表对应业务数据字段，具体取值由调用此表的业务接口维护。 |
| `amount` | `amount REAL NOT NULL DEFAULT 0` | 金额（元） |
| `operator_id` | `operator_id TEXT NOT NULL DEFAULT ''` | 操作人用户ID |
| `operator_name` | `operator_name TEXT NOT NULL DEFAULT ''` | 操作人姓名 |
| `operator_role` | `operator_role TEXT NOT NULL DEFAULT ''` | 操作人角色 |
| `event_time` | `event_time TEXT NOT NULL` | 事件发生时间 |
| `business_date` | `business_date TEXT NOT NULL DEFAULT ''` | 当前班次营业日期 |
| `shift_name` | `shift_name TEXT NOT NULL DEFAULT ''` | 当前营业班次 |
| `payload_json` | `payload_json TEXT NOT NULL DEFAULT '{}'` | 事件扩展数据JSON |

### `ledger_attribution_adjustments`

财务流水营业日期、班次及收款归属调整记录。

| 字段 | SQLite 定义 | 说明 |
|---|---|---|
| `adjustment_id` | `adjustment_id TEXT PRIMARY KEY` | 归属调整记录ID |
| `ledger_id` | `ledger_id TEXT NOT NULL` | 关联财务流水ID |
| `room_id` | `room_id TEXT NOT NULL DEFAULT ''` | 房间ID |
| `guest_name` | `guest_name TEXT NOT NULL DEFAULT ''` | 客人姓名 |
| `old_biz_date` | `old_biz_date TEXT NOT NULL` | 调整前营业日期 |
| `old_shift` | `old_shift TEXT NOT NULL` | 调整前班次 |
| `new_biz_date` | `new_biz_date TEXT NOT NULL` | 调整后营业日期 |
| `new_shift` | `new_shift TEXT NOT NULL` | 调整后班次 |
| `old_receipt_biz_date` | `old_receipt_biz_date TEXT NOT NULL DEFAULT ''` | 调整前收款归属日期 |
| `old_receipt_shift` | `old_receipt_shift TEXT NOT NULL DEFAULT ''` | 调整前收款归属班次 |
| `new_receipt_biz_date` | `new_receipt_biz_date TEXT NOT NULL` | 调整后收款归属日期 |
| `new_receipt_shift` | `new_receipt_shift TEXT NOT NULL` | 调整后收款归属班次 |
| `fee` | `fee REAL NOT NULL DEFAULT 0` | 实收/应收金额（元） |
| `deposit` | `deposit REAL NOT NULL DEFAULT 0` | 押金金额（元） |
| `reason` | `reason TEXT NOT NULL` | 调整原因 |
| `operator_id` | `operator_id TEXT NOT NULL` | 操作人用户ID |
| `operator_name` | `operator_name TEXT NOT NULL` | 操作人姓名 |
| `created_at` | `created_at TEXT NOT NULL` | 创建时间 |

### `ledger_attribution_authorizations`

允许调整指定财务流水归属的一次性授权凭证。

| 字段 | SQLite 定义 | 说明 |
|---|---|---|
| `ledger_id` | `ledger_id TEXT NOT NULL` | 关联财务流水ID |
| `authorization_token` | `authorization_token TEXT NOT NULL UNIQUE` | 一次性授权令牌 |

### `ledger_records`

酒店核心收款/退款/押金财务流水。

| 字段 | SQLite 定义 | 说明 |
|---|---|---|
| `id` | `id TEXT PRIMARY KEY` | 记录唯一标识 |
| `biz_date` | `biz_date TEXT NOT NULL` | 营业日期 |
| `biz_time` | `biz_time TEXT NOT NULL` | 业务发生时间 |
| `shift` | `shift TEXT NOT NULL` | 营业班次 |
| `room_id` | `room_id TEXT NOT NULL` | 房间ID |
| `guest_name` | `guest_name TEXT NOT NULL` | 客人姓名 |
| `id_card` | `id_card TEXT NOT NULL` | 客人身份证号码 |
| `pay_mode` | `pay_mode TEXT NOT NULL CHECK(pay_mode IN ('offline', 'online'))` | 支付模式（线下/线上） |
| `channel` | `channel TEXT NOT NULL` | 收款渠道 |
| `biz_type` | `biz_type TEXT NOT NULL` | 业务类型 |
| `description` | `description TEXT NOT NULL` | 流水摘要/说明 |
| `std_fee` | `std_fee REAL NOT NULL DEFAULT 0` | 标准金额（元） |
| `fee` | `fee REAL NOT NULL DEFAULT 0` | 实收/应收金额（元） |
| `deposit` | `deposit REAL NOT NULL DEFAULT 0` | 押金金额（元） |
| `cashier` | `cashier TEXT NOT NULL` | 收银员 |
| `audit_status` | `audit_status TEXT NOT NULL DEFAULT 'pending'` | 审核状态 |
| `locked` | `locked INTEGER NOT NULL DEFAULT 0` | 流水锁定标记 |
| `receipt_biz_date` | `receipt_biz_date TEXT NOT NULL DEFAULT ''` | 收款归属营业日期 |
| `receipt_shift` | `receipt_shift TEXT NOT NULL DEFAULT ''` | 收款归属班次 |
| `admin_adjustment_token` | `admin_adjustment_token TEXT NOT NULL DEFAULT ''` | 管理员调整授权令牌 |
| `phone` | `phone TEXT NOT NULL DEFAULT ''` | 联系电话 |
| `ota_platform` | `ota_platform TEXT NOT NULL DEFAULT ''` | OTA平台来源；仅平台订单入住/关联退款流水填写。 |
| `ota_order_no` | `ota_order_no TEXT NOT NULL DEFAULT ''` | OTA平台订单号。 |
| `ota_room_unit_id` | `ota_room_unit_id TEXT NOT NULL DEFAULT ''` | 对应 `online_order_rooms.id`；每个已办理入住的房间单元最多关联一条入住财务流水。 |

### `login_attempts`

登录失败次数、限流窗口和临时锁定状态。

| 字段 | SQLite 定义 | 说明 |
|---|---|---|
| `bucket_key` | `bucket_key TEXT PRIMARY KEY` | 登录限流分组键 |
| `window_started_at` | `window_started_at INTEGER NOT NULL` | 限流窗口开始时间戳 |
| `attempts` | `attempts INTEGER NOT NULL DEFAULT 0` | 窗口内失败次数 |
| `locked_until` | `locked_until INTEGER NOT NULL DEFAULT 0` | 锁定截止时间戳 |

### `online_orders`

美团、携程等 OTA 平台订单及分房核销进度。

| 字段 | SQLite 定义 | 说明 |
|---|---|---|
| `order_no` | `order_no TEXT PRIMARY KEY` | 平台订单号（主键） |
| `platform` | `platform TEXT NOT NULL` | 订单来源平台 |
| `status` | `status INTEGER NOT NULL DEFAULT 0` | 平台订单状态码（见美团订单说明） |
| `guest_name` | `guest_name TEXT NOT NULL` | 客人姓名 |
| `id_card` | `id_card TEXT NOT NULL` | 客人身份证号码 |
| `phone` | `phone TEXT NOT NULL` | 联系电话 |
| `room_type_hint` | `room_type_hint TEXT NOT NULL DEFAULT ''` | 平台房型名称 |
| `days` | `days INTEGER NOT NULL DEFAULT 1` | 入住晚数 |
| `bottom_price` | `bottom_price REAL NOT NULL DEFAULT 0` | 平台结算底价（元） |
| `used` | `used INTEGER NOT NULL DEFAULT 0` | 整单核销完成标记 |
| `used_room` | `used_room TEXT NOT NULL DEFAULT ''` | 已核销房号记录 |
| `reserved_room` | `reserved_room TEXT NOT NULL DEFAULT ''` | 指定预留房号 |
| `booked_rooms` | `booked_rooms INTEGER NOT NULL DEFAULT 1` | 订单预订间数 |
| `booked_rooms_2` | `booked_rooms_2 INTEGER NOT NULL DEFAULT 0` | 历史兼容间数字段 |
| `redeemed_rooms` | `redeemed_rooms INTEGER NOT NULL DEFAULT 0 CHECK(redeemed_rooms >= 0)` | 已核销间数 |
| `platform_stay_range` | `platform_stay_range TEXT NOT NULL DEFAULT ''` | 平台入住/离店日期范围 |
| `actual_stay_range` | `actual_stay_range TEXT NOT NULL DEFAULT ''` | PMS实际入住/离店日期范围 |
| `created_at` | `created_at TEXT NOT NULL` | 创建时间 |
| `updated_at` | `updated_at TEXT NOT NULL DEFAULT ''` | 最后更新时间 |

### `payment_channels`

线下/线上收款渠道配置。

| 字段 | SQLite 定义 | 说明 |
|---|---|---|
| `id` | `id TEXT PRIMARY KEY` | 记录唯一标识 |
| `channel_type` | `channel_type TEXT NOT NULL CHECK(channel_type IN ('offline', 'online'))` | 渠道类型（offline/online） |
| `name` | `name TEXT NOT NULL` | 名称/用户名/设备名称 |
| `enabled` | `enabled INTEGER NOT NULL DEFAULT 1` | 启用标记 |
| `sort_order` | `sort_order INTEGER NOT NULL DEFAULT 0` | 显示排序 |

### `peripheral_categories`

外设分类字典。

| 字段 | SQLite 定义 | 说明 |
|---|---|---|
| `id` | `id INTEGER PRIMARY KEY AUTOINCREMENT` | 记录唯一标识 |
| `name` | `name TEXT UNIQUE NOT NULL` | 名称/用户名/设备名称 |
| `sort_order` | `sort_order INTEGER NOT NULL DEFAULT 0` | 显示排序 |

### `peripheral_incidents`

外设报损、维修、返厂等售后事件。

| 字段 | SQLite 定义 | 说明 |
|---|---|---|
| `id` | `id TEXT PRIMARY KEY` | 记录唯一标识 |
| `incident_type` | `incident_type TEXT NOT NULL CHECK(incident_type IN ('damage', 'repair'))` | 事件类型（damage/repair） |
| `peri_id` | `peri_id TEXT NOT NULL` | 外设档案ID |
| `peri_name` | `peri_name TEXT NOT NULL` | 外设名称 |
| `qty` | `qty INTEGER NOT NULL DEFAULT 1` | 数量 |
| `source_label` | `source_label TEXT NOT NULL DEFAULT ''` | 报损来源说明 |
| `guest_name` | `guest_name TEXT NOT NULL DEFAULT ''` | 客人姓名 |
| `fault` | `fault TEXT NOT NULL DEFAULT ''` | 故障/报损描述 |
| `contact` | `contact TEXT NOT NULL DEFAULT ''` | 售后联系人 |
| `address` | `address TEXT NOT NULL DEFAULT ''` | 售后地址 |
| `status` | `status TEXT NOT NULL DEFAULT 'pending'` | 平台订单状态码（见美团订单说明） |
| `handle_note` | `handle_note TEXT NOT NULL DEFAULT ''` | 处理备注 |
| `created_time` | `created_time TEXT NOT NULL` | 事件创建时间 |
| `operator` | `operator TEXT NOT NULL` | 操作人 |

### `peripheral_logs`

外设借还及库存增减操作流水。

| 字段 | SQLite 定义 | 说明 |
|---|---|---|
| `id` | `id TEXT PRIMARY KEY` | 记录唯一标识 |
| `log_type` | `log_type TEXT NOT NULL CHECK(log_type IN ('borrow', 'stock'))` | 流水类型（borrow/stock） |
| `log_time` | `log_time TEXT NOT NULL` | 流水时间 |
| `target_type` | `target_type TEXT NOT NULL DEFAULT ''` | 借用对象类型 |
| `target_no` | `target_no TEXT NOT NULL DEFAULT ''` | 借用对象编号 |
| `guest_name` | `guest_name TEXT NOT NULL DEFAULT ''` | 客人姓名 |
| `peri_name` | `peri_name TEXT NOT NULL` | 外设名称 |
| `action` | `action TEXT NOT NULL` | 操作动作 |
| `qty` | `qty INTEGER NOT NULL DEFAULT 0` | 数量 |
| `total_after` | `total_after INTEGER NOT NULL DEFAULT 0` | 操作后库存总量 |
| `amount` | `amount REAL NOT NULL DEFAULT 0` | 金额（元） |
| `operator` | `operator TEXT NOT NULL` | 操作人 |
| `peri_id` | `peri_id TEXT NOT NULL DEFAULT ''` | 外设档案ID |
| `peri_img_snapshot` | `peri_img_snapshot TEXT NOT NULL DEFAULT ''` | 操作时外设图片快照 |

### `peripherals`

外设设备档案和总量、可借、维修、报损库存数量。

| 字段 | SQLite 定义 | 说明 |
|---|---|---|
| `id` | `id TEXT PRIMARY KEY` | 记录唯一标识 |
| `name` | `name TEXT NOT NULL` | 名称/用户名/设备名称 |
| `category` | `category TEXT NOT NULL` | 外设分类 |
| `img_data` | `img_data TEXT NOT NULL DEFAULT ''` | 外设图片数据 |
| `rent_fee` | `rent_fee REAL NOT NULL DEFAULT 5` | 租赁费用（元） |
| `total` | `total INTEGER NOT NULL DEFAULT 1` | 库存总量 |
| `available` | `available INTEGER NOT NULL DEFAULT 1` | 可借数量 |
| `repair` | `repair INTEGER NOT NULL DEFAULT 0` | 维修中数量 |
| `damaged` | `damaged INTEGER NOT NULL DEFAULT 0` | 报损数量 |
| `active` | `active INTEGER NOT NULL DEFAULT 1` | 档案启用标记 |
| `updated_at` | `updated_at TEXT NOT NULL` | 最后更新时间 |

### `pms_active_shift`

当前服务端营业班次状态，单行记录。

| 字段 | SQLite 定义 | 说明 |
|---|---|---|
| `id` | `id INTEGER PRIMARY KEY CHECK(id = 1)` | 记录唯一标识 |
| `shift_name` | `shift_name TEXT NOT NULL CHECK(shift_name IN ('白班','夜班'))` | 当前营业班次 |
| `business_date` | `business_date TEXT NOT NULL` | 当前班次营业日期 |
| `opened_by` | `opened_by TEXT NOT NULL` | 开启班次用户ID |
| `opened_by_name` | `opened_by_name TEXT NOT NULL` | 开启班次用户姓名 |
| `opened_at` | `opened_at TEXT NOT NULL` | 班次开启时间 |

### `rooms`

酒店房间档案、房价、房态、电脑配置和当前入住信息。

| 字段 | SQLite 定义 | 说明 |
|---|---|---|
| `id` | `id TEXT PRIMARY KEY` | 记录唯一标识 |
| `room_no` | `room_no TEXT NOT NULL UNIQUE` | 房间号 |
| `type` | `type TEXT NOT NULL` | 房型 |
| `today_day_price` | `today_day_price REAL NOT NULL DEFAULT 228` | 当日全天房价 |
| `max_check_in_days` | `max_check_in_days INTEGER NOT NULL DEFAULT 1` | 允许办理的最大入住天数 |
| `today_hour_price` | `today_hour_price REAL NOT NULL DEFAULT 88` | 当日钟点房价 |
| `default_day_price` | `default_day_price REAL NOT NULL DEFAULT 228` | 默认全天房价 |
| `default_hour_price` | `default_hour_price REAL NOT NULL DEFAULT 88` | 默认钟点房价 |
| `ota_bottom_ref` | `ota_bottom_ref REAL NOT NULL DEFAULT 198` | OTA底价参考值 |
| `status` | `status TEXT NOT NULL DEFAULT 'free' CHECK(status IN ('free', 'reserved', 'occupied', 'cleaning'))` | 平台订单状态码（见美团订单说明） |
| `pc_cpu` | `pc_cpu TEXT NOT NULL DEFAULT ''` | 电脑CPU配置 |
| `pc_gpu` | `pc_gpu TEXT NOT NULL DEFAULT ''` | 电脑显卡配置 |
| `pc_monitor` | `pc_monitor TEXT NOT NULL DEFAULT ''` | 显示器配置 |
| `pc_ram` | `pc_ram TEXT NOT NULL DEFAULT ''` | 内存配置 |
| `stay_json` | `stay_json TEXT` | 当前入住信息JSON |
| `updated_at` | `updated_at TEXT NOT NULL` | 最后更新时间 |

### `stay_time_corrections`

入住时间及退房时间人工修正审计记录。

| 字段 | SQLite 定义 | 说明 |
|---|---|---|
| `correction_id` | `correction_id TEXT PRIMARY KEY` | 时间修正记录ID |
| `room_id` | `room_id TEXT NOT NULL` | 房间ID |
| `guest_name` | `guest_name TEXT NOT NULL` | 客人姓名 |
| `old_checkin_time` | `old_checkin_time TEXT NOT NULL` | 原入住时间 |
| `old_checkout_time` | `old_checkout_time TEXT NOT NULL` | 原退房时间 |
| `new_checkout_time` | `new_checkout_time TEXT NOT NULL` | 修正后退房时间 |
| `reason` | `reason TEXT NOT NULL` | 调整原因 |
| `operator_id` | `operator_id TEXT NOT NULL` | 操作人用户ID |
| `operator_name` | `operator_name TEXT NOT NULL` | 操作人姓名 |
| `created_at` | `created_at TEXT NOT NULL` | 创建时间 |

### `sync_lock`

跨请求同步互斥锁状态。

| 字段 | SQLite 定义 | 说明 |
|---|---|---|
| `id` | `id INTEGER PRIMARY KEY CHECK (id = 1)` | 记录唯一标识 |
| `lock_token` | `lock_token TEXT NOT NULL DEFAULT ''` | 锁持有者令牌 |
| `expires_at` | `expires_at INTEGER NOT NULL DEFAULT 0` | 过期时间/会话有效期 |

### `system_config`

PMS系统级键值配置及同步版本。

| 字段 | SQLite 定义 | 说明 |
|---|---|---|
| `cfg_key` | `cfg_key TEXT PRIMARY KEY` | 配置键 |
| `cfg_value` | `cfg_value TEXT NOT NULL` | 配置值（JSON或文本） |
| `updated_at` | `updated_at TEXT NOT NULL` | 最后更新时间 |

### `user_sessions`

登录会话及有效期。

| 字段 | SQLite 定义 | 说明 |
|---|---|---|
| `token` | `token TEXT PRIMARY KEY` | 会话令牌 |
| `user_id` | `user_id TEXT NOT NULL` | 关联用户ID |
| `expires_at` | `expires_at INTEGER NOT NULL` | 过期时间/会话有效期 |
| `created_at` | `created_at TEXT NOT NULL` | 创建时间 |

### `users`

系统用户、角色、密码摘要和启用状态。

| 字段 | SQLite 定义 | 说明 |
|---|---|---|
| `id` | `id TEXT PRIMARY KEY` | 记录唯一标识 |
| `username` | `username TEXT UNIQUE NOT NULL` | 登录用户名 |
| `display_name` | `display_name TEXT NOT NULL` | 系统显示姓名 |
| `role` | `role TEXT NOT NULL CHECK(role IN ('admin', 'director', 'cashier'))` | 用户角色（admin/director/cashier） |
| `password_salt` | `password_salt TEXT NOT NULL` | 密码盐值 |
| `password_hash` | `password_hash TEXT NOT NULL` | 密码哈希摘要 |
| `enabled` | `enabled INTEGER NOT NULL DEFAULT 1` | 启用标记 |
| `created_at` | `created_at TEXT NOT NULL` | 创建时间 |

## 重要业务约定

- `online_orders.order_no` 是平台订单号主键；同一订单再次同步时更新同一行，不会按订单状态重复新增。
- `online_orders.booked_rooms` 表示预订间数，`redeemed_rooms` 表示已经在 PMS 核销的间数；剩余可核销间数为两者之差。
- `online_orders.status` 的美团状态码：`0` 已接单待入住；`1` 已取消；`2` 已入住/已消费；`3` 新订单未接单；`4` 未识别状态（禁止核销）。携程或其他平台若接入不同状态字典，应在对应同步接口中单独映射，不能直接套用美团状态码。
- `online_orders.bottom_price` 存储人民币元；美团原始价格字段以分为单位，同步时除以 100。
- `schema.sql` 是初始化结构快照，不是自动迁移脚本；不要在已有生产数据库上直接重复执行建表语句。


### `online_orders`

OTA平台订单主表。平台状态由美团/携程同步更新；PMS入住数量及入住单元只由PMS业务接口维护。

| 字段 | SQLite 定义 | 说明 |
|---|---|---|
| `platform_status` | `TEXT NOT NULL DEFAULT 'unknown'` | 规范化平台状态：new、accepted、checked_in、cancelled、refunded、unknown。 |
| `platform_status_raw` | `TEXT NOT NULL DEFAULT ''` | 平台原始状态字段组合，供核对映射。 |
| `platform_raw_json` | `TEXT NOT NULL DEFAULT '{}'` | 最近一次同步的原始订单JSON。 |
| `booked_rooms` | `INTEGER NOT NULL DEFAULT 1` | 平台预订间数。 |
| `redeemed_rooms` | `INTEGER NOT NULL DEFAULT 0` | PMS已登记入住的房间单元数，包含已退房单元。 |
| `used_room` | `TEXT NOT NULL DEFAULT ''` | 历史兼容字段；新逻辑以逐房单元表为准。 |

旧字段 `status` 暂时保留为兼容字段，不再作为 PMS 入住状态使用。

### `online_order_rooms`

每个 OTA 预订房间对应一条 PMS 房间入住单元记录。入住数量按已办理入住的单元汇总；换房不增加数量，退房将单元状态改为 `checked_out`，不回退已办理数量。

| 字段 | SQLite 定义 | 说明 |
|---|---|---|
| `id` | `TEXT PRIMARY KEY` | 房间单元唯一ID。 |
| `order_no` | `TEXT NOT NULL` | OTA订单号。 |
| `slot_no` | `INTEGER NOT NULL` | 订单内房间序号。 |
| `checkin_status` | `TEXT NOT NULL` | pending、checked_in、checked_out。 |
| `room_no` | `TEXT NOT NULL DEFAULT ''` | 当前/最后关联房号。 |
| `checkin_time` | `TEXT NOT NULL DEFAULT ''` | PMS实际办理入住时间。 |
| `checkout_time` | `TEXT NOT NULL DEFAULT ''` | PMS实际退房时间。 |
| `checkin_operation_id` | `TEXT NOT NULL DEFAULT ''` | 入住业务幂等标识。 |
| `checkout_operation_id` | `TEXT NOT NULL DEFAULT ''` | 退房业务幂等标识。 |

### `online_order_room_history`

逐房入住单元历史表，追加记录 checkin、room_swap、checkout 事件，保留换房前后的房号，不改变已登记数量。
