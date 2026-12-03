import { jsonResp, getAuthenticatedUser } from "../_auth.js";

const fail = (error, status = 400) => jsonResp({ ok: false, error }, status);

export async function onRequestGet(context) {
  const user = await getAuthenticatedUser(context);
  if (!user) return fail("未登录或登录已过期", 401);

  const url = new URL(context.request.url);
  const field = String(url.searchParams.get("field") || "");
  const raw = String(url.searchParams.get("q") || "").trim();
  if (!["name", "idCard", "phone"].includes(field)) return fail("无效的匹配字段");
  const q = field === "idCard" ? raw.toUpperCase() : raw;
  const min = field === "name" ? 2 : field === "idCard" ? 4 : 4;
  if (q.length < min) return jsonResp({ ok: true, records: [] });

  const column = field === "name" ? "guest_name" : field === "idCard" ? "id_card" : "phone";
  const like = `%${q}%`;
  const db = context.env.DB;
  try {
    const [ledger, orders, rentals, rooms] = await Promise.all([
      db.prepare(`SELECT guest_name AS guestName,id_card AS idCard,phone,biz_time AS updatedAt,'财务流水' AS source
        FROM ledger_records WHERE ${column} LIKE ?1 ORDER BY biz_date DESC,biz_time DESC LIMIT 40`).bind(like).all(),
      db.prepare(`SELECT guest_name AS guestName,id_card AS idCard,phone,updated_at AS updatedAt,'线上订单' AS source
        FROM online_orders WHERE ${column} LIKE ?1 ORDER BY updated_at DESC,created_at DESC LIMIT 40`).bind(like).all(),
      db.prepare(`SELECT guest_name AS guestName,id_card AS idCard,phone,rent_time AS updatedAt,'网吧租赁' AS source
        FROM cafe_rentals WHERE ${column} LIKE ?1 ORDER BY rent_time DESC LIMIT 40`).bind(like).all(),
      db.prepare(`SELECT json_extract(stay_json,'$.guestName') AS guestName,
          json_extract(stay_json,'$.idCard') AS idCard,
          json_extract(stay_json,'$.phone') AS phone,
          updated_at AS updatedAt,'当前房间入住' AS source
        FROM rooms WHERE stay_json IS NOT NULL AND json_valid(stay_json)
          AND json_extract(stay_json,'$.${field === "name" ? "guestName" : field === "idCard" ? "idCard" : "phone"}') LIKE ?1
        ORDER BY updated_at DESC LIMIT 40`).bind(like).all()
    ]);

    const merged = [];
    for (const row of [...(ledger.results || []), ...(orders.results || []), ...(rentals.results || []), ...(rooms.results || [])]) {
      const record = {
        guestName: String(row.guestName || "").trim(),
        idCard: String(row.idCard || "").trim().toUpperCase(),
        phone: String(row.phone || "").trim(),
        updatedAt: String(row.updatedAt || ""),
        source: String(row.source || "")
      };
      if (!record.guestName && !record.idCard && !record.phone) continue;
      const old = merged.find(item =>
        (record.idCard && item.idCard && record.idCard === item.idCard) ||
        (record.phone && item.phone && record.phone === item.phone &&
          (!record.idCard || !item.idCard || record.idCard === item.idCard))
      );
      if (!old) merged.push({ ...record, sources: [record.source] });
      else {
        if (!old.guestName && record.guestName) old.guestName = record.guestName;
        if (!old.idCard && record.idCard) old.idCard = record.idCard;
        if (record.updatedAt > old.updatedAt && record.phone) old.phone = record.phone;
        if (record.source && !old.sources.includes(record.source)) old.sources.push(record.source);
        if (record.updatedAt > old.updatedAt) old.updatedAt = record.updatedAt;
      }
    }
    const records = [...merged].sort((a,b) => String(b.updatedAt).localeCompare(String(a.updatedAt))).slice(0,30);
    return jsonResp({ ok: true, records });
  } catch (error) {
    return fail(error?.message || "客户资料匹配失败", 500);
  }
}
