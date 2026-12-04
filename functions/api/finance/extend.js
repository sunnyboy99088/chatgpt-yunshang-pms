import { jsonResp, getAuthenticatedUser } from "../../_auth.js";
import { getActiveShift } from "../../_shift.js";
function hotelNow(){const p=new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Shanghai",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"}).formatToParts(new Date());const v=Object.fromEntries(p.map(x=>[x.type,x.value]));return {date:`${v.year}-${v.month}-${v.day}`,time:`${v.hour}:${v.minute}:${v.second}`};}
const money=n=>Math.round((Number(n)+Number.EPSILON)*100)/100;
const fail=(error,status=400)=>jsonResp({ok:false,error},status);
function addDays(date,days){const d=new Date(`${date}T12:00:00+08:00`);d.setDate(d.getDate()+days);return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;}
export async function onRequestPost(context){
 const user=await getAuthenticatedUser(context);if(!user)return fail("未登录或登录已过期",401);
 let body;try{body=await context.request.json();}catch{return fail("请求格式错误");}
 const roomId=String(body?.roomId||"").trim(),key=String(body?.idempotencyKey||"").trim(),mode=String(body?.payMode||"offline");
 if(!roomId||! /^[A-Za-z0-9_-]{12,100}$/.test(key))return fail("房间编号或幂等请求编号无效");
 if(!["offline","online"].includes(mode))return fail("续住方式无效");
 const db=context.env.DB;
 const prior=await db.prepare("SELECT operation_type,result_json FROM finance_business_operations WHERE idempotency_key=?1").bind(key).first();
 if(prior){if(prior.operation_type!=='extend')return fail("幂等请求编号已被其他业务使用，请刷新后重试",409);let x={};try{x=JSON.parse(prior.result_json||"{}");}catch{}return jsonResp({ok:true,replay:true,...x});}
 const room=await db.prepare("SELECT * FROM rooms WHERE room_no=?1").bind(roomId).first();
 if(!room||room.status!=="occupied"||!room.stay_json)return fail("房间当前不是有效入住状态",409);
 let stay;try{stay=JSON.parse(room.stay_json);}catch{return fail("入住资料异常，已阻止续住",409);}
 if(!stay.checkoutTime||!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(stay.checkoutTime))return fail("原退房时间异常",409);
 const days=Math.trunc(Number(body?.days));if(!Number.isInteger(days)||days<1||days>30)return fail("续住天数必须为1至30天");
 const now=hotelNow(),createdAt=`${now.date} ${now.time}`;
 const shift=await getActiveShift(db, user);
 if(!shift)return fail("系统正在自动计算当前班次，请刷新后重试",409);
 
 let channel="",fee=0,stdFee=0,order=null;
 if(mode==="offline"){
   const maxDays=Math.max(1,Math.min(30,Number(room.max_check_in_days)||1));
   if(days>maxDays)return fail(`当前房价最多允许续住${maxDays}天`,409);
   channel=String(body?.channel||"").trim();
   const ch=await db.prepare("SELECT name FROM payment_channels WHERE name=?1 AND channel_type='offline' AND enabled=1").bind(channel).first();
   if(!ch)return fail("收款渠道不存在或已停用",409);
   fee=money(Number(room.today_day_price)*days);stdFee=money(Number(room.default_day_price)*days);
 }else{
   const orderNo=String(body?.orderNo||"").trim();if(!orderNo)return fail("线上续住必须选择平台订单");
   order=await db.prepare("SELECT * FROM online_orders WHERE order_no=?1").bind(orderNo).first();
   const platformStatus=String(order?.platform_status||({0:"accepted",1:"cancelled",2:"checked_in",3:"new",4:"unknown"})[Number(order?.status)]||"unknown");
   if(!order||!["accepted","checked_in"].includes(platformStatus)||Number(order.redeemed_rooms||0)>=Number(order.booked_rooms||1)||String(order.reserved_room||""))return fail("线上续住订单无效、已取消/退款、房间已全部登记或已被预订",409);
   channel=String(body?.platform||"").trim();if(channel!==String(order.platform))return fail("订单平台与所选平台不一致",409);
   if(days!==Math.max(1,Math.min(30,Number(order.days)||1)))return fail("续住天数与平台订单不一致",409);
   fee=money(Number(order.bottom_price));stdFee=money(Number(room.default_day_price)*days);
   if(!(fee>=0&&fee<=100000))return fail("平台订单底价异常",409);
 }
 const oldCheckout=stay.checkoutTime,newCheckout=`${addDays(oldCheckout.slice(0,10),days)} 14:00`;
 const updatedStay={...stay,stayType:"day",days:(Math.max(0,Number(stay.days)||0)+days),fee:money((Number(stay.fee)||0)+fee),origDailyPaid:money(fee/days),checkoutTime:newCheckout};
 const ledgerId=`L${crypto.randomUUID().replace(/-/g,"")}`,operationId=`OP${crypto.randomUUID().replace(/-/g,"")}`;
 const ledger={id:ledgerId,date:shift.business_date,time:now.time,shift:shift.shift_name,roomId,guestName:String(stay.guestName||""),idCard:String(stay.idCard||""),payMode:mode,channel,bizType:"extend",desc:`${mode==="online"?"线上":"线下"}续住 ${days}天${order?` (${order.order_no})`:""} (至${newCheckout.slice(0,10)})`,stdFee,fee,deposit:0,cashier:user.displayName,auditStatus:mode==="online"?"auto_exempt":"pending",locked:false};
 const result={roomId,ledgerId,days,fee,newCheckout,stay:updatedStay,ledger,orderNo:order?.order_no||""};
 const roomMarker=`extend:${key}`;
 const orderRoom=roomId;
 const roomClaimSql=order
   ? "UPDATE rooms SET stay_json=?1,updated_at=?2 WHERE room_no=?3 AND status='occupied' AND stay_json=?4 AND EXISTS(SELECT 1 FROM online_orders WHERE order_no=?5 AND platform_status IN ('accepted','checked_in') AND redeemed_rooms<booked_rooms AND reserved_room='' AND EXISTS(SELECT 1 FROM online_order_rooms WHERE order_no=?5 AND checkin_status='pending'))"
   : "UPDATE rooms SET stay_json=?1,updated_at=?2 WHERE room_no=?3 AND status='occupied' AND stay_json=?4";
 const roomClaim=db.prepare(roomClaimSql);
 const statements=[
   order
     ? roomClaim.bind(JSON.stringify(updatedStay),roomMarker,roomId,room.stay_json,order.order_no)
     : roomClaim.bind(JSON.stringify(updatedStay),roomMarker,roomId,room.stay_json)
 ];
 if(order){
   statements.push(
     db.prepare(`UPDATE online_order_rooms SET checkin_status='checked_in',room_no=?1,checkin_time=?2,checkin_operation_id=?3,updated_at=?2
       WHERE id=(SELECT id FROM online_order_rooms WHERE order_no=?4 AND checkin_status='pending' ORDER BY slot_no LIMIT 1)
         AND EXISTS(SELECT 1 FROM rooms WHERE room_no=?5 AND status='occupied' AND stay_json=?6 AND updated_at=?7)`)
       .bind(roomId,createdAt,key,order.order_no,roomId,JSON.stringify(updatedStay),roomMarker),
     db.prepare(`INSERT INTO online_order_room_history(id,order_no,order_room_id,event_type,old_room_no,new_room_no,event_time,operator_id,operator_name,operation_id,note)
       SELECT ?1,?2,id,'checkin',room_no,room_no,?3,?4,?5,?6,'线上订单续住关联当前在住房间；不重复创建房间入住'
       FROM online_order_rooms WHERE order_no=?2 AND checkin_operation_id=?6`)
       .bind(`ota-room-extend:${key}`,order.order_no,createdAt,user.id,user.displayName,key),
     db.prepare(`UPDATE online_orders SET
       redeemed_rooms=(SELECT COUNT(*) FROM online_order_rooms WHERE order_no=?1 AND checkin_status IN ('checked_in','checked_out')),
       used=CASE WHEN (SELECT COUNT(*) FROM online_order_rooms WHERE order_no=?1 AND checkin_status IN ('checked_in','checked_out'))>=booked_rooms THEN 1 ELSE 0 END,
       used_room=CASE WHEN trim(used_room)='' THEN ?2 ELSE used_room||'/'||?2 END,updated_at=?3
       WHERE order_no=?1 AND EXISTS(SELECT 1 FROM online_order_rooms WHERE order_no=?1 AND checkin_operation_id=?4)`)
       .bind(order.order_no,orderRoom,createdAt,key)
   );
 }
 const orderGate=order
   ? " AND EXISTS(SELECT 1 FROM online_order_rooms WHERE order_no=? AND checkin_operation_id=? AND room_no=?)"
   : "";
 const gateParams=order?[order.order_no,key,orderRoom]:[];
 const roomGateSql="EXISTS(SELECT 1 FROM rooms WHERE room_no=? AND status='occupied' AND stay_json=? AND updated_at=?)";
 const gateValues=[roomId,JSON.stringify(updatedStay),roomMarker];
 statements.push(
   db.prepare(`INSERT INTO finance_business_operations(operation_id,idempotency_key,operation_type,ledger_id,room_id,operator_id,operator_name,operator_role,created_at,result_json)
     SELECT ?1,?2,'extend',?3,?4,?5,?6,?7,?8,?9 WHERE ${roomGateSql}${orderGate}`)
     .bind(operationId,key,ledgerId,roomId,user.id,user.displayName,user.role,createdAt,JSON.stringify(result),...gateValues,...gateParams),
   db.prepare(`INSERT INTO ledger_records(id,biz_date,biz_time,shift,room_id,guest_name,id_card,pay_mode,channel,biz_type,description,std_fee,fee,deposit,cashier,audit_status,locked,phone)
     SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,'extend',?10,?11,?12,0,?13,?14,0,json_extract((SELECT stay_json FROM rooms WHERE room_no=?5),'$.phone') WHERE ${roomGateSql}${orderGate}`)
     .bind(ledgerId,shift.business_date,now.time,shift.shift_name,roomId,ledger.guestName,ledger.idCard,mode,channel,ledger.desc,stdFee,fee,user.displayName,ledger.auditStatus,...gateValues,...gateParams),
   db.prepare(`INSERT INTO finance_audit_events(event_id,ledger_id,event_kind,amount,deposit,biz_date,shift_name,operator_id,operator_name,operator_role,created_at,payload_json)
     SELECT ?1,?2,'extension_posted',?3,0,?4,?5,?6,?7,?8,?9,?10 WHERE ${roomGateSql}${orderGate}`)
     .bind(`finance:${ledgerId}`,ledgerId,fee,shift.business_date,shift.shift_name,user.id,user.displayName,user.role,createdAt,JSON.stringify({roomId,days,mode,orderNo:order?.order_no||"",oldCheckout,newCheckout}),...gateValues,...gateParams)
 );
 try{
   statements.push(db.prepare(`INSERT INTO system_config(cfg_key,cfg_value,updated_at)
     SELECT 'syncVersion',?1,?2 WHERE EXISTS(SELECT 1 FROM finance_business_operations WHERE idempotency_key=?3)
     ON CONFLICT(cfg_key) DO UPDATE SET cfg_value=excluded.cfg_value,updated_at=excluded.updated_at`)
     .bind(JSON.stringify(String(Date.now())),createdAt,key));

   await db.batch(statements);
   const committed=await db.prepare("SELECT operation_type,result_json FROM finance_business_operations WHERE idempotency_key=?1").bind(key).first();
   if(!committed)return fail(order?"线上订单或房间状态已发生变化，续住未完成，请刷新后重试":"房间入住信息已发生变化，续住未完成，请刷新后重试",409);
   let saved={};try{saved=JSON.parse(committed.result_json||"{}");}catch{}
   return jsonResp({ok:true,...saved});
 }catch(err){
   const replay=await db.prepare("SELECT operation_type,result_json FROM finance_business_operations WHERE idempotency_key=?1").bind(key).first().catch(()=>null);
   if(replay){let x={};try{x=JSON.parse(replay.result_json||"{}");}catch{}return jsonResp({ok:true,replay:true,...x});}
   console.error("服务端续住事务失败",err);
   return fail("续住记账未完成，数据库已回滚，请刷新房态确认后重试",409);
 }
}
