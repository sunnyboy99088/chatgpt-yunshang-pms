import { jsonResp, getAuthenticatedUser } from "../../_auth.js";
const fail=(error,status=400)=>jsonResp({ok:false,error},status);
export async function onRequestPost(context){
 const user=await getAuthenticatedUser(context);if(!user)return fail('未登录或登录已过期',401);
 if(user.role!=='admin')return fail('实际退房时间修正仅超级管理员可以操作',403);
 let body;try{body=await context.request.json()}catch{return fail('请求格式错误')}
 const roomId=String(body?.roomId||'').trim();
 const newCheckout=String(body?.checkoutTime||'').trim().replace('T',' ');
 const reason=String(body?.reason||'').trim();
 if(!roomId||!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(newCheckout)||reason.length<4||reason.length>300)return fail('请填写正确的房间、实际退房时间和至少4个字的修正原因');
 const db=context.env.DB;
 const room=await db.prepare("SELECT room_no,status,stay_json FROM rooms WHERE room_no=?1").bind(roomId).first();
 if(!room||room.status!=='occupied'||!room.stay_json)return fail('该房间当前没有有效在住房态，无法修正退房时间',409);
 let stay;try{stay=JSON.parse(room.stay_json)}catch{return fail('入住资料异常，无法修正',409)}
 const checkin=String(stay.checkinTime||'').slice(0,16).replace('T',' ');
 const oldCheckout=String(stay.checkoutTime||'');
 if(!checkin||!/^[0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}$/.test(checkin))return fail('入住时间缺失或格式异常',409);
 if(newCheckout<=checkin)return fail('实际退房时间必须晚于入住时间');
 if(newCheckout===oldCheckout)return fail('新的退房时间与当前记录相同');
 const updated={...stay,checkoutTime:newCheckout};
 const newJson=JSON.stringify(updated);
 const at=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).format(new Date()).replace('T',' ');
 const correctionId=`ST${crypto.randomUUID().replace(/-/g,'')}`;
 const marker=`stay-time:${correctionId}`;
 try{
  await db.batch([
   db.prepare("UPDATE rooms SET stay_json=?1,updated_at=?2 WHERE room_no=?3 AND status='occupied' AND stay_json=?4").bind(newJson,marker,roomId,room.stay_json),
   db.prepare(`INSERT INTO stay_time_corrections(correction_id,room_id,guest_name,old_checkin_time,old_checkout_time,new_checkout_time,reason,operator_id,operator_name,created_at)
    SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10 WHERE EXISTS(SELECT 1 FROM rooms WHERE room_no=?2 AND status='occupied' AND stay_json=?11 AND updated_at=?12)`)
    .bind(correctionId,roomId,String(stay.guestName||''),String(stay.checkinTime),oldCheckout,newCheckout,reason,user.id,user.displayName,at,newJson,marker),
   db.prepare("UPDATE rooms SET updated_at=?1 WHERE room_no=?2 AND status='occupied' AND updated_at=?3").bind(at,roomId,marker),
   db.prepare(`INSERT INTO system_config(cfg_key,cfg_value,updated_at)
    SELECT 'syncVersion',?1,?2 WHERE EXISTS(SELECT 1 FROM stay_time_corrections WHERE correction_id=?3)
    ON CONFLICT(cfg_key) DO UPDATE SET cfg_value=excluded.cfg_value,updated_at=excluded.updated_at`).bind(JSON.stringify(String(Date.now())),at,correctionId)
  ]);
  const saved=await db.prepare('SELECT correction_id FROM stay_time_corrections WHERE correction_id=?1').bind(correctionId).first();
  if(!saved)return fail('房态已发生变化，退房时间未修正，请刷新后重试',409);
  return jsonResp({ok:true,correctionId,roomId,guestName:stay.guestName,oldCheckoutTime:oldCheckout,checkoutTime:newCheckout,updatedStay:updated});
 }catch(e){console.error('实际退房时间修正失败',e);return fail('实际退房时间修正失败，请刷新后重试',409)}
}
