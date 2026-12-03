-- OTA订单独立记录已核销间数；不推断旧 booked_rooms_2 的含义，历史订单从0开始。
ALTER TABLE online_orders ADD COLUMN redeemed_rooms INTEGER NOT NULL DEFAULT 0 CHECK(redeemed_rooms >= 0);
