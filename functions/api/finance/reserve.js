import { jsonResp, getAuthenticatedUser } from "../../_auth.js";
import { getActiveShift } from "../../_shift.js";

function hotelNow() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
  }).formatToParts(new Date());
  const v = Object.fromEntries(parts.map(p => [p.type, p.value]));
  return { date: `${v.year}-${v.month}-${v.day}`, time: `${v.hour}:${v.minute}:${v.second}` };
}
const money = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const fail = (error, status = 400) => jsonResp({ ok: false, error }, status);
function addDays(date, days) {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}
export async function onRequestPost(context) {
  const user = await getAuthenticatedUser(context);
  if (!user) return fail("未登录或登录已过期", 401);
  let body;
  try { body = await context.request.json(); } catch { return fail("请求格式错误"); }

  const key = String(body?.idempotencyKey || "").trim();
  const roomId = String(body?.roomId || "").trim().slice(0, 80);
  const guestNameInput = String(body?.guestName || "").trim().slice(0, 100);
  const phoneInput = String(body?.phone || "").trim().slice(0, 30);
  const idCardInput = String(body?.idCard || "").trim().toUpperCase().slice(0, 30);
  const mode = String(body?.payMode || "offline");
  const channel = String(body?.channel || "").trim().slice(0, 80);
  const remark = String(body?.remark || "").trim().slice(0, 500);
  const arriveDate = String(body?.arriveDate || "").trim();
  const holdUntil = String(body?.holdUntil || "").trim();
  const requestedDays = Math.trunc(Number(body?.days) || 1);
  if (!/^[A-Za-z0-9_-]{12,100}$/.test(key) || !roomId) return fail("房间编号或幂等请求编号无效");
  if (!["offline", "online"].includes(mode)) return fail("预订收款方式无效");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(arriveDate) || !["18:00", "20:00", "22:00", "次日 02:00"].includes(holdUntil)) return fail("预抵日期或保留截止时间无效");
  const arriveDateObj = new Date(`${arriveDate}T00:00:00Z`);
  if (arriveDate < "2000-01-01" || Number.isNaN(arriveDateObj.getTime()) || arriveDateObj.toISOString().slice(0, 10) !== arriveDate) return fail("预抵日期不合理");
  if (!Number.isInteger(requestedDays) || requestedDays < 1 || requestedDays > 30) return fail("预订天数必须为1至30天");

  const db = context.env.DB;
  const prior = await db.prepare("SELECT operation_type,result_json FROM finance_business_operations WHERE idempotency_key=?1").bind(key).first();
  if (prior) {
    if (prior.operation_type !== 'reservation') return fail("幂等请求编号已被其他业务使用，请刷新后重试",409);
    let result = {}; try { result = JSON.parse(prior.result_json || "{}"); } catch {}
    return jsonResp({ ok: true, replay: true, ...result });
  }

  const [room, shift] = await Promise.all([
    db.prepare("SELECT * FROM rooms WHERE room_no=?1").bind(roomId).first(),
    getActiveShift(db, user)
  ]);
  if (!room) return fail("房间不存在", 404);
  if (room.status !== "free" || room.stay_json) return fail("所选房间当前不可预订，请刷新房态", 409);
  if (!shift) return fail("系统正在自动计算当前班次，请刷新后重试", 409);

  const now = hotelNow();
  if (arriveDate < now.date) return fail("预抵日期不能早于当前日期");
  const createdAt = `${now.date} ${now.time}`;
  let days = requestedDays;
  let guestName = guestNameInput;
  let phone = phoneInput;
  let idCard = idCardInput;
  let fee = money(Number(body?.prepaidFee) || 0);
  let deposit = money(Number(body?.prepaidDeposit) || 0);
  let order = null;

  if (mode === "offline") {
    if (!guestName || !phone || !channel) return fail("请填写预订人、联系电话和收款渠道");
    if (!Number.isFinite(fee) || fee < 0 || fee > money(Number(room.default_day_price) * days)) return fail("预收房费不能为负数或超过房间标准房费");
    if (!Number.isFinite(deposit) || deposit < 0 || deposit > 100000) return fail("预收押金金额无效");
    const channelRow = await db.prepare("SELECT name FROM payment_channels WHERE name=?1 AND channel_type='offline' AND enabled=1").bind(channel).first();
    if (!channelRow) return fail("收款渠道不存在或已停用", 409);
  } else {
    const orderNo = String(body?.orderNo || "").trim().slice(0, 100);
    if (!orderNo) return fail("请选择线上订单");
    order = await db.prepare("SELECT * FROM online_orders WHERE order_no=?1").bind(orderNo).first();
    const platformStatus=String(order?.platform_status||({0:"accepted",1:"cancelled",2:"checked_in",3:"new",4:"unknown"})[Number(order?.status)]||"unknown");
    if (!order || !["accepted","checked_in"].includes(platformStatus) || Number(order.redeemed_rooms||0)>=Number(order.booked_rooms||1) || (String(order.reserved_room || "") && String(order.reserved_room) !== roomId)) return fail("线上订单平台状态无效、PMS已登记全部房间或已被其他房间预订", 409);
    const platform = String(body?.platform || "").trim();
    if (platform && platform !== String(order.platform)) return fail("线上平台与订单不一致", 409);
    guestName = String(order.guest_name || guestNameInput).trim();
    phone = String(order.phone || phoneInput).trim();
    idCard = String(order.id_card || idCardInput).trim().toUpperCase();
    if (!guestName || !phone) return fail("线上订单缺少有效入住人或联系电话", 409);
    days = Math.max(1, Math.min(30, Math.trunc(Number(order.days) || 1)));
    fee = money(Number(order.bottom_price) || 0);
    deposit = 0;
  }
  if (!/^1[3-9]\d{9}$/.test(phone)) return fail("联系电话必须是有效的中国大陆11位手机号码");
  const checkoutDate = addDays(arriveDate, days);
  const checkoutTime = `${checkoutDate} 14:00`;

  const cashier = user.displayName;
  const stay = {
    guestName, idCard, phone, payMode: mode, channel: mode === "online" ? String(order.platform) : channel,
    orderNo: order?.order_no || "", stayType: "day", days, hours: 0, fee, deposit,
    checkinTime: `${arriveDate}（保留至 ${holdUntil}）`, checkoutTime,
    remark, peripherals: []
  };
  const ledgerId = mode === "offline" && (fee > 0 || deposit > 0) ? `L${crypto.randomUUID().replace(/-/g, "")}` : "";
  const operationId = `OP${crypto.randomUUID().replace(/-/g, "")}`;
  const ledger = ledgerId ? {
    id: ledgerId, date: shift.business_date, time: now.time, shift: shift.shift_name,
    roomId, guestName, idCard, payMode: "offline", channel, bizType: "reserve",
    desc: `预订预收 ${days}天（预抵${arriveDate}）`, stdFee: money(Number(room.default_day_price) * days),
    fee, deposit, cashier, auditStatus: "pending", locked: false
  } : null;
  const syncVersion = String(Date.now());
  const result = { roomId, stay, ledger, orderNo: order?.order_no || "", businessDate: shift.business_date, shift: shift.shift_name, version: syncVersion };
  const marker = `reserve:${key}`;
  const statements = [
    db.prepare("UPDATE rooms SET status='reserved',stay_json=?1,updated_at=?2 WHERE room_no=?3 AND status='free' AND stay_json IS NULL")
      .bind(JSON.stringify(stay), marker, roomId)
  ];
  if (order) {
    statements.push(db.prepare("UPDATE online_orders SET reserved_room=?1,updated_at=?2 WHERE order_no=?3 AND platform_status IN ('accepted','checked_in') AND redeemed_rooms<booked_rooms AND (reserved_room='' OR reserved_room=?1)")
      .bind(roomId, createdAt, order.order_no));
  }
  if (ledger) {
    statements.push(db.prepare(`INSERT INTO ledger_records(id,biz_date,biz_time,shift,room_id,guest_name,id_card,pay_mode,channel,biz_type,description,std_fee,fee,deposit,cashier,audit_status,locked,phone)
      SELECT ?1,?2,?3,?4,?5,?6,?7,'offline',?8,'reserve',?9,?10,?11,?12,?13,'pending',0,json_extract((SELECT stay_json FROM rooms WHERE room_no=?5),'$.phone')
      WHERE EXISTS(SELECT 1 FROM rooms WHERE room_no=?14 AND status='reserved' AND updated_at=?15)
      ${order ? "AND EXISTS(SELECT 1 FROM online_orders WHERE order_no=?16 AND reserved_room=?14 AND platform_status IN ('accepted','checked_in') AND redeemed_rooms<booked_rooms AND updated_at=?17)" : ""}`)
      .bind(...(order
        ? [ledgerId, shift.business_date, now.time, shift.shift_name, roomId, guestName, idCard, channel, ledger.desc, ledger.stdFee, fee, deposit, cashier, roomId, marker, order.order_no, createdAt]
        : [ledgerId, shift.business_date, now.time, shift.shift_name, roomId, guestName, idCard, channel, ledger.desc, ledger.stdFee, fee, deposit, cashier, roomId, marker])));
    statements.push(db.prepare(`INSERT INTO finance_audit_events(event_id,ledger_id,event_kind,amount,deposit,biz_date,shift_name,operator_id,operator_name,operator_role,created_at,payload_json)
      SELECT ?1,?2,'reservation_prepaid',?3,?4,?5,?6,?7,?8,?9,?10,?11
      WHERE EXISTS(SELECT 1 FROM ledger_records WHERE id=?2)`)
      .bind(`finance:${ledgerId}`, ledgerId, fee, deposit, shift.business_date, shift.shift_name, user.id, user.displayName, user.role, createdAt, JSON.stringify({ roomId, arriveDate, days })));
  }
  statements.push(db.prepare("INSERT INTO system_config(cfg_key,cfg_value,updated_at) SELECT 'syncVersion',?1,?2 WHERE EXISTS(SELECT 1 FROM rooms WHERE room_no=?3 AND status='reserved' AND updated_at=?4)")
    .bind(JSON.stringify(syncVersion), createdAt, roomId, marker));
  statements.push(db.prepare(`INSERT INTO finance_business_operations(operation_id,idempotency_key,operation_type,ledger_id,room_id,operator_id,operator_name,operator_role,created_at,result_json)
    SELECT ?1,?2,CASE WHEN EXISTS(SELECT 1 FROM rooms WHERE room_no=?4 AND status='reserved' AND updated_at=?10)
      AND (?11='' OR EXISTS(SELECT 1 FROM ledger_records WHERE id=?11))
      AND (?12='' OR EXISTS(SELECT 1 FROM online_orders WHERE order_no=?12 AND reserved_room=?4 AND platform_status IN ('accepted','checked_in') AND redeemed_rooms<booked_rooms AND updated_at=?13))
      THEN 'reservation' ELSE NULL END,?3,?4,?5,?6,?7,?8,?9`)
    .bind(operationId, key, ledgerId || `NO_LEDGER_${key}`, roomId, user.id, user.displayName, user.role, createdAt, JSON.stringify(result), marker, ledgerId, order?.order_no || "", createdAt));
  try {
    await db.batch(statements);
    const committed = await db.prepare("SELECT operation_type,result_json FROM finance_business_operations WHERE idempotency_key=?1").bind(key).first();
    if (!committed || committed.operation_type !== "reservation") return fail("房间或线上订单状态已发生变化，预订未完成，请刷新后重试", 409);
    let saved = {}; try { saved = JSON.parse(committed.result_json || "{}"); } catch {}
    return jsonResp({ ok: true, ...saved });
  } catch (err) {
    const replay = await db.prepare("SELECT operation_type,result_json FROM finance_business_operations WHERE idempotency_key=?1").bind(key).first().catch(() => null);
    if (replay?.operation_type === "reservation") { let x = {}; try { x = JSON.parse(replay.result_json || "{}"); } catch {} return jsonResp({ ok: true, replay: true, ...x }); }
    console.error("服务端创建预订失败", err);
    return fail("预订未完成，所有房态、订单和财务数据均已回滚，请刷新后重试", 409);
  }
}
