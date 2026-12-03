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
    if (prior.operation_type !== 'reservation_cancel') return fail("幂等请求编号已被其他业务使用，请刷新后重试",409);
    let result = {}; try { result = JSON.parse(prior.result_json || "{}"); } catch {}
    return jsonResp({ ok: true, replay: true, ...result });
  }
  const room = await db.prepare("SELECT id,status,stay_json FROM rooms WHERE room_no=?1").bind(roomId).first();
  if (!room || room.status !== "reserved" || !room.stay_json) return fail("该房间已不是预订状态，请刷新后重试", 409);
  let stay;
  try { stay = JSON.parse(room.stay_json); } catch { return fail("预订资料异常，已阻止取消，请先核对", 409); }
  const fee = money(Math.max(0, Number(stay.fee) || 0));
  const deposit = money(Math.max(0, Number(stay.deposit) || 0));
  const needsRefundLedger = stay.payMode === "offline" && (fee > 0 || deposit > 0);
  if (needsRefundLedger && user.role !== "admin") return fail("该预订涉及预收款退款，只有超级管理员可以执行退款；请联系管理员办理", 403);
  const now = hotelNow();
  const createdAt = `${now.date} ${now.time}`;
  let shift = null;
  if (needsRefundLedger) {
    shift = await getActiveShift(db, user);
    if (!shift) return fail("系统正在自动计算当前班次，请刷新后重试", 409);
  }
  const ledgerId = needsRefundLedger ? `L${crypto.randomUUID().replace(/-/g, "")}` : "";
  const operationId = `OP${crypto.randomUUID().replace(/-/g, "")}`;
  const result = { roomId, status: "free", ledgerId, refundFee: needsRefundLedger ? -fee : 0, refundDeposit: needsRefundLedger ? -deposit : 0 };
  const roomMarker=`cancel-reservation:${key}`;
  const statements=[
    db.prepare("UPDATE rooms SET status='free',stay_json=NULL,updated_at=?1 WHERE room_no=?2 AND status='reserved' AND stay_json=?3")
      .bind(roomMarker,roomId,room.stay_json)
  ];
  if(stay.orderNo){
    statements.push(db.prepare("UPDATE online_orders SET reserved_room='' WHERE order_no=?1 AND reserved_room=?2 AND EXISTS(SELECT 1 FROM rooms WHERE room_no=?2 AND status='free' AND stay_json IS NULL AND updated_at=?3)")
      .bind(String(stay.orderNo),roomId,roomMarker));
  }
  const orderGate=" AND (?5='' OR EXISTS(SELECT 1 FROM online_orders WHERE order_no=?5 AND reserved_room=''))";
  statements.push(db.prepare(`INSERT INTO finance_business_operations
      (operation_id,idempotency_key,operation_type,ledger_id,room_id,operator_id,operator_name,operator_role,created_at,result_json)
      VALUES(?1,?2,CASE WHEN EXISTS(SELECT 1 FROM rooms WHERE room_no=?3 AND status='free' AND stay_json IS NULL AND updated_at=?4)${orderGate}
        THEN 'reservation_cancel' ELSE NULL END,?6,?3,?7,?8,?9,?10,?11)`)
      .bind(operationId,key,roomId,roomMarker,String(stay.orderNo||""),ledgerId,user.id,user.displayName,user.role,createdAt,JSON.stringify(result)));
  if(needsRefundLedger){
    const desc=`取消预订退还预收房费¥${fee}/押金¥${deposit}`;
    statements.push(db.prepare(`INSERT INTO ledger_records
      (id,biz_date,biz_time,shift,room_id,guest_name,id_card,pay_mode,channel,biz_type,description,std_fee,fee,deposit,cashier,audit_status,locked,phone)
      SELECT ?1,?2,?3,?4,?5,?6,?7,'offline',?8,'reserve_cancel',?9,0,?10,?11,?12,'pending',0,?14
      WHERE EXISTS(SELECT 1 FROM finance_business_operations WHERE idempotency_key=?13)`)
      .bind(ledgerId,shift.business_date,now.time,shift.shift_name,roomId,String(stay.guestName||""),String(stay.idCard||""),String(stay.channel||""),desc,-fee,-deposit,user.displayName,key,String(stay.phone||"")));
    statements.push(db.prepare(`INSERT INTO finance_audit_events
      (event_id,ledger_id,event_kind,amount,deposit,biz_date,shift_name,operator_id,operator_name,operator_role,created_at,payload_json)
      SELECT ?1,?2,'reservation_refund_posted',?3,?4,?5,?6,?7,?8,?9,?10,?11
      WHERE EXISTS(SELECT 1 FROM ledger_records WHERE id=?2)`)
      .bind(`finance:${ledgerId}`,ledgerId,-fee,-deposit,shift.business_date,shift.shift_name,user.id,user.displayName,user.role,createdAt,JSON.stringify({roomId,orderNo:stay.orderNo||""})));
  }
  try{
    statements.push(db.prepare(`INSERT INTO system_config(cfg_key,cfg_value,updated_at)
      SELECT 'syncVersion',?1,?2 WHERE EXISTS(SELECT 1 FROM finance_business_operations WHERE idempotency_key=?3)
      ON CONFLICT(cfg_key) DO UPDATE SET cfg_value=excluded.cfg_value,updated_at=excluded.updated_at`)
      .bind(JSON.stringify(String(Date.now())),createdAt,key));

    await db.batch(statements);
    const committed=await db.prepare("SELECT operation_type,result_json FROM finance_business_operations WHERE idempotency_key=?1").bind(key).first();
    if(!committed)return fail("预订或线上订单状态已发生变化，取消未完成，数据库已回滚，请刷新后重试",409);
    let saved={};try{saved=JSON.parse(committed.result_json||"{}");}catch{}
    return jsonResp({ok:true,...saved,ledger:needsRefundLedger?{
      id:ledgerId,date:shift.business_date,time:now.time,shift:shift.shift_name,roomId,guestName:String(stay.guestName||""),idCard:String(stay.idCard||""),
      payMode:"offline",channel:String(stay.channel||""),bizType:"reserve_cancel",desc:`取消预订退还预收房费¥${fee}/押金¥${deposit}`,
      stdFee:0,fee:-fee,deposit:-deposit,cashier:user.displayName,auditStatus:"pending",locked:false
    }:null});
  }catch(err){
    const replay=await db.prepare("SELECT operation_type,result_json FROM finance_business_operations WHERE idempotency_key=?1").bind(key).first().catch(()=>null);
    if(replay){let data={};try{data=JSON.parse(replay.result_json||"{}");}catch{}return jsonResp({ok:true,replay:true,...data});}
    console.error("服务端取消预订原子事务失败",err);
    return fail("取消预订未完成，数据库事务已回滚，请刷新后重试",409);
  }
}
