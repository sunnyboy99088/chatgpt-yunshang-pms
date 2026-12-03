import { jsonResp, getAuthenticatedUser } from "../../_auth.js";

const fail = (message, status = 400) => jsonResp({ ok: false, error: message }, status);

function beijingNow() {
  const parts = new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Asia/Shanghai",
    year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
    hourCycle: "h23"
  }).format(new Date());
  return parts.replace(" ", " ");
}

export async function onRequestPost(context) {
  const user = await getAuthenticatedUser(context);
  if (!user) return fail("请先登录", 401);

  const db = context.env.DB;
  let body = {};
  try { body = await context.request.json(); } catch { return fail("请求数据格式错误"); }
  const platform = String(body?.platform || "").trim().slice(0, 80);
  if (!platform) return fail("请选择要模拟的线上平台");

  try {
    const platformRow = await db.prepare(
      "SELECT name FROM payment_channels WHERE channel_type='online' AND name=?1 AND enabled=1"
    ).bind(platform).first();
    if (!platformRow) return fail("该线上平台不存在或已停用，请刷新后重试", 409);

    const now = beijingNow();
    const prefixMap = { "美团": "MT", "携程": "XC", "抖音来客": "DY", "高德酒店": "GD" };
    const prefix = prefixMap[platform] || "OTA";
    const orderNo = `${prefix}MOCK${Date.now()}${crypto.randomUUID().replace(/-/g, "").slice(0, 5).toUpperCase()}`;
    const days = Math.random() > 0.5 ? 2 : 1;
    const bottomPrice = (platform === "携程" ? 248 : 228) * days;
    const guestName = `测试客人${Math.floor(100 + Math.random() * 900)}`;

    await db.batch([
      db.prepare(`
        INSERT INTO online_orders (
          order_no, platform, status, guest_name, id_card, phone, room_type_hint,
          days, bottom_price, used, used_room, reserved_room, booked_rooms,
          booked_rooms_2, platform_stay_range, actual_stay_range, created_at, updated_at
        ) VALUES (?1, ?2, 0, ?3, '', '', ?4, ?5, ?6, 0, '', '', 1, 0, '', '', ?7, ?7)
      `).bind(orderNo, platform, guestName, "不限房型（待收银手动选房）", days, bottomPrice, now),
      db.prepare(`INSERT INTO system_config(cfg_key,cfg_value,updated_at)
        VALUES('syncVersion',?1,?2) ON CONFLICT(cfg_key) DO UPDATE SET cfg_value=excluded.cfg_value,updated_at=excluded.updated_at`)
        .bind(JSON.stringify(String(Date.now())),now)
    ]);

    return jsonResp({ ok: true, order: {
      orderNo, platform, status: 0, guestName, idCard: "", phone: "",
      roomTypeHint: "不限房型（待收银手动选房）", days, bottomPrice,
      used: false, usedRoom: "", reservedRoom: "", bookedRooms: 1,
      bookedRooms2: 0, platformStayRange: "", actualStayRange: ""
    } });
  } catch (error) {
    console.error("simulate online order error", error);
    return fail("模拟线上订单创建失败，请稍后重试", 500);
  }
}
