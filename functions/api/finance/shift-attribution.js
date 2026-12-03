import { jsonResp, getAuthenticatedUser } from "../../_auth.js";
import { getActiveShift } from "../../_shift.js";
const fail=(error,status=400)=>jsonResp({ok:false,error},status);
const money=n=>Math.round((Number(n)+Number.EPSILON)*100)/100;
function parseJson(s){try{return JSON.parse(s||'{}')}catch{return {}}}
function parseJsonRequired(s,label){try{return JSON.parse(s)}catch{throw new Error(`交班快照数据损坏：${label}`)}}

async function listTargets(db,user){
  await getActiveShift(db,user);
  const [closed,active]=await Promise.all([
    db.prepare("SELECT biz_date,shift_name FROM shift_handover_records ORDER BY biz_date DESC,shift_name").all(),
    db.prepare("SELECT business_date AS biz_date,shift_name FROM pms_active_shift WHERE id=1").first()
  ]);
  const map=new Map();
  (closed.results||[]).forEach(x=>map.set(`${x.biz_date}|${x.shift_name}`,{bizDate:x.biz_date,shiftName:x.shift_name,closed:true}));
  if(active)map.set(`${active.biz_date}|${active.shift_name}`,{bizDate:active.biz_date,shiftName:active.shift_name,closed:false});
  return [...map.values()].sort((a,b)=>b.bizDate.localeCompare(a.bizDate)||a.shiftName.localeCompare(b.shiftName));
}
async function buildClosedShiftRecalcStatements(db,bizDate,shiftName){
  // 一个营业班次允许多次交接；每张交接单只核算自己锁定的流水。
  // 先读取并计算全部快照更新语句，再由调用方一次性 batch，避免同一调整只更新一部分交班单。
  const handovers=await db.prepare("SELECT handover_id,actual_by_channel_json,locked_ledger_ids_json FROM shift_handover_records WHERE biz_date=?1 AND shift_name=?2 ORDER BY created_at,handover_id").bind(bizDate,shiftName).all();
  const statements=[];
  for(const handover of (handovers.results||[])){
    const ids=parseJsonRequired(handover.locked_ledger_ids_json,"locked_ledger_ids_json");
    if(!Array.isArray(ids)) throw new Error("交班快照数据损坏：locked_ledger_ids_json必须为数组");
    if(ids.length===0) continue;
    const idsJson=JSON.stringify(ids);
    const [rows,depositRow]=await Promise.all([
      db.prepare("SELECT channel,SUM(fee) AS total FROM ledger_records WHERE id IN (SELECT value FROM json_each(?1)) AND receipt_biz_date=?2 AND receipt_shift=?3 AND pay_mode='offline' AND fee<>0 GROUP BY channel").bind(idsJson,bizDate,shiftName).all(),
      db.prepare("SELECT COALESCE(SUM(deposit),0) AS total FROM ledger_records WHERE id IN (SELECT value FROM json_each(?1)) AND biz_date=?2 AND shift=?3").bind(idsJson,bizDate,shiftName).first()
    ]);
    const pms={};(rows.results||[]).forEach(r=>pms[String(r.channel||'未指定')]=money(r.total||0));
    const depositNet=money(Number(depositRow?.total||0));
    const actual=parseJsonRequired(handover.actual_by_channel_json,"actual_by_channel_json");
    if(!actual||typeof actual!=="object"||Array.isArray(actual)) throw new Error("交班快照数据损坏：actual_by_channel_json必须为对象");
    const names=new Set([...Object.keys(pms),...Object.keys(actual)]);
    let pmsTotal=0,actualTotal=0;
    for(const n of names){pmsTotal+=Number(pms[n]||0);actualTotal+=Number(actual[n]||0);}
    const diff=money(actualTotal-pmsTotal);
    const channelMismatch=[...names].some(n=>Math.abs(money(Number(actual[n]||0)-Number(pms[n]||0)))>0.009);
    statements.push(db.prepare(`UPDATE shift_handover_records SET pms_by_channel_json=?1,pms_offline_total=?2,overage=?3,shortage=?4,channel_mismatch=?5,deposit_net=?6 WHERE handover_id=?7`)
      .bind(JSON.stringify(pms),money(pmsTotal),Math.max(0,diff),Math.max(0,-diff),channelMismatch?1:0,depositNet,handover.handover_id));
  }
  return statements;
}

