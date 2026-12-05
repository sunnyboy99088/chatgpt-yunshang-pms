import { jsonResp, getAuthenticatedUser } from "../../_auth.js";
import { getActiveShift } from "../../_shift.js";
const fail=(error,status=400)=>jsonResp({ok:false,error},status);
const txt=(v,n=300)=>String(v??"").trim().slice(0,n), num=v=>Math.trunc(Number(v));
function rentalShift(rentTime){const [date,time="00:00:00"]=String(rentTime||"").split(" ");const hour=Number(time.slice(0,2));if(hour>=21)return {date,shift:"夜班"};if(hour<9){const d=new Date(date+"T00:00:00Z");d.setUTCDate(d.getUTCDate()-1);return {date:d.toISOString().slice(0,10),shift:"夜班"};}return {date,shift:"白班"};}
function nowCN(){const p=new Intl.DateTimeFormat("en-CA",{timeZone:"Asia/Shanghai",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"}).formatToParts(new Date());const x=Object.fromEntries(p.map(a=>[a.type,a.value]));return {date:`${x.year}-${x.month}-${x.day}`,time:`${x.hour}:${x.minute}:${x.second}`};}
export async function onRequestPost(c){
 const u=await getAuthenticatedUser(c);if(!u)return fail("未登录或登录已过期",401);
 let b;try{b=await c.request.json();}catch{return fail("请求格式错误");}
 const db=c.env.DB,action=txt(b.action,40),key=txt(b.idempotencyKey,100);
 if(!/^[A-Za-z0-9_-]{12,100}$/.test(key))return fail("幂等请求编号无效");
 const eventId=`inventory:${key}`,old=await db.prepare("SELECT payload_json FROM inventory_audit_events WHERE event_id=?1").bind(eventId).first();
 if(old){let x={};try{x=JSON.parse(old.payload_json||"{}");}catch{}return jsonResp({ok:true,replay:true,...x});}
 const shift=await getActiveShift(db, u);if(!shift)return fail("系统正在自动计算当前班次，请刷新后重试",409);
 const t=nowCN(),at=`${t.date} ${t.time}`,id=txt(b.periId,100),qty=num(b.qty),admin=u.role==="admin",manager=admin||u.role==="director";
 if(["stock_adjust","delete_peripheral"].includes(action)&&!manager)return fail("仅主管及超级管理员可执行该操作",403);
 if(["send_repair","damage_repair","damage_to_repair"].includes(action)&&!manager)return fail("仅主管及超级管理员可执行该操作",403);
 const p=await db.prepare("SELECT * FROM peripherals WHERE id=?1").bind(id).first();
 const audit=(kind,name,n,payload)=>db.prepare(`INSERT INTO inventory_audit_events(event_id,event_kind,peripheral_name,quantity,operator_id,operator_name,operator_role,event_time,business_date,shift_name,payload_json) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)`).bind(eventId,kind,name||"",n||0,u.id,u.displayName,u.role,at,shift.business_date,shift.shift_name,JSON.stringify(payload));
 const log=(name,act,n,total,target="",no="",guest="",amount=0,periId=id)=>{const text=String(act||"");const isBorrow=/借出|入住借出|归还|报损/.test(text);return db.prepare(`INSERT INTO peripheral_logs(id,log_type,log_time,target_type,target_no,guest_name,peri_name,action,qty,total_after,amount,operator,peri_id,peri_img_snapshot) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,COALESCE((SELECT id FROM peripherals WHERE id=?13 LIMIT 1),''),COALESCE((SELECT img_data FROM peripherals WHERE id=?13 LIMIT 1),''))`).bind(`PL${crypto.randomUUID().replace(/-/g,"")}`,isBorrow?"borrow":"stock",at,target,no,guest,name,text,n,total,Number(amount)||0,u.displayName,periId);};
 try{
  if(action==="stock_damage"){
   if(!p)return fail("外设不存在",404);
   if(!Number.isInteger(qty)||qty<1||qty>50)return fail("报损数量无效");
   const fault=txt(b.fault,500);
   if(!fault)return fail("报损必须填写故障说明");
   if(num(p.available)<qty)return fail("当前可借库存不足，无法报损",409);
   const damageId="PI"+crypto.randomUUID().replace(/-/g,"");
   const expectedAvailable=num(p.available)-qty,expectedDamaged=num(p.damaged)+qty;
   const statements=[
    db.prepare("UPDATE peripherals SET available=available-?1,damaged=damaged+?1,updated_at=?2 WHERE id=?3 AND available>=?1").bind(qty,at,id),
    db.prepare("INSERT INTO peripheral_incidents(id,incident_type,peri_id,peri_name,qty,source_label,guest_name,fault,status,created_time,operator) SELECT ?1,'damage',?2,?3,?4,'外设库存管理','',?5,'pending',?6,?7 WHERE EXISTS(SELECT 1 FROM peripherals WHERE id=?2 AND available=?8 AND damaged=?9)").bind(damageId,id,p.name,qty,fault,at,u.displayName,expectedAvailable,expectedDamaged),
    log(p.name,"库存报损："+fault,qty,p.total,"库存","外设库存管理"),
    db.prepare("INSERT INTO inventory_audit_events(event_id,event_kind,peripheral_name,quantity,operator_id,operator_name,operator_role,event_time,business_date,shift_name,payload_json) SELECT ?1,'stock_damage',?2,?3,?4,?5,?6,?7,?8,?9,?10 WHERE EXISTS(SELECT 1 FROM peripherals WHERE id=?11 AND available=?12 AND damaged=?13) AND EXISTS(SELECT 1 FROM peripheral_incidents WHERE id=?14 AND status='pending')").bind(eventId,p.name,qty,u.id,u.displayName,u.role,at,shift.business_date,shift.shift_name,JSON.stringify({damageId,fault}),id,expectedAvailable,expectedDamaged,damageId)
   ];
   try{await db.batch(statements);const saved=await db.prepare("SELECT event_id FROM inventory_audit_events WHERE event_id=?1").bind(eventId).first();if(!saved)return fail("库存状态已变化，报损未完成，请刷新后重试",409);return jsonResp({ok:true,action,damageId});}
   catch(err){console.error("库存报损事务失败",err);return fail("库存报损未完成，库存与报损记录已回滚，请刷新后重试",409);}
  }
  if(action==="room_borrow"||action==="room_return"||action==="room_damage"){
   const roomId=txt(b.roomId,80),r=await db.prepare("SELECT id,status,stay_json FROM rooms WHERE room_no=?1").bind(roomId).first();
   if(!r||r.status!=="occupied"||!r.stay_json)return fail("房间当前没有有效入住记录",409);
   if(!p)return fail("外设不存在",404);
   let stay;try{stay=JSON.parse(r.stay_json);}catch{return fail("入住资料异常",409);}
   const arr=Array.isArray(stay.peripherals)?stay.peripherals:[],ix=arr.findIndex(x=>String(x.periId)===id);
   if(!Number.isInteger(qty)||qty<1||qty>50)return fail("数量无效");
   if(action==="room_borrow"&&!p.active)return fail("外设已下架");
   if(action!=="room_borrow"&&(ix<0||qty>num(arr[ix].qty)))return fail("房间在借数量不足",409);
   const fault=action==="room_damage"?txt(b.fault,500):"";
   if(action==="room_damage"&&!fault)return fail("报损必须填写故障说明");
   if(action==="room_borrow"){if(ix>=0)arr[ix].qty=num(arr[ix].qty)+qty;else arr.push({periId:id,name:p.name,category:p.category||"",qty,time:at});}
   else{arr[ix].qty-=qty;if(arr[ix].qty<=0)arr.splice(ix,1);}
   stay.peripherals=arr;
   const marker=`peripheral:${key}`,damageId=action==="room_damage"?`PI${crypto.randomUUID().replace(/-/g,"")}`:"";
   const act=action==="room_borrow"?"借出":action==="room_return"?"归还":`损坏报损：${fault}`;
   const expectedAvailable=num(p.available)+(action==="room_borrow"?-qty:action==="room_return"?qty:0);
   const expectedDamaged=num(p.damaged)+(action==="room_damage"?qty:0);
   const statements=[
    db.prepare("UPDATE rooms SET stay_json=?1,updated_at=?2 WHERE room_no=?3 AND status='occupied' AND stay_json=?4")
      .bind(JSON.stringify(stay),marker,roomId,r.stay_json)
   ];
   if(action==="room_borrow")statements.push(db.prepare("UPDATE peripherals SET available=available-?1 WHERE id=?2 AND active=1 AND available>=?1").bind(qty,id));
   if(action==="room_return")statements.push(db.prepare("UPDATE peripherals SET available=available+?1 WHERE id=?2").bind(qty,id));
   if(action==="room_damage"){
    statements.push(db.prepare("UPDATE peripherals SET damaged=damaged+?1 WHERE id=?2").bind(qty,id));
    statements.push(db.prepare(`INSERT INTO peripheral_incidents(id,incident_type,peri_id,peri_name,qty,source_label,guest_name,fault,status,created_time,operator)
      SELECT ?1,'damage',?2,?3,?4,?5,?6,?7,'pending',?8,?9
      WHERE EXISTS(SELECT 1 FROM rooms WHERE room_no=?10 AND status='occupied' AND updated_at=?11)`)
      .bind(damageId,id,p.name,qty,`酒店 ${roomId}房`,txt(stay.guestName),fault,at,u.displayName,roomId,marker));
   }
   statements.push(log(p.name,act,qty,p.total,"酒店",`${roomId}房`,txt(stay.guestName)));
   statements.push(db.prepare(`INSERT INTO inventory_audit_events(event_id,event_kind,peripheral_name,quantity,operator_id,operator_name,operator_role,event_time,business_date,shift_name,payload_json)
    SELECT ?1,CASE WHEN EXISTS(SELECT 1 FROM rooms WHERE room_no=?2 AND status='occupied' AND updated_at=?3)
      AND EXISTS(SELECT 1 FROM peripherals WHERE id=?4 AND available=?5 AND damaged=?6)
      THEN ?7 ELSE NULL END,?8,?9,?10,?11,?12,?13,?14,?15,?16`)
    .bind(eventId,roomId,marker,id,expectedAvailable,expectedDamaged,action,p.name,qty,u.id,u.displayName,u.role,at,shift.business_date,shift.shift_name,JSON.stringify({roomId,guestName:stay.guestName,damageId})));
   try{
    await db.batch(statements);
    const saved=await db.prepare("SELECT event_id FROM inventory_audit_events WHERE event_id=?1").bind(eventId).first();
    if(!saved)return fail("房间或库存状态已变化，外设操作未完成，请刷新后重试",409);
    return jsonResp({ok:true,action,room:{id:roomId,stay}});
   }catch(err){
    console.error("房间外设原子事务失败",err);
    return fail("外设操作未完成，房间、库存和报损记录均已回滚，请刷新后重试",409);
   }
  }
  if(action==="cafe_borrow"){
   if(b.bulk===true&&!manager)return fail("网吧外设批量租借仅主管及超级管理员可办理",403);
   const guest=txt(b.guestName,100),machine=txt(b.machineNo,50),card=txt(b.idCard,30).toUpperCase(),phone=txt(b.phone,30),channel=txt(b.channel,80),rent=Number(b.rentFee),deposit=Number(b.deposit||0);
   if(!p||!p.active||!guest||!machine||!/^[0-9]{17}[0-9X]$/.test(card)||!/^1[3-9]\d{9}$/.test(phone)||!channel||!Number.isInteger(qty)||qty<1||qty>50||!Number.isFinite(rent)||rent<0||rent>Number(p.rent_fee||0)*qty||!Number.isFinite(deposit)||deposit<0||deposit>100000)return fail("网吧租借资料无效");
   const channelRow=await db.prepare("SELECT name FROM payment_channels WHERE name=?1 AND channel_type='offline' AND enabled=1").bind(channel).first();
   if(!channelRow)return fail("网吧租借收款渠道不存在或已停用",409);
   const rentalId=`CF${crypto.randomUUID().replace(/-/g,"")}`,expectedAvailable=num(p.available)-qty;
   const statements=[
    db.prepare("UPDATE peripherals SET available=available-?1 WHERE id=?2 AND active=1 AND available>=?1").bind(qty,id),
    db.prepare(`INSERT INTO cafe_rentals(id,guest_name,id_card,phone,machine_no,peri_id,peri_name,qty,rent_fee,deposit,channel,rent_time,operator)
      SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13
      WHERE EXISTS(SELECT 1 FROM peripherals WHERE id=?6 AND available=?14)`)
      .bind(rentalId,guest,card,phone,machine,id,p.name,qty,Math.round(rent*100)/100,Math.round(deposit*100)/100,channel,at,u.displayName,expectedAvailable),
    db.prepare("INSERT INTO cafe_rental_finance_events(event_id,rental_id,event_kind,amount,deposit,channel,biz_date,shift_name,created_at,handover_id,guest_name,machine_no,peri_name,qty,operator) VALUES(?1,?2,'rental_posted',?3,?4,?5,?6,?7,?8,'',?9,?10,?11,?12,?13)").bind('cafe-rental:'+rentalId+':posted',rentalId,Math.round(rent*100)/100,Math.round(deposit*100)/100,channel,shift.business_date,shift.shift_name,at,guest,machine,p.name,qty,u.displayName),
    log(p.name,"借出",qty,p.total,"网吧",`${machine}机`,guest,rent),
    db.prepare(`INSERT INTO inventory_audit_events(event_id,event_kind,peripheral_name,quantity,operator_id,operator_name,operator_role,event_time,business_date,shift_name,payload_json)
      SELECT ?1,CASE WHEN EXISTS(SELECT 1 FROM peripherals WHERE id=?2 AND available=?3)
        AND EXISTS(SELECT 1 FROM cafe_rentals WHERE id=?4) THEN ?5 ELSE NULL END,?6,?7,?8,?9,?10,?11,?12,?13,?14`)
      .bind(eventId,id,expectedAvailable,rentalId,action,p.name,qty,u.id,u.displayName,u.role,at,shift.business_date,shift.shift_name,JSON.stringify({rentalId,guest,machine,rent,deposit}))
   ];
   try{
    await db.batch(statements);
    const saved=await db.prepare("SELECT event_id FROM inventory_audit_events WHERE event_id=?1").bind(eventId).first();
    if(!saved)return fail("库存已变化，租借未完成，请刷新后重试",409);
    const versionRow=await db.prepare("SELECT cfg_value FROM system_config WHERE cfg_key='syncVersion'").first();
    let version=String(versionRow?.cfg_value||"");try{version=JSON.parse(version);}catch{}
    return jsonResp({ok:true,rental:{id:rentalId,guestName:guest,idCard:card,phone,machineNo:machine,periId:id,periName:p.name,qty,rentFee:Math.round(rent*100)/100,deposit:Math.round(deposit*100)/100,channel,rentTime:at,operator:u.displayName},
      peripheral:{id,available:expectedAvailable},
      financeEvent:{eventId:'cafe-rental:'+rentalId+':posted',rentalId,eventKind:'rental_posted',amount:Math.round(rent*100)/100,deposit:Math.round(deposit*100)/100,channel,bizDate:shift.business_date,shiftName:shift.shift_name,createdAt:at,handoverId:'',guestName:guest,machineNo:machine,periName:p.name,qty,operator:u.displayName},
      version});
   }catch(err){console.error("网吧外设租借事务失败",err);return fail("租借未完成，库存、租赁记录和流水均已回滚，请刷新后重试",409);}
  }
  if(action==="cafe_return"||action==="cafe_damage"){
   if(!manager)return fail("网吧外设归还及报损仅主管及超级管理员可办理",403);
   const rid=txt(b.rentalId,100),cf=await db.prepare("SELECT * FROM cafe_rentals WHERE id=?1").bind(rid).first();
   if(!cf)return fail("网吧租赁记录不存在",404);
   const n=qty||num(cf.qty);
   if(!Number.isInteger(n)||n<1||n>num(cf.qty))return fail("归还数量无效");
   const fault=action==="cafe_damage"?txt(b.fault,500):"";
   if(action==="cafe_damage"&&!fault)return fail("报损必须填写故障说明");
   const full=n===num(cf.qty),incidentId=action==="cafe_damage"?"PI"+crypto.randomUUID().replace(/-/g,""):"";
   const pp=await db.prepare("SELECT * FROM peripherals WHERE id=?1").bind(cf.peri_id).first();
   if(!pp)return fail("外设不存在",404);
   const expectedAvailable=num(pp.available)+(action==="cafe_return"?n:0);
   const expectedDamaged=num(pp.damaged)+(action==="cafe_damage"?n:0);
   const statements=[full
    ?db.prepare("DELETE FROM cafe_rentals WHERE id=?1 AND qty=?2").bind(rid,cf.qty)
    :db.prepare("UPDATE cafe_rentals SET qty=qty-?1 WHERE id=?2 AND qty=?3").bind(n,rid,cf.qty)];
   if(action==="cafe_return")statements.push(db.prepare("UPDATE peripherals SET available=available+?1 WHERE id=?2").bind(n,cf.peri_id));
   else{
    statements.push(db.prepare("UPDATE peripherals SET damaged=damaged+?1 WHERE id=?2").bind(n,cf.peri_id));
    statements.push(db.prepare("INSERT INTO peripheral_incidents(id,incident_type,peri_id,peri_name,qty,source_label,guest_name,fault,status,created_time,operator) SELECT ?1,'damage',?2,?3,?4,?5,?6,?7,'pending',?8,?9 WHERE "+(full?"NOT EXISTS(SELECT 1 FROM cafe_rentals WHERE id=?10)":"EXISTS(SELECT 1 FROM cafe_rentals WHERE id=?10 AND qty=?11)")).bind(...(full?[incidentId,cf.peri_id,cf.peri_name,n,"网吧 "+cf.machine_no+"机",cf.guest_name,fault,at,u.displayName,rid]:[incidentId,cf.peri_id,cf.peri_name,n,"网吧 "+cf.machine_no+"机",cf.guest_name,fault,at,u.displayName,rid,num(cf.qty)-n])));
   }
   const rentalPosted=await db.prepare("SELECT event_id FROM cafe_rental_finance_events WHERE rental_id=?1 AND event_kind IN ('rental_posted','legacy_rental_posted') LIMIT 1").bind(rid).first();
   if(!rentalPosted){
    const originalShift=rentalShift(cf.rent_time);
    statements.push(db.prepare(`INSERT INTO cafe_rental_finance_events(event_id,rental_id,event_kind,amount,deposit,channel,biz_date,shift_name,created_at,handover_id,guest_name,machine_no,peri_name,qty,operator)
      SELECT ?1,?2,'legacy_rental_posted',?3,?4,?5,?6,?7,?8,
        COALESCE((SELECT handover_id FROM shift_handover_records WHERE biz_date=?6 AND shift_name=?7 AND created_at>=?9 ORDER BY created_at DESC LIMIT 1),''),?10,?11,?12,?13,?14`)
      .bind('cafe-rental:'+rid+':legacy-posted',rid,Number(cf.rent_fee||0),Number(cf.deposit||0),cf.channel,originalShift.date,originalShift.shift,cf.rent_time,cf.rent_time,cf.guest_name,cf.machine_no,cf.peri_name,Number(cf.qty||0),cf.operator));
   }
   if(full&&action==="cafe_return"&&Number(cf.deposit||0)>0){
    statements.push(db.prepare("INSERT INTO cafe_rental_finance_events(event_id,rental_id,event_kind,amount,deposit,channel,biz_date,shift_name,created_at,handover_id,guest_name,machine_no,peri_name,qty,operator) VALUES(?1,?2,'deposit_refunded',0,?3,?4,?5,?6,?7,'',?8,?9,?10,?11,?12)")
      .bind('cafe-rental:'+rid+':deposit-refund',rid,-Number(cf.deposit),cf.channel,shift.business_date,shift.shift_name,at,cf.guest_name,cf.machine_no,cf.peri_name,n,u.displayName));
   }
   statements.push(log(cf.peri_name,action==="cafe_return"?"归还":"损坏报损："+fault,n,num(pp.total),"网吧",cf.machine_no+"机",cf.guest_name,0,cf.peri_id));
   const gate=action==="cafe_damage"
    ? "AND EXISTS(SELECT 1 FROM peripheral_incidents WHERE id=?5)"
    : "";
   const auditBinds=action==="cafe_damage"
    ? [eventId,cf.peri_id,expectedAvailable,expectedDamaged,incidentId,action,cf.peri_name,n,u.id,u.displayName,u.role,at,shift.business_date,shift.shift_name,JSON.stringify({rentalId:rid,incidentId,remainingQty:num(cf.qty)-n})]
    : [eventId,cf.peri_id,expectedAvailable,expectedDamaged,action,cf.peri_name,n,u.id,u.displayName,u.role,at,shift.business_date,shift.shift_name,JSON.stringify({rentalId:rid,remainingQty:num(cf.qty)-n})];
   statements.push(db.prepare("INSERT INTO inventory_audit_events(event_id,event_kind,peripheral_name,quantity,operator_id,operator_name,operator_role,event_time,business_date,shift_name,payload_json) SELECT ?1,CASE WHEN EXISTS(SELECT 1 FROM peripherals WHERE id=?2 AND available=?3 AND damaged=?4) "+gate+" THEN ?"+(action==="cafe_damage"?"6":"5")+" ELSE NULL END,?"+(action==="cafe_damage"?"7":"6")+",?"+(action==="cafe_damage"?"8":"7")+",?"+(action==="cafe_damage"?"9":"8")+",?"+(action==="cafe_damage"?"10":"9")+",?"+(action==="cafe_damage"?"11":"10")+",?"+(action==="cafe_damage"?"12":"11")+",?"+(action==="cafe_damage"?"13":"12")+",?"+(action==="cafe_damage"?"14":"13")+",?"+(action==="cafe_damage"?"15":"14")).bind(...auditBinds));
   try{
    await db.batch(statements);
    const saved=await db.prepare("SELECT event_id FROM inventory_audit_events WHERE event_id=?1").bind(eventId).first();
    if(!saved)return fail("租赁或库存状态已变化，操作未完成，请刷新后重试",409);
    return jsonResp({ok:true,remainingQty:num(cf.qty)-n,incidentId});
   }catch(err){console.error("网吧外设归还/报损事务失败",err);return fail("操作未完成，租赁、库存、报损记录和流水均已回滚，请刷新后重试",409);}
  }
  if(action==="stock_adjust"){
   if(!p)return fail("外设不存在",404);
   const dir=b.direction==="add"?"add":"sub",reason=txt(b.reason,300);
   if(!reason||!Number.isInteger(qty)||qty<1)return fail("调整数量和原因不能为空");
   if(dir==="sub"&&(num(p.total)<qty||num(p.available)<qty))return fail("减库不能影响在借、维修或报损设备",409);
   const delta=dir==="add"?qty:-qty,total=num(p.total)+delta,available=num(p.available)+delta;
   const q=dir==="add"
    ?"UPDATE peripherals SET total=total+?1,available=available+?1,updated_at=?2 WHERE id=?3"
    :"UPDATE peripherals SET total=total-?1,available=available-?1,updated_at=?2 WHERE id=?3 AND total>=?1 AND available>=?1";
   const statements=[
    db.prepare(q).bind(qty,at,id),
    log(p.name,`${dir==="add"?"补库":"减库"}（${reason}）`,delta,total),
    db.prepare(`INSERT INTO inventory_audit_events(event_id,event_kind,peripheral_name,quantity,operator_id,operator_name,operator_role,event_time,business_date,shift_name,payload_json)
     SELECT ?1,CASE WHEN EXISTS(SELECT 1 FROM peripherals WHERE id=?2 AND total=?3 AND available=?4)
      THEN ?5 ELSE NULL END,?6,?7,?8,?9,?10,?11,?12,?13,?14`)
     .bind(eventId,id,total,available,action,p.name,delta,u.id,u.displayName,u.role,at,shift.business_date,shift.shift_name,JSON.stringify({reason,total,available}))
   ];
   try{
    await db.batch(statements);
    const saved=await db.prepare("SELECT event_id FROM inventory_audit_events WHERE event_id=?1").bind(eventId).first();
    if(!saved)return fail("库存状态已变化，调整未完成，请刷新后重试",409);
    return jsonResp({ok:true,peripheral:{id,total,available}});
   }catch(err){console.error("外设库存调整事务失败",err);return fail("库存调整未完成，库存与流水均已回滚，请刷新后重试",409);}
  }
  if(action==="send_repair"){
   if(!manager)return fail("仅主管及超级管理员可送修",403);
   if(!p||!Number.isInteger(qty)||qty<1)return fail("外设或数量无效");
   const fault=txt(b.fault,500),contact=txt(b.contact,200),address=txt(b.address,300);
   if(!fault||!contact||!address)return fail("送修资料不完整");
   if(num(p.available)<qty)return fail("可借库存不足",409);
   const iid=`PI${crypto.randomUUID().replace(/-/g,"")}`,expectedAvailable=num(p.available)-qty,expectedRepair=num(p.repair)+qty;
   const statements=[
    db.prepare("UPDATE peripherals SET available=available-?1,repair=repair+?1,updated_at=?2 WHERE id=?3 AND available>=?1").bind(qty,id,at),
    db.prepare(`INSERT INTO peripheral_incidents(id,incident_type,peri_id,peri_name,qty,fault,contact,address,status,created_time,operator)
      SELECT ?1,'repair',?2,?3,?4,?5,?6,?7,'pending',?8,?9
      WHERE EXISTS(SELECT 1 FROM peripherals WHERE id=?2 AND available=?10 AND repair=?11)`)
      .bind(iid,id,p.name,qty,fault,contact,address,at,u.displayName,expectedAvailable,expectedRepair),
    log(p.name,`送返厂维修（${fault}）`,0,p.total),
    db.prepare(`INSERT INTO inventory_audit_events(event_id,event_kind,peripheral_name,quantity,operator_id,operator_name,operator_role,event_time,business_date,shift_name,payload_json)
      SELECT ?1,CASE WHEN EXISTS(SELECT 1 FROM peripherals WHERE id=?2 AND available=?3 AND repair=?4)
       AND EXISTS(SELECT 1 FROM peripheral_incidents WHERE id=?5) THEN ?6 ELSE NULL END,?7,?8,?9,?10,?11,?12,?13,?14,?15`)
      .bind(eventId,id,expectedAvailable,expectedRepair,iid,action,p.name,qty,u.id,u.displayName,u.role,at,shift.business_date,shift.shift_name,JSON.stringify({incidentId:iid}))
   ];
   try{
    await db.batch(statements);
    const saved=await db.prepare("SELECT event_id FROM inventory_audit_events WHERE event_id=?1").bind(eventId).first();
    if(!saved)return fail("库存状态已变化，送修未完成，请刷新后重试",409);
    return jsonResp({ok:true,incidentId:iid});
   }catch(err){console.error("外设送修事务失败",err);return fail("送修未完成，库存、维修单和流水均已回滚，请刷新后重试",409);}
  }
  if(["damage_repair","damage_to_repair","finish_repair"].includes(action)){
   if(!manager)return fail("仅主管及超级管理员可处理维修",403);
   const iid=txt(b.incidentId,100),inc=await db.prepare("SELECT * FROM peripheral_incidents WHERE id=?1 AND status IN ('pending','repairing')").bind(iid).first();
   if(!inc)return fail("记录不存在或已处理",404);
   const pp=await db.prepare("SELECT * FROM peripherals WHERE id=?1").bind(inc.peri_id).first();if(!pp)return fail("外设不存在",404);
   if(action==="damage_to_repair"){
    if(inc.incident_type!=="damage")return fail("只有报损记录可以转入返厂维修",409);
    if(inc.status!=="pending")return fail("只有待处理报损记录可以转入返厂维修",409);
    const fault=txt(b.fault||inc.fault,500),contact=txt(b.contact,200),address=txt(b.address,300),q=num(inc.qty);
    if(!fault||!contact||!address)return fail("返厂资料不完整");
    if(!Number.isInteger(q)||q<1||num(pp.damaged)<q)return fail("待处理报损库存不足，已阻止转返厂，请先核对库存",409);
    const newId="PI"+crypto.randomUUID().replace(/-/g,""),expectedDamaged=num(pp.damaged)-q,expectedRepair=num(pp.repair)+q;
    const statements=[
     db.prepare("UPDATE peripheral_incidents SET status='transferred',handle_note=?1 WHERE id=?2 AND incident_type='damage' AND status='pending'").bind(fault,iid),
     db.prepare("UPDATE peripherals SET repair=repair+?1,damaged=damaged-?1,updated_at=?2 WHERE id=?3 AND damaged>=?1").bind(q,at,inc.peri_id),
     db.prepare("INSERT INTO peripheral_incidents(id,incident_type,peri_id,peri_name,qty,fault,contact,address,status,created_time,operator) SELECT ?1,'repair',?2,?3,?4,?5,?6,?7,'pending',?8,?9 WHERE EXISTS(SELECT 1 FROM peripheral_incidents WHERE id=?10 AND status='transferred') AND EXISTS(SELECT 1 FROM peripherals WHERE id=?2 AND damaged=?11 AND repair=?12)").bind(newId,inc.peri_id,inc.peri_name,q,fault,contact,address,at,u.displayName,iid,expectedDamaged,expectedRepair),
     log(pp.name,"报损转返厂维修（"+inc.peri_name+"）",0,pp.total),
     db.prepare("INSERT INTO inventory_audit_events(event_id,event_kind,peripheral_name,quantity,operator_id,operator_name,operator_role,event_time,business_date,shift_name,payload_json) SELECT ?1,CASE WHEN EXISTS(SELECT 1 FROM peripheral_incidents WHERE id=?2 AND status='transferred') AND EXISTS(SELECT 1 FROM peripheral_incidents WHERE id=?3 AND status='pending') AND EXISTS(SELECT 1 FROM peripherals WHERE id=?4 AND damaged=?5 AND repair=?6) THEN ?7 ELSE NULL END,?8,?9,?10,?11,?12,?13,?14,?15,?16").bind(eventId,iid,newId,inc.peri_id,expectedDamaged,expectedRepair,action,pp.name,q,u.id,u.displayName,u.role,at,shift.business_date,shift.shift_name,JSON.stringify({incidentId:iid,newIncidentId:newId}))
    ];
    try{await db.batch(statements);const saved=await db.prepare("SELECT event_id FROM inventory_audit_events WHERE event_id=?1").bind(eventId).first();if(!saved)return fail("报损或库存状态已变化，转返厂未完成，请刷新后重试",409);return jsonResp({ok:true,newIncidentId:newId});}
    catch(err){console.error("报损转返厂原子事务失败",err);return fail("转返厂未完成，报损状态、库存、维修单和流水均已回滚，请刷新后重试",409);}
   }
   if(action==="damage_repair"&&inc.incident_type!=="damage")return fail("报损修复只能处理报损记录",409);
   if(action==="finish_repair"&&inc.incident_type!=="repair")return fail("返厂维修完成只能处理返厂维修记录",409);
   if(action==="damage_repair"){
    const q=num(inc.qty),note=txt(b.note||"报损修复完成",500);
    if(!Number.isInteger(q)||q<1||num(pp.damaged)<q)return fail("待处理报损库存不足，请先核对库存",409);
    const expectedAvailable=num(pp.available)+q,expectedDamaged=num(pp.damaged)-q;
    const statements=[
     db.prepare("UPDATE peripheral_incidents SET status='repaired',handle_note=?1 WHERE id=?2 AND status='pending' AND incident_type='damage'").bind(note,iid),
     db.prepare("UPDATE peripherals SET available=available+?1,damaged=damaged-?1,updated_at=?2 WHERE id=?3 AND damaged>=?1").bind(q,at,inc.peri_id),
     log(pp.name,"报损修复完成（"+pp.name+"）",0,pp.total),
     db.prepare("INSERT INTO inventory_audit_events(event_id,event_kind,peripheral_name,quantity,operator_id,operator_name,operator_role,event_time,business_date,shift_name,payload_json) SELECT ?1,CASE WHEN EXISTS(SELECT 1 FROM peripheral_incidents WHERE id=?2 AND status='repaired') AND EXISTS(SELECT 1 FROM peripherals WHERE id=?3 AND available=?4 AND damaged=?5) THEN ?6 ELSE NULL END,?7,?8,?9,?10,?11,?12,?13,?14,?15").bind(eventId,iid,inc.peri_id,expectedAvailable,expectedDamaged,action,pp.name,q,u.id,u.displayName,u.role,at,shift.business_date,shift.shift_name,JSON.stringify({incidentId:iid}))
    ];
    try{await db.batch(statements);const saved=await db.prepare("SELECT event_id FROM inventory_audit_events WHERE event_id=?1").bind(eventId).first();if(!saved)return fail("报损或库存状态已变化，修复未完成，请刷新后重试",409);return jsonResp({ok:true,incidentId:iid,outcome:"repaired"});}
    catch(err){console.error("报损修复原子事务失败",err);return fail("修复未完成，报损状态、库存和流水均已回滚，请刷新后重试",409);}
   }
   const scrap=b.outcome==="scrap",note=txt(b.note,500),q=num(inc.qty);
   if(!note)return fail("请填写维修处理说明");
   if(!Number.isInteger(q)||q<1||num(pp.repair)<q)return fail("维修库存数量与维修单不一致，请先核对库存",409);
   const expectedRepair=num(pp.repair)-q,expectedAvailable=num(pp.available)+(scrap?0:q),expectedTotal=num(pp.total)-(scrap?q:0);
   const statements=[
    db.prepare("UPDATE peripheral_incidents SET status=?1,handle_note=?2 WHERE id=?3 AND status IN ('pending','repairing') AND incident_type='repair'").bind(scrap?"scrapped":"repaired",note,iid),
    scrap?db.prepare("UPDATE peripherals SET total=total-?1,repair=repair-?1,updated_at=?2 WHERE id=?3 AND total>=?1 AND repair>=?1").bind(q,at,inc.peri_id):db.prepare("UPDATE peripherals SET available=available+?1,repair=repair-?1,updated_at=?2 WHERE id=?3 AND repair>=?1").bind(q,at,inc.peri_id),
    log(pp.name,scrap?"返修报废核减（"+pp.name+"）":"返修完成恢复可借（"+pp.name+"）",scrap?-q:0,expectedTotal),
    db.prepare("INSERT INTO inventory_audit_events(event_id,event_kind,peripheral_name,quantity,operator_id,operator_name,operator_role,event_time,business_date,shift_name,payload_json) SELECT ?1,CASE WHEN EXISTS(SELECT 1 FROM peripheral_incidents WHERE id=?2 AND status=?3) AND EXISTS(SELECT 1 FROM peripherals WHERE id=?4 AND total=?5 AND available=?6 AND repair=?7) THEN ?8 ELSE NULL END,?9,?10,?11,?12,?13,?14,?15,?16,?17").bind(eventId,iid,scrap?"scrapped":"repaired",inc.peri_id,expectedTotal,expectedAvailable,expectedRepair,action,pp.name,q,u.id,u.displayName,u.role,at,shift.business_date,shift.shift_name,JSON.stringify({incidentId:iid,outcome:scrap?"scrap":"restored"}))
   ];
   try{await db.batch(statements);const saved=await db.prepare("SELECT event_id FROM inventory_audit_events WHERE event_id=?1").bind(eventId).first();if(!saved)return fail("维修或库存状态已变化，处理未完成，请刷新后重试",409);return jsonResp({ok:true,incidentId:iid,outcome:scrap?"scrap":"restored"});}
   catch(err){console.error("返厂维修完成原子事务失败",err);return fail("维修处理未完成，维修单、库存和流水均已回滚，请刷新后重试",409);}
  }
  if(action==="create_peripheral"){
   if(!["admin","director","cashier"].includes(u.role))return fail("无权新增外设",403);
   const name=txt(b.name,100),category=txt(b.category,60),rent=Number(b.rentFee),stock=num(b.stock),img=txt(b.imgUrl,700000);
   if(!name||!category||!Number.isFinite(rent)||rent<0||!Number.isInteger(stock)||stock<1||stock>10000)return fail("外设名称、分类、租金或初始库存无效");
   const newId=`p${crypto.randomUUID().replace(/-/g,"")}`;
   await db.batch([db.prepare(`INSERT INTO peripherals(id,name,category,img_data,rent_fee,total,available,repair,damaged,active,updated_at) VALUES(?1,?2,?3,?4,?5,?6,?6,0,0,1,?7)`).bind(newId,name,category,img,rent,stock,at),log(name,"新增外设入库",stock,stock),audit(action,name,stock,{newId,category,rentFee:rent})]);
   return jsonResp({ok:true,peripheral:{id:newId,name,category,imgUrl:img,rentFee:rent,total:stock,available:stock,repair:0,damaged:0,active:true}});
  }
  if(action==="edit_peripheral"){
   if(!p)return fail("外设不存在",404);
   const category=txt(b.category,60);
   if(u.role==="cashier"){
    if(!category)return fail("外设分类不能为空");
    await db.batch([db.prepare("UPDATE peripherals SET category=?1,updated_at=?2 WHERE id=?3").bind(category,at,id),log(p.name,`修改外设分类（${p.category} → ${category}）`,0,p.total),audit(action,p.name,0,{category,categoryOnly:true})]);
    return jsonResp({ok:true,peripheral:{id,name:p.name,category,imgUrl:p.img_data||"",rentFee:p.rent_fee,total:p.total,available:p.available,active:Boolean(p.active)}});
   }
   const name=txt(b.name,100),rent=Number(b.rentFee),img=txt(b.imgUrl,700000);
   if(!name||!category||!Number.isFinite(rent)||rent<0)return fail("外设资料无效");
   await db.batch([db.prepare("UPDATE peripherals SET name=?1,category=?2,rent_fee=?3,img_data=?4,updated_at=?5 WHERE id=?6").bind(name,category,rent,img,at,id),log(name,`修改外设资料（${p.name} → ${name}）`,0,p.total),audit(action,name,0,{oldName:p.name,category,rentFee:rent})]);return jsonResp({ok:true,peripheral:{id,name,category,imgUrl:img,rentFee:rent,total:p.total,available:p.available,active:Boolean(p.active)}});
  }
  if(action==="delete_peripheral"){
   if(!manager)return fail("仅主管及超级管理员可删除外设",403);
   if(!p)return fail("外设不存在",404);
   if(p.active||num(p.total)!==0||num(p.available)!==0||num(p.repair)!==0||num(p.damaged)!==0)return fail("必须先下架并将库存清零才能删除",409);
   const used=await db.prepare("SELECT (SELECT COUNT(*) FROM peripheral_incidents WHERE peri_id=?1)+(SELECT COUNT(*) FROM cafe_rentals WHERE peri_id=?1)+(SELECT COUNT(*) FROM rooms WHERE stay_json LIKE ?2) AS n").bind(id,"%"+id+"%").first();
   if(num(used?.n)>0)return fail("该外设仍有关联历史或业务记录，不能删除",409);
   try{
    await db.batch([
     log(p.name,"删除外设（已下架且库存为0）",0,0),
     db.prepare("DELETE FROM peripherals WHERE id=?1 AND active=0 AND total=0 AND available=0 AND repair=0 AND damaged=0").bind(id),
     db.prepare("INSERT INTO inventory_audit_events(event_id,event_kind,peripheral_name,quantity,operator_id,operator_name,operator_role,event_time,business_date,shift_name,payload_json) SELECT ?1,CASE WHEN NOT EXISTS(SELECT 1 FROM peripherals WHERE id=?2) THEN ?3 ELSE NULL END,?4,0,?5,?6,?7,?8,?9,?10,?11").bind(eventId,id,action,p.name,u.id,u.displayName,u.role,at,shift.business_date,shift.shift_name,JSON.stringify({deleted:true}))
    ]);
    const saved=await db.prepare("SELECT event_id FROM inventory_audit_events WHERE event_id=?1").bind(eventId).first();
    if(!saved)return fail("外设状态已变化，删除未完成，请刷新后重试",409);
    return jsonResp({ok:true,deleted:true});
   }catch(err){console.error("删除外设事务失败",err);return fail("删除未完成，外设与流水均已回滚，请刷新后重试",409);}
  }
  if(action==="shelf"){
   if(!manager)return fail("仅主管及超级管理员可执行外设上下架",403);
   if(!p)return fail("外设不存在",404);
   const active=b.active?1:0;
   try{
    await db.batch([
     db.prepare("UPDATE peripherals SET active=?1,updated_at=?2 WHERE id=?3 AND active<>?1").bind(active,at,id),
     log(p.name,active?"重新上架":"下架外设",0,p.total),
     db.prepare("INSERT INTO inventory_audit_events(event_id,event_kind,peripheral_name,quantity,operator_id,operator_name,operator_role,event_time,business_date,shift_name,payload_json) SELECT ?1,CASE WHEN EXISTS(SELECT 1 FROM peripherals WHERE id=?2 AND active=?3) THEN ?4 ELSE NULL END,?5,0,?6,?7,?8,?9,?10,?11,?12").bind(eventId,id,active,action,p.name,u.id,u.displayName,u.role,at,shift.business_date,shift.shift_name,JSON.stringify({active:Boolean(active)}))
    ]);
    const saved=await db.prepare("SELECT event_id FROM inventory_audit_events WHERE event_id=?1").bind(eventId).first();
    if(!saved)return fail("外设状态已变化，上下架未完成，请刷新后重试",409);
    return jsonResp({ok:true,active:Boolean(active)});
   }catch(err){console.error("外设上下架事务失败",err);return fail("上下架未完成，外设状态和流水均已回滚，请刷新后重试",409);}
  }
  return fail("暂不支持该外设操作");
 }catch(e){console.error("外设服务端操作失败",e);return fail("外设操作未完成，请刷新数据确认后重试",500);}
}
