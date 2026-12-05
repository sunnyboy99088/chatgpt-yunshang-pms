const ALLOWED_ORIGINS = new Set([
  "https://ebooking.ctrip.com",
  "https://chatgpt-yunshang-pms.pages.dev",
]);

function cors(request) {
  const origin = request.headers.get("Origin") || "";
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Ctrip-Sync-Key",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}
function reply(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...headers } });
}
function nowBeijing() {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone:"Asia/Shanghai", year:"numeric", month:"2-digit", day:"2-digit", hour:"2-digit", minute:"2-digit", second:"2-digit", hourCycle:"h23" }).formatToParts(new Date());
  const v = Object.fromEntries(p.map(x => [x.type,x.value]));
  return `${v.year}-${v.month}-${v.day} ${v.hour}:${v.minute}:${v.second}`;
}
function dateOnly(v) {
  if (v == null || v === "") return "";
  if (typeof v === "number" || /^\d{10,13}$/.test(String(v))) {
    const n = Number(v); const d = new Date(n < 1e12 ? n * 1000 : n);
    if (!Number.isFinite(d.getTime())) return "";
    return new Intl.DateTimeFormat("en-CA", { timeZone:"Asia/Shanghai", year:"numeric", month:"2-digit", day:"2-digit" }).format(d);
  }
  const s = String(v).trim();
  const m = s.match(/(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/);
  return m ? `${m[1]}-${m[2].padStart(2,"0")}-${m[3].padStart(2,"0")}` : "";
}
function nights(arrival, departure, fallback) {
  if (arrival && departure) {
    const a = Date.parse(`${arrival}T00:00:00+08:00`), b = Date.parse(`${departure}T00:00:00+08:00`);
    if (Number.isFinite(a) && Number.isFinite(b) && b > a) return Math.min(90, Math.max(1, Math.round((b-a)/86400000)));
  }
  return Math.min(90, Math.max(1, parseInt(fallback,10) || 1));
}
function normalize(raw, now) {
  const orderNo = String(raw?.orderId ?? raw?.orderNo ?? raw?.order_no ?? "").trim();
  if (!orderNo) return null;
  const orderType = String(raw?.orderType ?? raw?.orderTypeCode ?? "").trim().toUpperCase();
  const statusType = String(raw?.orderStatusType ?? "").trim().toLowerCase();
  const statusDesc = String(raw?.orderStatusDesc ?? "").trim();
  const orderTypeDesc = String(raw?.orderTypeDesc ?? "").trim();
  const statusText = `${statusType} ${statusDesc} ${orderTypeDesc}`;
  // 携程状态必须联合判断类型与描述，不能单独依赖 orderStatus 数字。
  // CheckIn +「已入住」或「已过离店日期」均属于入住类平台订单；
  // 「已过离店日期」通常是前台未及时在携程后台确认入住，不是取消。
  const configuredStatus = String(raw?._configuredStatus || "").trim().toLowerCase();
  const canceled =
    configuredStatus === "cancelled" || statusType === "canceled" ||
    /已取消|取消\s*[-—]?\s*过时|作废|cancel(?:ed|led)?/i.test(statusDesc) ||
    (orderType === "C" && /取消|cancel/i.test(orderTypeDesc));
  const checkedIn =
    !canceled && (configuredStatus === "checked_in" ||
    /已入住|已过离店日期/.test(statusDesc) &&
    (!statusType || statusType === "checkin"));
  const accepted =
    !canceled && !checkedIn && (configuredStatus === "accepted" ||
    /已确认|待入住|已接单|确认成功|accepted/i.test(statusText));
  const arrival = dateOnly(raw?.arrival ?? raw?.checkInDate);
  const departure = dateOnly(raw?.departure ?? raw?.checkOutDate);
  const quantity = Math.min(100, Math.max(1, parseInt(raw?.quantity ?? raw?.roomQuantity ?? 1,10) || 1));
  const dailyCost = Array.isArray(raw?.orderRoomPrices)
    ? raw.orderRoomPrices.reduce((sum, item) => {
        const value = Number(item?.costPrice);
        const rooms = Math.max(1, parseInt(item?.quantity ?? 1, 10) || 1);
        return sum + (Number.isFinite(value) && value > 0 ? value * rooms : 0);
      }, 0)
    : 0;
  // 携程酒店预计收入必须取底价字段；amount/totalPrice/每日price是客人侧价格，禁止作为酒店收入。
  const costCandidates = [
    raw?._detailVerified === true ? raw?.totalCostPrice : undefined,
    raw?.totalCost,
    raw?.orderRateInfo?.costRateInfo?.finalTotal,
    dailyCost > 0 ? dailyCost : undefined,
    raw?.preTaxCost,
    raw?.bottom_price,
    raw?.bottomPrice
  ];
  const costValue = costCandidates.find(value => value != null && value !== "" && Number.isFinite(Number(value)) && Number(value) >= 0);
  const cost = costValue == null ? 0 : Number(costValue);
  return {
    order_no: orderNo, platform: "携程", status: canceled ? 1 : (checkedIn ? 2 : (accepted ? 0 : 4)),
    platform_status: canceled ? "cancelled" : (checkedIn ? "checked_in" : (accepted ? "accepted" : "unknown")),
    platform_status_raw: [raw?.orderStatus,raw?.orderStatusType,raw?.orderStatusDesc,raw?.orderType,raw?.orderTypeDesc].map(v=>v==null?"":String(v)).join("|"),
    platform_raw_json: JSON.stringify(raw),
    guest_name: String(raw?.clientName ?? raw?.guestName ?? raw?.guest_name ?? "").trim(),
    id_card: "", phone: "",
    room_type_hint: String(raw?.roomName ?? raw?.roomTypeName ?? raw?.room_type_hint ?? "").trim(),
    days: nights(arrival, departure, raw?.liveDays),
    bottom_price: Number.isFinite(cost) ? Math.max(0, cost) : 0,
    booked_rooms: quantity, redeemed_rooms: 0,
    platform_stay_range: arrival && departure ? `${arrival}~${departure}` : arrival || departure,
    created_at: now, updated_at: now,
  };
}
export async function onRequestOptions({ request }) {
  return new Response(null, { status:204, headers:cors(request) });
}
export async function onRequestPost({ request, env }) {
  const headers = cors(request);
  try {
    const expected = String(env?.CTRIP_SYNC_KEY || "");
    const supplied = String(request.headers.get("X-Ctrip-Sync-Key") || "");
    if (!expected || supplied.length < 6 || supplied !== expected) return reply({ok:false,error:"携程同步授权失败"},401,headers);
    const db = env?.DB;
    if (!db) return reply({ok:false,error:"D1绑定DB不存在"},500,headers);
    const body = await request.json();
    const source = Array.isArray(body?.orderList) ? body.orderList
      : Array.isArray(body?.data?.orderList) ? body.data.orderList
      : Array.isArray(body?.orders) ? body.orders : [];
    const rawList = source;
    const now = nowBeijing();
    const rows = rawList.map(x => normalize(x,now)).filter(Boolean);
    if (!rows.length) return reply({ok:true,syncedCount:0,receivedCount:source.length,warning:source.length ? "第一页未解析出有效订单" : ""},200,headers);
    const sql = `INSERT INTO online_orders(
      order_no,platform,status,guest_name,id_card,phone,room_type_hint,days,bottom_price,
      used,used_room,reserved_room,booked_rooms,booked_rooms_2,redeemed_rooms,
      platform_stay_range,actual_stay_range,created_at,updated_at,platform_status,platform_status_raw,platform_raw_json
    ) VALUES(?1,'携程',?2,?3,'','',?4,?5,?6,0,'','',?7,0,0,?8,'',?9,?9,?10,?11,?12)
    ON CONFLICT(order_no) DO UPDATE SET
      status=CASE WHEN online_orders.platform_status IN ('cancelled','refunded') THEN 1 WHEN excluded.platform_status='unknown' THEN online_orders.status WHEN online_orders.platform_status='checked_in' AND excluded.platform_status='accepted' THEN 2 WHEN excluded.platform_status='checked_in' THEN 2 ELSE excluded.status END,
      platform_status=CASE WHEN online_orders.platform_status IN ('cancelled','refunded') THEN online_orders.platform_status WHEN excluded.platform_status='unknown' THEN online_orders.platform_status WHEN online_orders.platform_status='checked_in' AND excluded.platform_status='accepted' THEN 'checked_in' ELSE excluded.platform_status END,
      platform_status_raw=CASE WHEN excluded.platform_status_raw<>'' THEN excluded.platform_status_raw ELSE online_orders.platform_status_raw END,
      platform_raw_json=CASE WHEN excluded.platform_raw_json<>'{}' THEN excluded.platform_raw_json ELSE online_orders.platform_raw_json END,
      used=online_orders.used,used_room=online_orders.used_room,reserved_room=online_orders.reserved_room,redeemed_rooms=online_orders.redeemed_rooms,
      guest_name=CASE WHEN excluded.guest_name<>'' THEN excluded.guest_name ELSE online_orders.guest_name END,
      room_type_hint=CASE WHEN excluded.room_type_hint<>'' THEN excluded.room_type_hint ELSE online_orders.room_type_hint END,
      days=excluded.days,
      bottom_price=CASE WHEN excluded.bottom_price>0 THEN excluded.bottom_price ELSE online_orders.bottom_price END,
      booked_rooms=MAX(online_orders.booked_rooms,excluded.booked_rooms,online_orders.redeemed_rooms),
      platform_stay_range=CASE WHEN excluded.platform_stay_range<>'' THEN excluded.platform_stay_range ELSE online_orders.platform_stay_range END,
      updated_at=excluded.updated_at
      WHERE
        (CASE WHEN online_orders.platform_status IN ('cancelled','refunded') THEN 1 WHEN excluded.platform_status='unknown' THEN online_orders.status WHEN online_orders.platform_status='checked_in' AND excluded.platform_status='accepted' THEN 2 WHEN excluded.platform_status='checked_in' THEN 2 ELSE excluded.status END) IS NOT online_orders.status
        OR (CASE WHEN online_orders.platform_status IN ('cancelled','refunded') THEN online_orders.platform_status WHEN excluded.platform_status='unknown' THEN online_orders.platform_status WHEN online_orders.platform_status='checked_in' AND excluded.platform_status='accepted' THEN 'checked_in' ELSE excluded.platform_status END) IS NOT online_orders.platform_status
        OR (excluded.platform_status_raw<>'' AND excluded.platform_status_raw IS NOT online_orders.platform_status_raw)
        OR (excluded.platform_raw_json<>'{}' AND excluded.platform_raw_json IS NOT online_orders.platform_raw_json)
        OR (excluded.guest_name<>'' AND excluded.guest_name IS NOT online_orders.guest_name)
        OR (excluded.room_type_hint<>'' AND excluded.room_type_hint IS NOT online_orders.room_type_hint)
        OR excluded.days IS NOT online_orders.days
        OR (excluded.bottom_price>0 AND excluded.bottom_price IS NOT online_orders.bottom_price)
        OR MAX(online_orders.booked_rooms,excluded.booked_rooms,online_orders.redeemed_rooms) IS NOT online_orders.booked_rooms
        OR (excluded.platform_stay_range<>'' AND excluded.platform_stay_range IS NOT online_orders.platform_stay_range)`;
    const statements = rows.map(x => db.prepare(sql).bind(
      x.order_no,x.status,x.guest_name,x.room_type_hint,x.days,x.bottom_price,
      String(x.booked_rooms),x.platform_stay_range,x.updated_at,x.platform_status,x.platform_status_raw,x.platform_raw_json
    ));
    // 平台同步只创建缺失的待办理房间单元，不触碰已经发生的PMS入住记录。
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
      .bind(now));
    const version = String(Date.now());
    const batchResults = await db.batch(statements);
    const changedCount = batchResults.reduce((sum, result) => sum + Number(result?.meta?.changes || 0), 0);
    if (changedCount > 0) {
      await db.prepare("INSERT INTO system_config(cfg_key,cfg_value,updated_at) VALUES('syncVersion',?1,?2) ON CONFLICT(cfg_key) DO UPDATE SET cfg_value=excluded.cfg_value,updated_at=excluded.updated_at")
        .bind(JSON.stringify(version),now).run();
    }
    return reply({ok:true,syncedCount:rows.length,changedCount,receivedCount:source.length,orderNos:rows.map(x=>x.order_no),version:changedCount>0?version:null},200,headers);
  } catch (error) {
    return reply({ok:false,error:String(error?.message || error)},500,headers);
  }
}
