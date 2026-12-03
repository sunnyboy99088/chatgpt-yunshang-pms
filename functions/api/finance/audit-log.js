import { jsonResp, getAuthenticatedUser } from "../../_auth.js";
const fail=(error,status=400)=>jsonResp({ok:false,error},status);
export async function onRequestGet(context){
 const user=await getAuthenticatedUser(context);if(!user)return fail("请先登录",401);
 if(!["admin","director"].includes(user.role))return fail("无权查看财务审计记录",403);
 try{
  const rows=await context.env.DB.prepare(`SELECT event_id,ledger_id,event_kind,amount,deposit,biz_date,shift_name,operator_name,operator_role,created_at,payload_json FROM finance_audit_events ORDER BY created_at DESC,event_id DESC LIMIT 500`).all();
  return jsonResp({ok:true,events:(rows.results||[]).map(r=>({eventId:r.event_id,ledgerId:r.ledger_id,eventKind:r.event_kind,amount:Number(r.amount)||0,deposit:Number(r.deposit)||0,bizDate:r.biz_date,shiftName:r.shift_name,operatorName:r.operator_name,operatorRole:r.operator_role,createdAt:r.created_at,payload:(()=>{try{return JSON.parse(r.payload_json||"{}")}catch{return {}}})()}))});
 }catch(e){return fail("读取财务审计记录失败",500);}
}
