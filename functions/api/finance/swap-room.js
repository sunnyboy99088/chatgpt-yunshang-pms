import { jsonResp, getAuthenticatedUser } from "../../_auth.js";
import { getActiveShift } from "../../_shift.js";

function hotelNow() {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone:"Asia/Shanghai", year:"numeric", month:"2-digit", day:"2-digit", hour:"2-digit", minute:"2-digit", second:"2-digit", hourCycle:"h23" }).formatToParts(new Date());
  const v = Object.fromEntries(parts.map(p => [p.type,p.value]));
  return { date:`${v.year}-${v.month}-${v.day}`, time:`${v.hour}:${v.minute}:${v.second}` };
}
const money = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const fail = (error,status=400) => jsonResp({ok:false,error},status);
function dayDiff(a,b) {
  const x = new Date(`${a}T12:00:00+08:00`).getTime();
  const y = new Date(`${b}T12:00:00+08:00`).getTime();
  return Math.max(0, Math.floor((y-x)/86400000));
}

export async function onRequestPost(context) {
  const user = await getAuthenticatedUser(context);
  if (!user) return fail("未登录或登录已过期",401);
  let body; try { body = await context.request.json(); } catch { return fail("请求格式错误"); }
  const oldRoomId = String(body?.oldRoomId||"").trim();
  const newRoomId = String(body?.newRoomId||"").trim();
  const key = String(body?.idempotencyKey||"").trim();
  const specialOnlineRefund = body?.specialOnlineRefund === true;
  const channel = String(body?.channel||"").trim();
  if (!oldRoomId || !newRoomId || oldRoomId === newRoomId || !/^[A-Za-z0-9_-]{12,100}$/.test(key)) return fail("原房、新房或幂等编号无效");
  const db = context.env.DB;
  const prior = await db.prepare("SELECT operation_type,result_json FROM finance_business_operations WHERE idempotency_key=?1").bind(key).first();
  if (prior) {
    if (prior.operation_type !== 'swap_room') return fail("幂等请求编号已被其他业务使用，请刷新后重试",409); let x={}; try{x=JSON.parse(prior.result_json||"{}");}catch{} return jsonResp({ok:true,replay:true,...x}); }

  const [oldRoom,newRoom,shift] = await Promise.all([
    db.prepare("SELECT * FROM rooms WHERE room_no=?1").bind(oldRoomId).first(),
    db.prepare("SELECT * FROM rooms WHERE room_no=?1").bind(newRoomId).first(),
    getActiveShift(db, user)
  ]);
  if (!oldRoom || !newRoom) return fail("原房或目标房间不存在",404);
  if (oldRoom.status !== "occupied" || !oldRoom.stay_json) return fail("原房当前不是有效入住状态",409);
  if (newRoom.status !== "free" || newRoom.stay_json) return fail("目标房间已不可用，请刷新房态",409);
  if (!shift) return fail("系统正在自动计算当前班次，请刷新后重试",409);
  let stay; try { stay=JSON.parse(oldRoom.stay_json); } catch { return fail("原房入住资料异常，已阻止换房",409); }
  if (!stay.checkinTime || !/^\d{4}-\d{2}-\d{2}/.test(String(stay.checkinTime))) return fail("入住时间缺失，无法核算换房差价",409);

  const now=hotelNow(), createdAt=`${now.date} ${now.time}`;
  const totalDays = stay.stayType === "hour" ? 1 : Math.max(1,Math.min(365,Math.trunc(Number(stay.days)||1)));
  // 已住天数以服务端入住时间和北京时间计算，不采信浏览器提交的 usedDays。
  const usedDays = Math.min(Math.max(0,totalDays-1),dayDiff(String(stay.checkinTime).slice(0,10),now.date));
  const remainDays = Math.max(1,totalDays-usedDays);
  const online = stay.payMode === "online";
  const oldUnit = online ? Number(oldRoom.today_day_price) : Number(stay.origDailyPaid || (stay.stayType === "hour" ? oldRoom.today_hour_price : oldRoom.today_day_price));
  const newUnit = stay.stayType === "hour" ? Number(newRoom.today_hour_price) : Number(newRoom.today_day_price);
  if (![oldUnit,newUnit].every(n=>Number.isFinite(n)&&n>=0&&n<=100000)) return fail("房价数据异常，已阻止换房",409);
  let diffAmount=0, calcType="same", auditStatus="pending", description="";
  if (!online) {
    diffAmount=money((newUnit-oldUnit)*remainDays);
    if (diffAmount>0) { calcType="offline_up"; description=`中途升级换房(${oldRoomId}→${newRoomId}·剩${remainDays}天补差)`; }
    else if (diffAmount<0) { calcType="offline_down"; auditStatus="flagged_refund"; description=`中途降级换房(${oldRoomId}→${newRoomId}·剩${remainDays}天退差)`; }
  } else {
    const oldRack=Number(oldRoom.today_day_price), newRack=Number(newRoom.today_day_price);
    if (newRack>oldRack) { diffAmount=money((newRack-oldRack)*remainDays); calcType="ota_up"; description=`线上转线下补差(${stay.channel||"平台"}${stay.orderNo||""}·${oldRoomId}→${newRoomId}剩${remainDays}天)`; }
    else if (newRack<oldRack) {
      if (!specialOnlineRefund) return fail("线上订单降级须原平台退改重订，或由超级管理员特批按平台底价退差",409);
      if (user.role !== "admin") return fail("线上订单特批退差仅超级管理员可以操作",403);
      const oldBottom=Number(oldRoom.ota_bottom_ref), newBottom=Number(newRoom.ota_bottom_ref);
      if (![oldBottom,newBottom].every(n=>Number.isFinite(n)&&n>=0&&n<=100000)) return fail("平台底价配置异常",409);
      diffAmount=-money(Math.max(0,(oldBottom-newBottom)*remainDays)); calcType="ota_down_special"; auditStatus="flagged_refund";
      description=`线上特批底价退差(${stay.channel||"平台"}${stay.orderNo||""}·${oldRoomId}→${newRoomId}剩${remainDays}天)`;
    }
  }
  if (diffAmount < 0 && user.role !== "admin") return fail("换房产生退差退款，只有超级管理员可以办理",403);
  if (diffAmount!==0) {
    const ch=await db.prepare("SELECT name FROM payment_channels WHERE name=?1 AND channel_type='offline' AND enabled=1").bind(channel).first();
    if (!ch) return fail("补差/退差收款渠道不存在或已停用",409);
  }
  const updatedStay={...stay};
  if (!online && diffAmount!==0) { updatedStay.fee=money(Math.max(0,(Number(stay.fee)||0)+diffAmount)); updatedStay.origDailyPaid=newUnit; }
  else if (online && calcType==="ota_up") updatedStay.fee=money((Number(stay.fee)||0)+diffAmount);
  const ledgerId=diffAmount!==0?`L${crypto.randomUUID().replace(/-/g,"")}`:"";
  const operationId=`OP${crypto.randomUUID().replace(/-/g,"")}`;
  const result={oldRoomId,newRoomId,calcType,diffAmount,usedDays,remainDays,stay:updatedStay,ledgerId,businessDate:shift.business_date,shift:shift.shift_name};
  const newStayJson=JSON.stringify(updatedStay);
  const oldMarker=`swap:${key}`;
  const statements=[
    db.prepare("UPDATE rooms SET status='cleaning',stay_json=NULL,updated_at=?1 WHERE room_no=?2 AND status='occupied' AND stay_json=?3").bind(oldMarker,oldRoomId,oldRoom.stay_json),
    db.prepare("UPDATE rooms SET status='occupied',stay_json=?1,updated_at=?2 WHERE room_no=?3 AND status='free' AND stay_json IS NULL").bind(newStayJson,oldMarker,newRoomId)
  ];
  const onlineOrderNo = online ? String(stay.orderNo || "") : "";
  if (onlineOrderNo) {
    statements.push(db.prepare("UPDATE online_orders SET used_room=substr(replace('/'||used_room||'/', '/'||?2||'/', '/'||?1||'('||?2||')/'),2,length(replace('/'||used_room||'/', '/'||?2||'/', '/'||?1||'('||?2||')/'))-2),updated_at=?4 WHERE order_no=?3 AND instr('/'||used_room||'/', '/'||?2||'/')>0 AND EXISTS(SELECT 1 FROM rooms WHERE room_no=?1 AND status='occupied' AND updated_at=?5)")
      .bind(newRoomId,oldRoomId,onlineOrderNo,createdAt,oldMarker),
      db.prepare(`UPDATE online_order_rooms SET room_no=?1,updated_at=?2
        WHERE order_no=?3 AND room_no=?4 AND checkin_status='checked_in'
          AND EXISTS(SELECT 1 FROM rooms WHERE room_no=?1 AND status='occupied' AND updated_at=?5)`)
        .bind(newRoomId,createdAt,onlineOrderNo,oldRoomId,oldMarker),
      db.prepare(`INSERT INTO online_order_room_history(id,order_no,order_room_id,event_type,old_room_no,new_room_no,event_time,operator_id,operator_name,operation_id,note)
        SELECT ?1,?2,id,'room_swap',?3,?4,?5,?6,?7,?8,'PMS换房；不增加已办理房间数'
        FROM online_order_rooms WHERE order_no=?2 AND room_no=?4 AND checkin_status='checked_in' AND updated_at=?5`)
        .bind(`ota-room-swap:${key}`,onlineOrderNo,oldRoomId,newRoomId,createdAt,user.id,user.displayName,key)
    );
  }
  if (diffAmount!==0) {
    statements.push(db.prepare(`INSERT INTO ledger_records(id,biz_date,biz_time,shift,room_id,guest_name,id_card,pay_mode,channel,biz_type,description,std_fee,fee,deposit,cashier,audit_status,locked,phone)
      SELECT ?1,?2,?3,?4,?5,?6,?7,'offline',?8,?9,?10,?11,?12,0,?13,?14,0,json_extract((SELECT stay_json FROM rooms WHERE room_no=?5),'$.phone')
      WHERE EXISTS(SELECT 1 FROM rooms WHERE room_no=?15 AND status='cleaning' AND updated_at=?16)
      AND EXISTS(SELECT 1 FROM rooms WHERE room_no=?17 AND status='occupied' AND updated_at=?16)`)
      .bind(ledgerId,shift.business_date,now.time,shift.shift_name,newRoomId,String(stay.guestName||""),String(stay.idCard||""),channel,diffAmount>0?"swap_up":"swap_down",description,Math.abs(diffAmount),diffAmount,user.displayName,auditStatus,oldRoomId,oldMarker,newRoomId));
    statements.push(db.prepare(`INSERT INTO finance_audit_events(event_id,ledger_id,event_kind,amount,deposit,biz_date,shift_name,operator_id,operator_name,operator_role,created_at,payload_json)
      SELECT ?1,?2,'room_swap_adjustment',?3,0,?4,?5,?6,?7,?8,?9,?10
      WHERE EXISTS(SELECT 1 FROM ledger_records WHERE id=?2)`)
      .bind(`finance:${ledgerId}`,ledgerId,diffAmount,shift.business_date,shift.shift_name,user.id,user.displayName,user.role,createdAt,JSON.stringify({oldRoomId,newRoomId,calcType,usedDays,remainDays})));
  }
  result.ledger=diffAmount!==0?{id:ledgerId,date:shift.business_date,time:now.time,shift:shift.shift_name,roomId:newRoomId,guestName:String(stay.guestName||""),idCard:String(stay.idCard||""),payMode:"offline",channel,bizType:diffAmount>0?"swap_up":"swap_down",desc:description,stdFee:Math.abs(diffAmount),fee:diffAmount,deposit:0,cashier:user.displayName,auditStatus,locked:false}:null;
  statements.push(db.prepare(`INSERT INTO finance_business_operations(operation_id,idempotency_key,operation_type,ledger_id,room_id,operator_id,operator_name,operator_role,created_at,result_json)
    SELECT ?1,?2,CASE WHEN
      EXISTS(SELECT 1 FROM rooms WHERE room_no=?10 AND status='cleaning' AND updated_at=?11)
      AND EXISTS(SELECT 1 FROM rooms WHERE room_no=?12 AND status='occupied' AND updated_at=?11)
      AND (?13='' OR EXISTS(SELECT 1 FROM ledger_records WHERE id=?13))
      AND (?14='' OR EXISTS(SELECT 1 FROM online_orders WHERE order_no=?14 AND instr('/'||used_room||'/', '/'||?15||'('||?16||')/')>0))
      THEN 'swap_room' ELSE NULL END,?3,?4,?5,?6,?7,?8,?9`)
    .bind(operationId,key,ledgerId,newRoomId,user.id,user.displayName,user.role,createdAt,JSON.stringify(result),oldRoomId,oldMarker,newRoomId,ledgerId,onlineOrderNo,newRoomId,oldRoomId));
  try {
    statements.push(db.prepare(`INSERT INTO system_config(cfg_key,cfg_value,updated_at)
      SELECT 'syncVersion',?1,?2 WHERE EXISTS(SELECT 1 FROM finance_business_operations WHERE idempotency_key=?3)
      ON CONFLICT(cfg_key) DO UPDATE SET cfg_value=excluded.cfg_value,updated_at=excluded.updated_at`)
      .bind(JSON.stringify(String(Date.now())),createdAt,key));

    await db.batch(statements);
    const committed=await db.prepare("SELECT operation_type,result_json FROM finance_business_operations WHERE idempotency_key=?1").bind(key).first();
    if (!committed || committed.operation_type !== "swap_room") return fail("房间状态已被其他操作改变，换房未完成，所有变更均已回滚，请刷新后重试",409);
    let saved={}; try{saved=JSON.parse(committed.result_json||"{}");}catch{}
    return jsonResp({ok:true,...saved});
  } catch(err) {
    const replay=await db.prepare("SELECT operation_type,result_json FROM finance_business_operations WHERE idempotency_key=?1").bind(key).first().catch(()=>null);
    if (replay?.operation_type === "swap_room") { let x={}; try{x=JSON.parse(replay.result_json||"{}");}catch{} return jsonResp({ok:true,replay:true,...x}); }
    console.error("服务端换房事务失败",err);
    return fail("换房未完成，原房、目标房及财务数据均已回滚，请刷新后重试",409);
  }
}
