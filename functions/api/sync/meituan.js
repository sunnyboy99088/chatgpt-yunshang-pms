const ALLOWED_ORIGINS = new Set([
  "https://me.meituan.com",
  "https://eb.meituan.com",
  "https://yunshang-pms.pages.dev",
]);

function getCorsHeaders(request) {
  const origin = request.headers.get("Origin") || "";
  const allowOrigin = "*";
  return {
    "Access-Control-Allow-Origin": allowOrigin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Meituan-Sync-Key",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

function jsonResponse(data, status = 200, corsHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders,
    },
  });
}

function formatBeijingTime(date = new Date()) {
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const map = {};
  for (const p of parts) {
    if (p.type !== "literal") map[p.type] = p.value;
  }
  return `${map.year}-${map.month}-${map.day} ${map.hour}:${map.minute}:${map.second}`;
}

function extractDateStr(rawDate, timestampMs) {
  if (typeof rawDate === "string" && rawDate.trim()) {
    const m = rawDate.trim().match(/\d{4}-\d{2}-\d{2}/);
    if (m) return m[0];
  }
  if (Number.isFinite(Number(timestampMs)) && Number(timestampMs) > 0) {
    const parts = new Intl.DateTimeFormat("zh-CN", {
      timeZone: "Asia/Shanghai",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(new Date(Number(timestampMs)));
    const map = {};
    for (const p of parts) {
      if (p.type !== "literal") map[p.type] = p.value;
    }
    return `${map.year}-${map.month}-${map.day}`;
  }
  return "";
}

function calcDays(raw, checkInDate, checkOutDate) {
  // 多房订单的 totalRoomNightCount 是总间夜，不是单间入住晚数。
  if (checkInDate && checkOutDate) {
    const t1 = Date.parse(`${checkInDate}T00:00:00+08:00`);
    const t2 = Date.parse(`${checkOutDate}T00:00:00+08:00`);
    if (Number.isFinite(t1) && Number.isFinite(t2) && t2 > t1) {
      return Math.max(1, Math.round((t2 - t1) / 86400000));
    }
  }
  return Math.max(1, parseInt(raw?.days ?? raw?.nights ?? 1, 10) || 1);
}

function mapRawStatusToCode(rawStatus, rawLabel, rawCheckInStatus, rawAppointmentStatus, raw = {}) {
  const s = String(rawStatus ?? "").trim().toUpperCase();
  const label = String(rawLabel || "").trim();
  const checkInStatus = String(rawCheckInStatus ?? "").trim();
  const appointmentStatus = String(rawAppointmentStatus ?? "").trim();

  const configured = String(raw?._configuredStatus || "").trim().toLowerCase();
  if (configured === "cancelled") return 1;
  if (configured === "checked_in") return 2;
  if (configured === "accepted") return 0;
  if (configured === "new") return 3;

  // online_orders.status：0=已接单待入住；1=已取消；2=已入住/已消费；
  // 3=新订单未接单；4=接口状态未知（保守禁止核销）。
  if (
    s === "CANCELED" || s === "CANCELLED" || s === "REFUNDED" ||
    appointmentStatus === "1070" || checkInStatus === "8" ||
    label.includes("取消") || label.includes("退款")
  ) return 1;

  if (
    s === "CONSUMED" || s === "CHECKED_IN" || s === "CHECKIN" ||
    checkInStatus === "4" || appointmentStatus === "1110" ||
    label.includes("已入住") || label.includes("已入住房") || label.includes("已消费")
  ) return 2;

  // ACCEPTED / appointmentStatus=1050 / checkInStatus=2 是明确的已接单信号，
  // 优先级必须高于 orderDisplayLabel="新订"；美团已接单订单仍可能保留“新订”展示标签。
  if (
    s === "ACCEPTED" || appointmentStatus === "1050" || checkInStatus === "2"
  ) return 0;

  if (
    s === "NEW_ORDER" || appointmentStatus === "1020" || checkInStatus === "1" ||
    label.includes("新订") || label.includes("待接单") || label.includes("未接单")
  ) return 3;

  // 不认识的状态不能误当成可核销订单。
  return 4;
}

function extractGuestName(raw) {
  if (Array.isArray(raw?.guests) && raw.guests.length > 0) {
    const names = raw.guests.map((g) => String(g?.name || "").trim()).filter(Boolean);
    if (names.length > 0) return names.join("、");
  }
  if (Array.isArray(raw?.contacts) && raw.contacts.length > 0) {
    const names = raw.contacts.map((c) => String(c?.name || "").trim()).filter(Boolean);
    if (names.length > 0) return names.join("、");
  }
  return String(raw?.guest_name ?? raw?.guestName ?? raw?.bookerName ?? raw?.contactName ?? "").trim();
}

function normalizeToOnlineOrder(raw, nowStr) {
  const orderNo = String(raw?.order_no ?? raw?.orderNo ?? raw?.orderId ?? "").trim();
  if (!orderNo) return null;

  const guestName = extractGuestName(raw);
  const idCard = String(
    raw?.id_card ?? raw?.idCard ?? raw?.certNo ?? raw?.identityCard ?? raw?.guests?.[0]?.identity ?? ""
  )
    .trim()
    .toUpperCase();
  const phone = String(
    raw?.phone ?? raw?.guest_phone ?? raw?.guestPhone ?? raw?.mobile ?? raw?.guests?.[0]?.phone ?? ""
  ).trim();

  const bookedRooms = Math.max(
    1,
    parseInt(raw?.booked_rooms ?? raw?.bookedRooms ?? raw?.roomCount ?? raw?.rooms ?? 1, 10) || 1
  );
  // booked_rooms_2 是历史兼容字段，不再作为正式核销数。

  const checkInDate = extractDateStr(raw?.checkInDateString, raw?.checkInDate);
  const checkOutDate = extractDateStr(raw?.checkOutDateString, raw?.checkOutDate);
  const platformStayRange =
    String(raw?.platform_stay_range || "").trim() ||
    (checkInDate && checkOutDate ? `${checkInDate}~${checkOutDate}` : checkInDate || checkOutDate || "");

  const days = calcDays(raw, checkInDate, checkOutDate);

  let bottomPrice = 0;
  if (raw?.bottom_price !== undefined || raw?.bottomPrice !== undefined) {
    bottomPrice = Number(raw?.bottom_price ?? raw?.bottomPrice) || 0;
  } else {
    const fen = Number(raw?.realFloorPrice ?? raw?.floorPrice ?? raw?.price ?? raw?.settleAmount ?? raw?.amount ?? 0) || 0;
    bottomPrice = Math.round(fen) / 100;
  }

  const statusCode = mapRawStatusToCode(raw?.status, raw?.orderDisplayLabel, raw?.checkInStatus, raw?.appointmentStatus, raw);
  const rawStatusText=[raw?.status,raw?.appointmentStatus,raw?.checkInStatus,raw?.orderDisplayLabel].map(v=>v==null?"":String(v)).join(" ").toUpperCase();
  const platformStatus = /REFUND|退款/.test(rawStatusText) ? "refunded"
    : (statusCode===1 ? "cancelled" : ({0:"accepted",2:"checked_in",3:"new",4:"unknown"})[statusCode] || "unknown");

  const usedRoom = String(raw?.used_room ?? raw?.usedRoom ?? raw?.roomNo ?? "").trim();
  // 核销数量完全属于PMS，绝不采信OTA载荷中的同名字段。
  const redeemedRooms = 0;
  const used = 0;

  return {
    order_no: orderNo,
    platform: "美团",
    status: statusCode,
    platform_status: platformStatus,
    platform_status_raw: [raw?.status,raw?.appointmentStatus,raw?.checkInStatus,raw?.orderDisplayLabel].map(v=>v==null?"":String(v)).join("|"),
    platform_raw_json: JSON.stringify(raw),
    guest_name: guestName,
    id_card: idCard,
    phone,
    room_type_hint: String(raw?.roomTypeHint ?? raw?.room_type ?? raw?.roomName ?? "").trim(),
    days,
    bottom_price: bottomPrice,
    used,
    used_room: usedRoom,
    reserved_room: "",
    booked_rooms: bookedRooms,
    booked_rooms_2: 0,
    redeemed_rooms: redeemedRooms,
    platform_stay_range: platformStayRange,
    actual_stay_range: "",
    created_at: String(raw?.created_at ?? raw?.bookingTimeString ?? raw?.aptCreatTimeString ?? nowStr),
    updated_at: nowStr,
  };
}

export async function onRequestOptions({ request }) {
  return new Response(null, {
    status: 204,
    headers: getCorsHeaders(request),
  });
}

export async function onRequestPost({ request, env }) {
  const corsHeaders = getCorsHeaders(request);

  try {
    // 如果你的 D1 绑定名不是 DB，可自动回退查找第一个 D1 绑定
    const db =
      env?.DB ||
      Object.values(env || {}).find((v) => v && typeof v.prepare === "function" && typeof v.batch === "function");

    if (!db) {
      return jsonResponse({ ok: false, error: "未找到 D1 数据库绑定（请在 Pages 绑定 DB）" }, 500, corsHeaders);
    }

    let body;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ ok: false, error: "请求体不是合法 JSON" }, 400, corsHeaders);
    }

    const key = request.headers.get("X-Meituan-Sync-Key") || "";
    const expected = env?.MEITUAN_SYNC_KEY || "";
    if (!expected || key.length < 6 || key !== expected) {
      return jsonResponse({ ok: false, error: "密钥校验失败 (401)" }, 401, corsHeaders);
    }

    // 同时兼容扩展直接发送 results，以及把美团原始响应整体发送的 data.results。
    const payload = body?.data && typeof body.data === "object" ? body.data : body;
    const rawList = Array.isArray(payload?.results)
      ? payload.results
      : Array.isArray(payload?.orders)
      ? payload.orders
      : [];

    const nowStr = formatBeijingTime(new Date());
    const rows = rawList
      .map((item) => normalizeToOnlineOrder(item, nowStr))
      .filter(Boolean);

    if (rows.length === 0) {
      return jsonResponse({ ok: true, syncedCount: 0, message: "No valid orders" }, 200, corsHeaders);
    }

    const sql = `
      INSERT INTO online_orders (
        order_no, platform, status, guest_name, id_card, phone,
        room_type_hint, days, bottom_price, used, used_room, reserved_room,
        booked_rooms, booked_rooms_2, redeemed_rooms, platform_stay_range, actual_stay_range,
        created_at, updated_at, platform_status, platform_status_raw, platform_raw_json
      ) VALUES (
        ?1, ?2, ?3, ?4, ?5, ?6,
        ?7, ?8, ?9, ?10, ?11, ?12,
        ?13, ?14, ?15, ?16, ?17,
        ?18, ?19, ?20, ?21, ?22
      )
      ON CONFLICT(order_no) DO UPDATE SET
        -- 平台状态只允许向前推进，避免旧列表/延迟响应把已接单或已入住回退。
        -- 1=已取消、2=已入住视为终态；4=未知状态不覆盖已知状态。
        status = CASE
          WHEN online_orders.platform_status IN ('cancelled','refunded') THEN 1
          WHEN excluded.platform_status = 'unknown' THEN online_orders.status
          WHEN online_orders.platform_status = 'checked_in' AND excluded.platform_status IN ('accepted','new') THEN 2
          ELSE excluded.status
        END,
        platform_status = CASE
          WHEN online_orders.platform_status IN ('cancelled','refunded') THEN online_orders.platform_status
          WHEN excluded.platform_status = 'unknown' THEN online_orders.platform_status
          WHEN online_orders.platform_status = 'checked_in' AND excluded.platform_status IN ('accepted','new') THEN 'checked_in'
          ELSE excluded.platform_status
        END,
        platform_status_raw = CASE WHEN excluded.platform_status_raw <> '' THEN excluded.platform_status_raw ELSE online_orders.platform_status_raw END,
        platform_raw_json = CASE WHEN excluded.platform_raw_json <> '{}' THEN excluded.platform_raw_json ELSE online_orders.platform_raw_json END,
        guest_name = CASE
          WHEN excluded.guest_name != '' THEN excluded.guest_name
          ELSE online_orders.guest_name
        END,
        id_card = CASE
          WHEN excluded.id_card != '' THEN excluded.id_card
          ELSE online_orders.id_card
        END,
        phone = CASE
          WHEN excluded.phone != '' THEN excluded.phone
          ELSE online_orders.phone
        END,
        room_type_hint = CASE
          WHEN excluded.room_type_hint != '' THEN excluded.room_type_hint
          ELSE online_orders.room_type_hint
        END,
        days = excluded.days,
        bottom_price = CASE
          WHEN excluded.bottom_price > 0 THEN excluded.bottom_price
          ELSE online_orders.bottom_price
        END,
        booked_rooms = MAX(online_orders.booked_rooms, excluded.booked_rooms, online_orders.redeemed_rooms),
        platform_stay_range = CASE
          WHEN excluded.platform_stay_range != '' THEN excluded.platform_stay_range
          ELSE online_orders.platform_stay_range
        END,
        updated_at = excluded.updated_at
      WHERE
        (CASE
          WHEN online_orders.platform_status IN ('cancelled','refunded') THEN 1
          WHEN excluded.platform_status = 'unknown' THEN online_orders.status
          WHEN online_orders.platform_status = 'checked_in' AND excluded.platform_status IN ('accepted','new') THEN 2
          ELSE excluded.status
        END) IS NOT online_orders.status
        OR (CASE
          WHEN online_orders.platform_status IN ('cancelled','refunded') THEN online_orders.platform_status
          WHEN excluded.platform_status = 'unknown' THEN online_orders.platform_status
          WHEN online_orders.platform_status = 'checked_in' AND excluded.platform_status IN ('accepted','new') THEN 'checked_in'
          ELSE excluded.platform_status
        END) IS NOT online_orders.platform_status
        OR (excluded.platform_status_raw <> '' AND excluded.platform_status_raw IS NOT online_orders.platform_status_raw)
        OR (excluded.platform_raw_json <> '{}' AND excluded.platform_raw_json IS NOT online_orders.platform_raw_json)
        OR (excluded.guest_name <> '' AND excluded.guest_name IS NOT online_orders.guest_name)
        OR (excluded.id_card <> '' AND excluded.id_card IS NOT online_orders.id_card)
        OR (excluded.phone <> '' AND excluded.phone IS NOT online_orders.phone)
        OR (excluded.room_type_hint <> '' AND excluded.room_type_hint IS NOT online_orders.room_type_hint)
        OR excluded.days IS NOT online_orders.days
        OR (excluded.bottom_price > 0 AND excluded.bottom_price IS NOT online_orders.bottom_price)
        OR MAX(online_orders.booked_rooms, excluded.booked_rooms, online_orders.redeemed_rooms) IS NOT online_orders.booked_rooms
        OR (excluded.platform_stay_range <> '' AND excluded.platform_stay_range IS NOT online_orders.platform_stay_range)
    `;

    const statements = rows.map((r) =>
      db.prepare(sql).bind(
        r.order_no,r.platform,r.status,r.guest_name,r.id_card,r.phone,
        r.room_type_hint,r.days,r.bottom_price,r.used,r.used_room,r.reserved_room,
        r.booked_rooms,r.booked_rooms_2,r.redeemed_rooms,r.platform_stay_range,
        r.actual_stay_range,r.created_at,r.updated_at,r.platform_status,
        r.platform_status_raw,r.platform_raw_json
      )
    );
    // 每次同步后统一补齐订单的逐房单元；同一订单同一房间序号唯一，不会重复创建。
    statements.push(db.prepare(`WITH RECURSIVE seq(n) AS (
        SELECT 1 UNION ALL SELECT n+1 FROM seq
        WHERE n < (SELECT COALESCE(MAX(booked_rooms),1) FROM online_orders)
      )
      INSERT OR IGNORE INTO online_order_rooms(
        id,order_no,slot_no,checkin_status,room_no,checkin_time,checkout_time,
        checkin_operation_id,checkout_operation_id,created_at,updated_at
      )
      SELECT 'slot:'||o.order_no||':'||seq.n,o.order_no,seq.n,'pending','','','','','',?1,?1
      FROM online_orders o CROSS JOIN seq WHERE seq.n<=MAX(1,o.booked_rooms)`)
      .bind(nowStr));

    const version = String(Date.now());
    const batchResults = await db.batch(statements);
    const changedCount = batchResults.reduce((sum, result) => sum + Number(result?.meta?.changes || 0), 0);
    if (changedCount > 0) {
      await db.prepare("INSERT INTO system_config(cfg_key,cfg_value,updated_at) VALUES('syncVersion',?1,?2) ON CONFLICT(cfg_key) DO UPDATE SET cfg_value=excluded.cfg_value,updated_at=excluded.updated_at")
        .bind(JSON.stringify(version), nowStr).run();
    }

    return jsonResponse(
      {
        ok: true,
        syncedCount: rows.length,
        changedCount,
        orderNos: rows.map((r) => r.order_no),
        version: changedCount > 0 ? version : null,
      },
      200,
      corsHeaders
    );
  } catch (err) {
    return jsonResponse(
      {
        ok: false,
        error: err && err.message ? err.message : String(err),
      },
      500,
      corsHeaders
    );
  }
}
