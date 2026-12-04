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

  const key = String(body?.idempotencyKey || "").trim();
  const roomId = String(body?.roomId || "").trim();
  const guestName = String(body?.guestName || "").trim();
  const idCard = String(body?.idCard || "").trim().toUpperCase();
  const phone = String(body?.phone || "").trim();
  const mode = String(body?.payMode || "");
  const channel = String(body?.channel || "").trim();
  const stayType = String(body?.stayType || "day");
  const days = Math.max(1, Math.min(30, Math.trunc(Number(body?.days) || 1)));
  const hours = Math.trunc(Number(body?.hours) || 0);
  const deposit = Number(body?.deposit);
  const checkoutTime = String(body?.checkoutTime || "").trim();
  if (!/^[A-Za-z0-9_-]{12,100}$/.test(key)) return fail("缺少有效的幂等请求编号");
  if (!roomId || !guestName || !idCard || !phone) return fail("入住人、证件号、电话和房间不能为空");
  if (!/^1[3-9]\d{9}$/.test(phone)) return fail("电话号码必须是有效的中国大陆11位手机号码");
  if (!["offline", "online"].includes(mode)) return fail("无效的收款方式");
  if (!Number.isFinite(deposit) || deposit < 0 || deposit > 100000) return fail("押金金额无效");
  if (!checkoutTime || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(checkoutTime)) return fail("预计退房时间格式无效");
  if (stayType === "hour" && (hours < 3 || hours > 12)) return fail("钟点房时长无效");
  if (!["day", "hour"].includes(stayType)) return fail("入住类型无效");

  const db = context.env.DB;
  const prior = await db.prepare("SELECT operation_type,result_json FROM finance_business_operations WHERE idempotency_key=?1").bind(key).first();
  if (prior) {
    if (prior.operation_type !== 'checkin') return fail("幂等请求编号已被其他业务使用，请刷新后重试",409);
    let result = {}; try { result = JSON.parse(prior.result_json || "{}"); } catch {}
    return jsonResp({ ok: true, replay: true, ...result });
  }

  const [room, shift] = await Promise.all([
    db.prepare("SELECT * FROM rooms WHERE room_no=?1").bind(roomId).first(),
    getActiveShift(db, user)
  ]);
  if (!room) return fail("房间不存在", 404);
  const isReserved = room.status === "reserved" && Boolean(room.stay_json);
  if (room.status !== "free" && !isReserved) return fail("该房间当前不是可办理入住状态，请刷新房态后重试", 409);
  if (!shift) return fail("系统正在自动计算当前班次，请刷新后重试", 409);
  let reservedStay = null;
  if (isReserved) { try { reservedStay = JSON.parse(room.stay_json); } catch { return fail("预订房间数据异常，请先核对预订信息", 409); } }

  let fee = 0, stdFee = 0, finalDays = days, finalHours = 0, order = null, orderRoomUnit = null;
  if (mode === "offline") {
    const channelRow = await db.prepare("SELECT name FROM payment_channels WHERE name=?1 AND channel_type='offline' AND enabled=1").bind(channel).first();
    if (!channelRow) return fail("收款渠道不存在或已停用", 409);
    if (stayType === "day") {
      fee = money(Number(room.today_day_price) * days);
      stdFee = money(Number(room.default_day_price) * days);
    } else {
      finalDays = 0; finalHours = hours;
      const multiplier = hours === 3 ? 1 : (hours === 4 ? 1.3 : 1.6);
      fee = money(Number(room.today_hour_price) * multiplier);
      stdFee = money(Number(room.default_hour_price) * multiplier);
    }
  } else {
    const orderNo = String(body?.orderNo || "").trim();
    if (!orderNo) return fail("线上入住必须提供订单号");
    order = await db.prepare("SELECT * FROM online_orders WHERE order_no=?1").bind(orderNo).first();
    const platformStatus = String(order?.platform_status || ({0:"accepted",1:"cancelled",2:"checked_in",3:"new",4:"unknown"})[Number(order?.status)] || "unknown");
    if (!order || !["accepted","checked_in"].includes(platformStatus)) return fail("该OTA订单尚未接单、已取消/退款或平台状态未知，暂不能办理入住", 409);
    if (Math.max(0,Number(order.redeemed_rooms)||0) >= Math.max(1,Number(order.booked_rooms)||1)) return fail("该订单预订房间已全部在PMS登记入住",409);
    if (String(order.reserved_room || "") && String(order.reserved_room) !== roomId) return fail("该线上订单已预订到其他房间，不能在当前房间办理入住", 409);
    if (String(order.platform) !== channel) return fail("订单平台与收款渠道不一致", 409);
    orderRoomUnit = await db.prepare("SELECT id,slot_no FROM online_order_rooms WHERE order_no=?1 AND checkin_status='pending' ORDER BY slot_no LIMIT 1").bind(orderNo).first();
    if (!orderRoomUnit) return fail("该OTA订单没有待办理的房间单元，请刷新订单状态",409);
    finalDays = Math.max(1, Math.min(30, Number(order.days) || 1));
    fee = money(order.bottom_price);
    stdFee = money(Number(room.default_day_price) * finalDays);
  }

  const prepaidFee = isReserved ? money(Number(reservedStay?.fee) || 0) : 0;
  const prepaidDeposit = isReserved ? money(Number(reservedStay?.deposit) || 0) : 0;
  const grossFee = fee;
  const amountDue = mode === "online" ? fee : money(Math.max(0, fee - prepaidFee));
  const depositDue = money(Math.max(0, deposit));
  const totalDeposit = money(prepaidDeposit + depositDue);
  const now = hotelNow();
  const createdAt = `${now.date} ${now.time}`;
  const ledgerId = `L${crypto.randomUUID().replace(/-/g, "")}`;
  const operationId = `OP${crypto.randomUUID().replace(/-/g, "")}`;
  const requestedPeripherals = Array.isArray(body?.peripherals) ? body.peripherals : [];
  const peripheralMap = new Map();
  for (const item of requestedPeripherals) {
    const periId = String(item?.periId || "").trim();
    const qty = Math.trunc(Number(item?.qty));
    if (!periId || !Number.isInteger(qty) || qty < 1 || qty > 50) return fail("入住外设清单数量或编号无效");
    peripheralMap.set(periId, (peripheralMap.get(periId) || 0) + qty);
  }
  const rentedPeripherals = [];
  for (const [periId, qty] of peripheralMap) {
    if (qty > 50) return fail("同一种外设单次入住租借数量不能超过50件");
    const peri = await db.prepare("SELECT id,name,active,available FROM peripherals WHERE id=?1").bind(periId).first();
    if (!peri || !peri.active) return fail(`外设 ${periId} 不存在或已下架`, 409);
    if (Number(peri.available) < qty) return fail(`外设【${peri.name}】可借库存不足`, 409);
    rentedPeripherals.push({ periId, name: peri.name, qty, time: createdAt });
  }
  const stay = {
    guestName, idCard, phone, payMode: mode, channel,
    orderNo: order?.order_no || "", orderRoomId: orderRoomUnit?.id || "", orderSlotNo: orderRoomUnit?.slot_no || 0, stayType, days: finalDays, hours: finalHours,
    origDailyPaid: finalDays > 0 ? money(grossFee / finalDays) : grossFee,
    fee: grossFee, deposit: totalDeposit, checkinTime: createdAt, checkoutTime,
    peripherals: rentedPeripherals
  };
  const ledger = {
    id: ledgerId, date: shift.business_date, time: now.time, shift: shift.shift_name,
    roomId, guestName, idCard, payMode: mode, channel, otaPlatform: order?.platform || "", otaOrderNo: order?.order_no || "", otaRoomUnitId: orderRoomUnit?.id || "", bizType: "checkin",
    desc: (stayType === "hour" ? `钟点房 ${hours}小时 (${checkoutTime.slice(11)})` : `全日房 ${finalDays}天`) + (prepaidFee || prepaidDeposit ? `（预订转入住·已抵扣预收房费¥${prepaidFee}/押金¥${prepaidDeposit}）` : ""),
    stdFee: money(Math.max(0, stdFee - prepaidFee)), fee: amountDue, deposit: depositDue, cashier: user.displayName,
    auditStatus: mode === "online" ? "auto_exempt" : "pending", locked: false
  };
  const result = { ledgerId, roomId, businessDate: shift.business_date, shift: shift.shift_name, fee: ledger.fee, grossFee, deposit: ledger.deposit, prepaidFee, prepaidDeposit };
  // 入住全流程使用单个 D1 原子 batch。条件 UPDATE 未命中不会自动抛错，
  // 因此每项后续写入均由房态标记、订单核销状态及库存审计记录数量共同门控。
  const roomMarker=`checkin:${key}`;
  const orderRoom=roomId;
  const roomGate="EXISTS(SELECT 1 FROM rooms WHERE room_no=? AND status='occupied' AND stay_json=? AND updated_at=?)";
  const roomGateValues=[roomId,JSON.stringify(stay),roomMarker];
  const orderGate=order
    ? " AND EXISTS(SELECT 1 FROM online_order_rooms WHERE order_no=? AND checkin_operation_id=? AND room_no=?)"
    : "";
  const orderGateValues=order?[order.order_no,key,orderRoom]:[];
  const statements=[
    db.prepare(`UPDATE rooms SET status='occupied',stay_json=?1,today_day_price=default_day_price,
      today_hour_price=default_hour_price,max_check_in_days=1,updated_at=?2
      WHERE room_no=?3 AND status=?4 AND ${order ? "EXISTS(SELECT 1 FROM online_orders WHERE order_no=?5 AND platform_status IN ('accepted','checked_in') AND redeemed_rooms<booked_rooms AND (reserved_room='' OR reserved_room=?3) AND EXISTS(SELECT 1 FROM online_order_rooms WHERE order_no=?5 AND checkin_status='pending'))" : "1=1"}`)
      .bind(...(order
        ? [JSON.stringify(stay),roomMarker,roomId,isReserved?"reserved":"free",order.order_no]
        : [JSON.stringify(stay),roomMarker,roomId,isReserved?"reserved":"free"]))
  ];

  if(order){
    statements.push(
      db.prepare(`UPDATE online_order_rooms
        SET checkin_status='checked_in', room_no=?1, checkin_time=?2,
            checkin_operation_id=?3, updated_at=?2
        WHERE id=?4 AND order_no=?5 AND checkin_status='pending' AND EXISTS(${roomGate})`)
        .bind(orderRoom,createdAt,key,orderRoomUnit.id,order.order_no,...roomGateValues),
      db.prepare(`INSERT INTO online_order_room_history(
          id,order_no,order_room_id,event_type,old_room_no,new_room_no,event_time,operator_id,operator_name,operation_id,note
        )
        SELECT ?1,?2,id,'checkin','',room_no,?3,?4,?5,?6,'PMS办理入住'
        FROM online_order_rooms WHERE order_no=?2 AND checkin_operation_id=?6 AND room_no=?7`)
        .bind(`ota-room-checkin:${key}`,order.order_no,createdAt,user.id,user.displayName,key,orderRoom),
      db.prepare(`UPDATE online_orders SET
          redeemed_rooms=(SELECT COUNT(*) FROM online_order_rooms WHERE order_no=?1 AND checkin_status IN ('checked_in','checked_out')),
          used=CASE WHEN (SELECT COUNT(*) FROM online_order_rooms WHERE order_no=?1 AND checkin_status IN ('checked_in','checked_out'))>=booked_rooms THEN 1 ELSE 0 END,
          used_room=CASE WHEN trim(used_room)='' THEN ?2 ELSE used_room||'/'||?2 END,
          reserved_room=CASE WHEN reserved_room=?2 THEN '' ELSE reserved_room END,
          updated_at=?3
        WHERE order_no=?1 AND EXISTS(SELECT 1 FROM online_order_rooms WHERE order_no=?1 AND checkin_operation_id=?4)`)
        .bind(order.order_no,orderRoom,createdAt,key)
    );
  }

  for(const item of rentedPeripherals){
    statements.push(
      db.prepare(`UPDATE peripherals SET available=available-?1
        WHERE id=?2 AND active=1 AND available>=?1 AND ${roomGate}${orderGate}`)
        .bind(item.qty,item.periId,...roomGateValues,...orderGateValues),
      db.prepare(`INSERT INTO inventory_audit_events(event_id,event_kind,peripheral_name,quantity,operator_id,operator_name,operator_role,event_time,business_date,shift_name,payload_json)
        SELECT ?1,'checkin_borrow',?2,?3,?4,?5,?6,?7,?8,?9,?10 WHERE changes()=1`)
        .bind(`inventory:checkin:${key}:${item.periId}`,item.name,item.qty,user.id,user.displayName,user.role,createdAt,shift.business_date,shift.shift_name,JSON.stringify({roomId,periId:item.periId,qty:item.qty}))
    );
  }

  const stockEventIds=rentedPeripherals.map(item=>`inventory:checkin:${key}:${item.periId}`);
  const stockParamStart=order?16:13;
  const stockIdPlaceholders=stockEventIds.map((_,i)=>`?${stockParamStart+i}`).join(",")||"SELECT NULL WHERE 0";
  const commitGate=`EXISTS(SELECT 1 FROM rooms WHERE room_no=?10 AND status='occupied' AND stay_json=?11 AND updated_at=?12)`
    + (order ? " AND EXISTS(SELECT 1 FROM online_order_rooms WHERE order_no=?13 AND checkin_operation_id=?14 AND room_no=?15)" : "")
    + ` AND (SELECT COUNT(*) FROM inventory_audit_events WHERE event_id IN (${stockIdPlaceholders}))=?${stockParamStart+stockEventIds.length}`;
  const commitGateValues=[...roomGateValues,...orderGateValues,...stockEventIds,rentedPeripherals.length];

  statements.push(
    db.prepare(`INSERT INTO finance_business_operations(operation_id,idempotency_key,operation_type,ledger_id,room_id,operator_id,operator_name,operator_role,created_at,result_json)
      VALUES(?1,?2,CASE WHEN ${commitGate} THEN 'checkin' ELSE NULL END,?3,?4,?5,?6,?7,?8,?9)`)
      .bind(operationId,key,ledgerId,roomId,user.id,user.displayName,user.role,createdAt,JSON.stringify(result),...commitGateValues),
    db.prepare(`INSERT INTO ledger_records(id,biz_date,biz_time,shift,room_id,guest_name,id_card,pay_mode,channel,biz_type,description,std_fee,fee,deposit,cashier,audit_status,locked,phone,ota_platform,ota_order_no,ota_room_unit_id)
      SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,'checkin',?10,?11,?12,?13,?14,?15,0,json_extract((SELECT stay_json FROM rooms WHERE room_no=?5),'$.phone'),?17,?18,?19
      WHERE EXISTS(SELECT 1 FROM finance_business_operations WHERE idempotency_key=?16)`)
      .bind(ledgerId,shift.business_date,now.time,shift.shift_name,roomId,guestName,idCard,mode,channel,ledger.desc,ledger.stdFee,ledger.fee,ledger.deposit,user.displayName,ledger.auditStatus,key,order?.platform||'',order?.order_no||'',orderRoomUnit?.id||''),
    db.prepare(`INSERT INTO finance_audit_events(event_id,ledger_id,event_kind,amount,deposit,biz_date,shift_name,operator_id,operator_name,operator_role,created_at,payload_json)
      SELECT ?1,?2,'checkin_posted',?3,?4,?5,?6,?7,?8,?9,?10,?11
      WHERE EXISTS(SELECT 1 FROM ledger_records WHERE id=?2)`)
      .bind(`finance:${ledgerId}`,ledgerId,ledger.fee,ledger.deposit,shift.business_date,shift.shift_name,user.id,user.displayName,user.role,createdAt,JSON.stringify({roomId,payMode:mode,channel,prepaidFee,prepaidDeposit}))
  );

  for(let i=0;i<rentedPeripherals.length;i++){
    const item=rentedPeripherals[i];
    statements.push(db.prepare(`INSERT INTO peripheral_logs(id,log_type,log_time,target_type,target_no,guest_name,peri_name,action,qty,total_after,amount,operator,peri_id)
      SELECT ?1,'borrow',?2,'酒店',?3,?4,?5,'入住借出',?6,0,0,?7,?8
      WHERE EXISTS(SELECT 1 FROM inventory_audit_events WHERE event_id=?9)
        AND EXISTS(SELECT 1 FROM finance_business_operations WHERE idempotency_key=?10)`)
      .bind(`PB${key}_${i}`,createdAt,`${roomId}房`,guestName,item.name,item.qty,user.displayName,item.periId,stockEventIds[i],key));
  }

  statements.push(db.prepare(`INSERT INTO system_config(cfg_key,cfg_value,updated_at)
    SELECT 'syncVersion',?1,?2 WHERE EXISTS(SELECT 1 FROM finance_business_operations WHERE idempotency_key=?3)
    ON CONFLICT(cfg_key) DO UPDATE SET cfg_value=excluded.cfg_value,updated_at=excluded.updated_at`)
    .bind(JSON.stringify(String(Date.now())),createdAt,key));

  try{
    await db.batch(statements);
    const committed=await db.prepare("SELECT operation_type,result_json FROM finance_business_operations WHERE idempotency_key=?1").bind(key).first();
    if(!committed){
      return fail("房间、订单或外设库存状态已发生变化，入住未完成，数据库已回滚，请刷新后重试",409);
    }
    let saved={};try{saved=JSON.parse(committed.result_json||"{}");}catch{}
    return jsonResp({ok:true,...saved,stay,ledger});
  }catch(err){
    const replay=await db.prepare("SELECT operation_type,result_json FROM finance_business_operations WHERE idempotency_key=?1").bind(key).first().catch(()=>null);
    if(replay){let data={};try{data=JSON.parse(replay.result_json||"{}");}catch{}return jsonResp({ok:true,replay:true,...data});}
    console.error("服务端入住原子事务失败",err);
    return fail("入住未完成，数据库事务已回滚，请刷新房态后重试",409);
  }
}
