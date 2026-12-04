import { jsonResp, getAuthenticatedUser } from "../../_auth.js";
import { getActiveShift } from "../../_shift.js";

function hotelNow() {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(new Date());
  const v = Object.fromEntries(parts.map(p => [p.type, p.value]));
  return { date: `${v.year}-${v.month}-${v.day}`, time: `${v.hour}:${v.minute}:${v.second}` };
}
const money = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const fail = (error, status = 400) => jsonResp({ ok: false, error }, status);

export async function onRequestPost(context) {
  const user = await getAuthenticatedUser(context);
  if (!user) return fail("未登录或登录已过期", 401);
  let body;
  try { body = await context.request.json(); } catch { return fail("请求格式错误"); }
  const roomId = String(body?.roomId || "").trim();
  const key = String(body?.idempotencyKey || "").trim();
  if (!roomId || !/^[A-Za-z0-9_-]{12,100}$/.test(key)) return fail("房间编号或幂等请求编号无效");
  const db = context.env.DB;
  const prior = await db.prepare("SELECT operation_type,result_json FROM finance_business_operations WHERE idempotency_key=?1").bind(key).first();
  if (prior) {
    if (prior.operation_type !== 'checkout') return fail("幂等请求编号已被其他业务使用，请刷新后重试",409); let x = {}; try { x = JSON.parse(prior.result_json || "{}"); } catch {} return jsonResp({ ok: true, replay: true, ...x }); }

  const [room, shift] = await Promise.all([
    db.prepare("SELECT * FROM rooms WHERE room_no=?1").bind(roomId).first(),
    getActiveShift(db, user)
  ]);
  if (!room || room.status !== "occupied" || !room.stay_json) return fail("房间当前不是有效入住状态，可能已退房，请刷新房态", 409);
  if (!shift) return fail("系统正在自动计算当前班次，请刷新后重试", 409);
  let stay;
  try { stay = JSON.parse(room.stay_json); } catch { return fail("入住资料异常，已阻止退房", 409); }
  if (!stay.guestName || !stay.checkinTime) return fail("入住资料不完整，无法结算", 409);

  // 与现有退房规则一致：先提示未归还外设，退房时将当前在借清单记为归还。
  // 房费在入住/续住/换房时已入账，此处绝不重复记收入；仅冲减已收押金。
  const borrowed = Array.isArray(stay.peripherals) ? stay.peripherals : [];
  for (const item of borrowed) {
    const qty = Math.trunc(Number(item.qty));
    if (!item.periId || !item.name || !Number.isInteger(qty) || qty < 1 || qty > 50) return fail("房间外设在借明细异常，请先核对外设记录", 409);
    const inventoryRow = await db.prepare("SELECT id FROM peripherals WHERE id=?1").bind(String(item.periId)).first();
    if (!inventoryRow) return fail(`房间在借外设【${item.name}】库存档案不存在，请先核对外设台账`, 409);
  }
  const deposit = money(Math.max(0, Number(stay.deposit) || 0));
  const now = hotelNow();
  const createdAt = `${now.date} ${now.time}`;
  const marker = `checkout:${key}`;
  const ledgerId = deposit > 0 ? `L${crypto.randomUUID().replace(/-/g, "")}` : "";
  const operationId = `OP${crypto.randomUUID().replace(/-/g, "")}`;
  const ledger = deposit > 0 ? {
    id: ledgerId, date: shift.business_date, time: now.time, shift: shift.shift_name,
    roomId, guestName: String(stay.guestName), idCard: String(stay.idCard || ""),
    payMode: ["offline", "online"].includes(stay.payMode) ? stay.payMode : "offline",
    channel: String(stay.channel || ""), otaPlatform: stay.payMode === "online" ? String(stay.channel || "") : "", otaOrderNo: stay.payMode === "online" ? String(stay.orderNo || "") : "", bizType: "checkout_refund",
    desc: `退房退还押金（${roomId}房·${stay.guestName}）`, stdFee: 0, fee: 0,
    deposit: -deposit, cashier: user.displayName, auditStatus: "auto_exempt", locked: false
  } : null;
  const result = {
    roomId, guestName: String(stay.guestName), depositRefund: deposit,
    businessDate: shift.business_date, shift: shift.shift_name,
    ledger, returnedPeripherals: borrowed.map(x => ({ periId: String(x.periId), name: String(x.name), qty: Number(x.qty) }))
  };

  // 房态占位与后续财务、库存、审计、幂等写入必须处于同一个 D1 原子 batch。
  // 首条条件 UPDATE 未命中时，后续语句均以该占位标记为门槛，不会产生部分退房副作用。
  const statements = [
    db.prepare("UPDATE rooms SET status='cleaning',stay_json=NULL,updated_at=?1 WHERE room_no=?2 AND status='occupied' AND stay_json=?3")
      .bind(marker, roomId, room.stay_json)
  ];
  // 按当前实际房号结束所有关联的OTA房间单元（包含续住订单）；不减少历史已登记数量。
  statements.push(
    db.prepare(`UPDATE online_order_rooms SET checkin_status='checked_out',checkout_time=?1,checkout_operation_id=?2,updated_at=?1
      WHERE room_no=?3 AND checkin_status='checked_in'
        AND EXISTS(SELECT 1 FROM rooms WHERE room_no=?3 AND status='cleaning' AND updated_at=?2 AND stay_json IS NULL)`)
      .bind(createdAt,key,roomId),
    db.prepare(`INSERT INTO online_order_room_history(id,order_no,order_room_id,event_type,old_room_no,new_room_no,event_time,operator_id,operator_name,operation_id,note)
      SELECT 'ota-room-checkout:'||?1||':'||order_no||':'||slot_no,order_no,id,'checkout',room_no,room_no,?2,?3,?4,?1,'PMS退房；保留已办理入住事实'
      FROM online_order_rooms WHERE checkout_operation_id=?1 AND room_no=?5`)
      .bind(key,createdAt,user.id,user.displayName,roomId)
  );
  if (ledger) {
    statements.push(db.prepare(`INSERT INTO ledger_records(id,biz_date,biz_time,shift,room_id,guest_name,id_card,pay_mode,channel,biz_type,description,std_fee,fee,deposit,cashier,audit_status,locked,phone,ota_platform,ota_order_no)
      SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,'checkout_refund',?10,0,0,?11,?12,'auto_exempt',0,?15,?16,?17
      WHERE EXISTS(SELECT 1 FROM rooms WHERE room_no=?13 AND status='cleaning' AND updated_at=?14 AND stay_json IS NULL)`)
      .bind(ledgerId, shift.business_date, now.time, shift.shift_name, roomId, String(stay.guestName), String(stay.idCard || ""), ledger.payMode, ledger.channel, ledger.desc, -deposit, user.displayName, roomId, marker, String(stay.phone || ""), stay.payMode === 'online' ? stay.channel : '', stay.payMode === 'online' ? stay.orderNo : ''));
    statements.push(db.prepare(`INSERT INTO finance_audit_events(event_id,ledger_id,event_kind,amount,deposit,biz_date,shift_name,operator_id,operator_name,operator_role,created_at,payload_json)
      SELECT ?1,?2,'checkout_deposit_refund',0,?3,?4,?5,?6,?7,?8,?9,?10
      WHERE EXISTS(SELECT 1 FROM ledger_records WHERE id=?2)`)
      .bind(`finance:${ledgerId}`, ledgerId, -deposit, shift.business_date, shift.shift_name, user.id, user.displayName, user.role, createdAt, JSON.stringify({ roomId, guestName: stay.guestName, originalDeposit: deposit })));
  }
  const returnEventIds = [];
  borrowed.forEach((item, index) => {
    // 库存更新必须真实命中后才能生成审计和归还流水，避免并发删除/变更库存时出现“有归还记录、库存未增加”。
    const eventId = `inventory:checkout:${key}:${index}`;
    returnEventIds.push(eventId);
    statements.push(db.prepare(`UPDATE peripherals SET available=available+?1 WHERE id=?2 AND EXISTS(
      SELECT 1 FROM rooms WHERE room_no=?3 AND status='cleaning' AND updated_at=?4 AND stay_json IS NULL)`)
      .bind(Number(item.qty), String(item.periId), roomId, marker));
    statements.push(db.prepare(`INSERT INTO inventory_audit_events(event_id,event_kind,peripheral_name,quantity,operator_id,operator_name,operator_role,event_time,business_date,shift_name,payload_json)
      SELECT ?1,'checkout_return',?2,?3,?4,?5,?6,?7,?8,?9,?10
      WHERE changes()=1 AND EXISTS(SELECT 1 FROM rooms WHERE room_no=?11 AND status='cleaning' AND updated_at=?12 AND stay_json IS NULL)`)
      .bind(eventId, String(item.name), Number(item.qty), user.id, user.displayName, user.role, createdAt, shift.business_date, shift.shift_name, JSON.stringify({ roomId, periId: item.periId, qty: item.qty }), roomId, marker));
    statements.push(db.prepare(`INSERT OR IGNORE INTO peripheral_logs(id,log_type,log_time,target_type,target_no,guest_name,peri_name,action,qty,total_after,amount,operator,peri_id)
      SELECT ?1,'borrow',?2,'酒店',?3,?4,?5,'退房归还',?6,0,0,?7,?8
      WHERE EXISTS(SELECT 1 FROM inventory_audit_events WHERE event_id=?9)`)
      .bind(`PB${key}_${index}`, createdAt, `${roomId}房`, String(stay.guestName), String(item.name), Number(item.qty), user.displayName, String(item.periId), eventId));
  });
  const operationLedgerId = ledgerId || `NO_LEDGER_${key}`;
  const returnEventPlaceholders = returnEventIds.map((_, i) => `?${12 + i}`).join(",") || "SELECT NULL WHERE 0";
  const returnEventCountParam = 12 + returnEventIds.length;
  statements.push(db.prepare(`INSERT INTO finance_business_operations(operation_id,idempotency_key,operation_type,ledger_id,room_id,operator_id,operator_name,operator_role,created_at,result_json)
    VALUES(?1,?2,CASE WHEN
      EXISTS(SELECT 1 FROM rooms WHERE room_no=?10 AND status='cleaning' AND updated_at=?11 AND stay_json IS NULL)
      AND (SELECT COUNT(*) FROM inventory_audit_events WHERE event_id IN (${returnEventPlaceholders}))=?${returnEventCountParam}
      THEN 'checkout' ELSE NULL END,?3,?4,?5,?6,?7,?8,?9)`)
    .bind(operationId, key, operationLedgerId, roomId, user.id, user.displayName, user.role, createdAt, JSON.stringify(result),
      roomId, marker, ...returnEventIds, borrowed.length));
  statements.push(db.prepare(`INSERT INTO system_config(cfg_key,cfg_value,updated_at)
    SELECT 'syncVersion',?1,?2 WHERE EXISTS(SELECT 1 FROM finance_business_operations WHERE idempotency_key=?3)
    ON CONFLICT(cfg_key) DO UPDATE SET cfg_value=excluded.cfg_value,updated_at=excluded.updated_at`)
    .bind(JSON.stringify(String(Date.now())), createdAt, key));

  try {
    await db.batch(statements);
    const committed = await db.prepare("SELECT operation_type,result_json FROM finance_business_operations WHERE idempotency_key=?1").bind(key).first();
    if (!committed) {
      return fail("房间状态已被其他操作改变，退房未完成，请刷新后重试", 409);
    }
    let saved = {}; try { saved = JSON.parse(committed.result_json || "{}"); } catch {}
    return jsonResp({ ok: true, ...saved });
  } catch (err) {
    // D1 batch 失败会整体回滚，房态占位也不会单独残留；不再执行可能覆盖并发新状态的补偿式回滚。
    const replay = await db.prepare("SELECT operation_type,result_json FROM finance_business_operations WHERE idempotency_key=?1").bind(key).first().catch(() => null);
    if (replay) { let x = {}; try { x = JSON.parse(replay.result_json || "{}"); } catch {} return jsonResp({ ok: true, replay: true, ...x }); }
    console.error("服务端退房结算失败", err);
    return fail("退房结算未完成，请刷新房态确认后重试", 409);
  }
}