export async function onRequestGet(context){
 const user=await getAuthenticatedUser(context);if(!user)return fail('未登录或登录已过期',401);
 if(user.role!=='admin')return fail('班次业务归属调整仅超级管理员可以操作',403);
 const db=context.env.DB;
 try{
  const [targets,rows]=await Promise.all([
   listTargets(db,user),
   db.prepare(`SELECT id,biz_date,shift,room_id,guest_name,biz_type,channel,fee,deposit,locked,receipt_biz_date,receipt_shift
     FROM ledger_records WHERE biz_type IN ('checkin','extend','swap_up','swap_down')
     ORDER BY biz_date DESC,biz_time DESC LIMIT 300`).all()
  ]);
  return jsonResp({ok:true,targets,ledgers:(rows.results||[]).map(x=>({...x,fee:Number(x.fee)||0,deposit:Number(x.deposit)||0,locked:Boolean(x.locked)}))});
 }catch(e){console.error('读取班次业务归属候选失败',e);return fail('读取班次调整数据失败',500);}
}

export async function onRequestPost(context){
 const user=await getAuthenticatedUser(context);if(!user)return fail('未登录或登录已过期',401);
 if(user.role!=='admin')return fail('班次业务归属调整仅超级管理员可以操作',403);
 let body;try{body=await context.request.json()}catch{return fail('请求格式错误')}
 const ledgerId=String(body?.ledgerId||'').trim();
 const targetBizDate=String(body?.targetBizDate||'').trim();
 const targetShift=String(body?.targetShift||'').trim();
 const receiptBizDate=String(body?.receiptBizDate||'').trim();
 const receiptShift=String(body?.receiptShift||'').trim();
 const reason=String(body?.reason||'').trim();
 const key=String(body?.idempotencyKey||'').trim();
 if(!ledgerId||!/^\d{4}-\d{2}-\d{2}$/.test(targetBizDate)||!['白班','夜班'].includes(targetShift)||!/^\d{4}-\d{2}-\d{2}$/.test(receiptBizDate)||!['白班','夜班'].includes(receiptShift)||reason.length<4||reason.length>300||! /^[A-Za-z0-9_-]{12,100}$/.test(key))return fail('请完整填写目标业务班次、实际收款班次、调整原因及有效请求编号');
 const db=context.env.DB;
 const prior=await db.prepare('SELECT operation_type,result_json FROM finance_business_operations WHERE idempotency_key=?1').bind(key).first();
 if(prior){
  if(prior.operation_type!=='shift_attribution')return fail("幂等请求编号已被其他业务使用，请刷新后重试",409);
  let x={};try{x=JSON.parse(prior.result_json||'{}')}catch{}
  // 若上次流水调整已提交、快照批次因临时故障未完成，使用同一幂等编号重试时补齐全部相关快照。
  const replayShifts=new Set();
  if(x.old?.bizDate&&x.old?.shift)replayShifts.add(`${x.old.bizDate}|${x.old.shift}`);
  if(x.old?.receiptBizDate&&x.old?.receiptShift)replayShifts.add(`${x.old.receiptBizDate}|${x.old.receiptShift}`);
  if(x.target?.bizDate&&x.target?.shift)replayShifts.add(`${x.target.bizDate}|${x.target.shift}`);
  if(x.receipt?.bizDate&&x.receipt?.shift)replayShifts.add(`${x.receipt.bizDate}|${x.receipt.shift}`);
  const retryStatements=[];
  for(const entry of replayShifts){const [d,sh]=entry.split('|');retryStatements.push(...await buildClosedShiftRecalcStatements(db,d,sh));}
  if(retryStatements.length)await db.batch(retryStatements);
  return jsonResp({ok:true,replay:true,...x,recalculatedHandoverCount:retryStatements.length});
 }
 const [ledger,targets]=await Promise.all([
  db.prepare('SELECT * FROM ledger_records WHERE id=?1').bind(ledgerId).first(),
  listTargets(db,user)
 ]);
 if(!ledger)return fail('找不到对应财务流水',404);
 if(!['checkin','extend','swap_up','swap_down'].includes(ledger.biz_type))return fail('该流水类型不支持班次业务归属调整',409);
 const allowed=new Set(targets.map(x=>`${x.bizDate}|${x.shiftName}`));
 if(!allowed.has(`${targetBizDate}|${targetShift}`))return fail('目标业务班次尚未产生，禁止转入未来班次',409);
 if(!allowed.has(`${receiptBizDate}|${receiptShift}`))return fail('实际收款班次尚未产生，不能指定未来班次',409);
 if(ledger.biz_date===targetBizDate&&ledger.shift===targetShift&&String(ledger.receipt_biz_date||ledger.biz_date)===receiptBizDate&&String(ledger.receipt_shift||ledger.shift)===receiptShift)return fail('该流水已经属于所选业务班次和收款班次');
 const at=new Intl.DateTimeFormat('sv-SE',{timeZone:'Asia/Shanghai',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'}).format(new Date()).replace('T',' ');
 const adjustmentId=`LA${crypto.randomUUID().replace(/-/g,'')}`;
 const token=`AUTH${crypto.randomUUID().replace(/-/g,'')}`;
 const opId=`OP${crypto.randomUUID().replace(/-/g,'')}`;
 const old={bizDate:ledger.biz_date,shift:ledger.shift,receiptBizDate:ledger.receipt_biz_date||ledger.biz_date,receiptShift:ledger.receipt_shift||ledger.shift,locked:Boolean(ledger.locked)};
 const targetMeta=targets.find(x=>x.bizDate===targetBizDate&&x.shiftName===targetShift);
 const newLocked=targetMeta?.closed?1:0;
 const syncVersion=String(Date.now());
  const result={adjustmentId,ledgerId,roomId:ledger.room_id,guestName:ledger.guest_name,old,target:{bizDate:targetBizDate,shift:targetShift},receipt:{bizDate:receiptBizDate,shift:receiptShift},newLocked:Boolean(newLocked),fee:Number(ledger.fee)||0,deposit:Number(ledger.deposit)||0,version:syncVersion};
 try{
  await db.batch([
   db.prepare('INSERT INTO ledger_attribution_authorizations(ledger_id,authorization_token) VALUES(?1,?2)').bind(ledgerId,token),
   db.prepare(`UPDATE ledger_records SET biz_date=?1,shift=?2,receipt_biz_date=?3,receipt_shift=?4,locked=?5,admin_adjustment_token=?6
     WHERE id=?7 AND biz_date=?8 AND shift=?9`)
    .bind(targetBizDate,targetShift,receiptBizDate,receiptShift,newLocked,token,ledgerId,ledger.biz_date,ledger.shift),
   db.prepare(`INSERT INTO ledger_attribution_adjustments(adjustment_id,ledger_id,room_id,guest_name,old_biz_date,old_shift,new_biz_date,new_shift,old_receipt_biz_date,old_receipt_shift,new_receipt_biz_date,new_receipt_shift,fee,deposit,reason,operator_id,operator_name,created_at)
     SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18 WHERE EXISTS(SELECT 1 FROM ledger_records WHERE id=?2 AND biz_date=?7 AND shift=?8 AND admin_adjustment_token=?19)`)
    .bind(adjustmentId,ledgerId,ledger.room_id,ledger.guest_name,ledger.biz_date,ledger.shift,targetBizDate,targetShift,old.receiptBizDate,old.receiptShift,receiptBizDate,receiptShift,Number(ledger.fee)||0,Number(ledger.deposit)||0,reason,user.id,user.displayName,at,token),
   db.prepare('DELETE FROM ledger_attribution_authorizations WHERE ledger_id=?1 AND authorization_token=?2').bind(ledgerId,token),
   db.prepare("UPDATE ledger_records SET admin_adjustment_token='' WHERE id=?1 AND admin_adjustment_token=?2").bind(ledgerId,token),
   db.prepare(`INSERT INTO finance_audit_events(event_id,ledger_id,event_kind,amount,deposit,biz_date,shift_name,operator_id,operator_name,operator_role,created_at,payload_json)
     SELECT ?1,?2,'business_attribution_adjusted',?3,?4,?5,?6,?7,?8,'admin',?9,?10 WHERE EXISTS(SELECT 1 FROM ledger_attribution_adjustments WHERE adjustment_id=?11)`)
    .bind(`attribution:${adjustmentId}`,ledgerId,Number(ledger.fee)||0,Number(ledger.deposit)||0,targetBizDate,targetShift,user.id,user.displayName,at,JSON.stringify({old,target:result.target,receipt:result.receipt,reason}),adjustmentId),
   db.prepare(`INSERT INTO finance_business_operations(operation_id,idempotency_key,operation_type,ledger_id,room_id,operator_id,operator_name,operator_role,created_at,result_json)
     SELECT ?1,?2,'shift_attribution',?3,?4,?5,?6,'admin',?7,?8 WHERE EXISTS(SELECT 1 FROM ledger_attribution_adjustments WHERE adjustment_id=?9)`)
    .bind(opId,key,ledgerId,ledger.room_id,user.id,user.displayName,at,JSON.stringify(result),adjustmentId),
    db.prepare(`INSERT INTO system_config(cfg_key,cfg_value,updated_at)
      SELECT 'syncVersion',?1,?2 WHERE EXISTS(SELECT 1 FROM finance_business_operations WHERE idempotency_key=?3)
      ON CONFLICT(cfg_key) DO UPDATE SET cfg_value=excluded.cfg_value,updated_at=excluded.updated_at`)
     .bind(JSON.stringify(syncVersion),at,key)
  ]);
  const check=await db.prepare('SELECT id,biz_date,shift,receipt_biz_date,receipt_shift,admin_adjustment_token FROM ledger_records WHERE id=?1').bind(ledgerId).first();
  const adjustment=await db.prepare('SELECT adjustment_id FROM ledger_attribution_adjustments WHERE adjustment_id=?1').bind(adjustmentId).first();
  const operation=await db.prepare('SELECT operation_id FROM finance_business_operations WHERE idempotency_key=?1').bind(key).first();
  if(!check||!adjustment||!operation||check.biz_date!==targetBizDate||check.shift!==targetShift||check.admin_adjustment_token!=='')return fail('班次调整未通过完整性核验，请刷新后检查',409);
  const affectedShifts=new Set([
   `${ledger.biz_date}|${ledger.shift}`,`${targetBizDate}|${targetShift}`,
   `${old.receiptBizDate}|${old.receiptShift}`,`${receiptBizDate}|${receiptShift}`
  ]);
  const snapshotStatements=[];
  for(const entry of affectedShifts){const [d,sh]=entry.split('|');snapshotStatements.push(...await buildClosedShiftRecalcStatements(db,d,sh));}
  if(snapshotStatements.length) await db.batch(snapshotStatements);
  return jsonResp({ok:true,...result,recalculated:[{bizDate:ledger.biz_date,shift:ledger.shift},{bizDate:targetBizDate,shift:targetShift}],recalculatedHandoverCount:snapshotStatements.length});
 }catch(e){console.error('班次业务归属调整失败',e);return fail('班次业务归属调整失败，请刷新核对后重试',409)}
}
