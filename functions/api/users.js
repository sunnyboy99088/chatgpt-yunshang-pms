import { jsonResp, getAuthenticatedUser, hashPassword, generateRandomHex } from "../_auth.js";
const fail=(error,status=400)=>jsonResp({ok:false,error},status);
const isManager=u=>u.role==="admin"||u.role==="director";
export async function onRequestGet(context){
 const user=await getAuthenticatedUser(context);if(!user)return fail("请先登录",401);if(!isManager(user))return fail("无权查看员工账号",403);
 const res=await context.env.DB.prepare("SELECT id,username,display_name,role,enabled,created_at FROM users ORDER BY created_at ASC").all();
 return jsonResp({ok:true,users:(res.results||[]).map(u=>({id:u.id,username:u.username,displayName:u.display_name,role:u.role,enabled:!!u.enabled,createdAt:u.created_at}))});
}
export async function onRequestPost(context){
 const user=await getAuthenticatedUser(context);if(!user)return fail("请先登录",401);const db=context.env.DB;
 const now=()=>new Date().toISOString();
 const bumpVersion=()=>db.prepare(`INSERT INTO system_config(cfg_key,cfg_value,updated_at) VALUES('syncVersion',?1,?2) ON CONFLICT(cfg_key) DO UPDATE SET cfg_value=excluded.cfg_value,updated_at=excluded.updated_at`).bind(JSON.stringify(String(Date.now())),now());
 try{
  const b=await context.request.json(),action=String(b.action||"");
  if(action==="reset_password"){
   const id=String(b.id||user.id),pwd=String(b.newPassword||"");if(pwd.length<6)return fail("新密码至少需要6位");
   const target=await db.prepare("SELECT id,role FROM users WHERE id=?1").bind(id).first();if(!target)return fail("员工账号不存在",404);
   const allowed=id===user.id||user.role==="admin"||(user.role==="director"&&target.role==="cashier");if(!allowed)return fail("无权重置该员工密码",403);
   const salt=generateRandomHex(16),hash=await hashPassword(pwd,salt);
   await db.batch([db.prepare("UPDATE users SET password_salt=?1,password_hash=?2 WHERE id=?3").bind(salt,hash,id),db.prepare("DELETE FROM user_sessions WHERE user_id=?1").bind(id),bumpVersion()]);
   return jsonResp({ok:true,sessionCleared:true});
  }
  if(action==="create"){
   if(!isManager(user))return fail("无权创建员工账号",403);
   const username=String(b.username||"").trim(),displayName=String(b.displayName||"").trim(),password=String(b.password||"");
   const role=user.role==="director"?"cashier":(["cashier","director","admin"].includes(b.role)?b.role:"cashier");
   if(!username||!displayName||password.length<6)return fail("账号、姓名不能为空，初始密码至少6位");
   if(await db.prepare("SELECT id FROM users WHERE username=?1").bind(username).first())return fail("登录账号已存在");
   const salt=generateRandomHex(16),hash=await hashPassword(password,salt),id="u_"+crypto.randomUUID();
   await db.batch([db.prepare("INSERT INTO users(id,username,display_name,role,password_salt,password_hash,enabled,created_at) VALUES(?1,?2,?3,?4,?5,?6,1,?7)").bind(id,username,displayName,role,salt,hash,now()),bumpVersion()]);return jsonResp({ok:true,id,role});
  }
  if(user.role!=="admin")return fail("修改员工资料、角色、状态和删除账号仅超级管理员可操作",403);
  if(action==="update"){
   const id=String(b.id||""),displayName=String(b.displayName||"").trim(),role=["cashier","director","admin"].includes(b.role)?b.role:"cashier",pwd=String(b.newPassword||"");if(!id||!displayName)return fail("员工姓名不能为空");if(pwd&&pwd.length<6)return fail("新密码至少6位");
   const target=await db.prepare("SELECT id,role,enabled FROM users WHERE id=?1").bind(id).first();if(!target)return fail("员工账号不存在",404);
   // 不允许把最后一个启用中的超级管理员降级，避免系统永久失去管理入口。
   if(target.role==="admin" && target.enabled && role!=="admin"){
    const others=await db.prepare("SELECT COUNT(*) AS n FROM users WHERE role='admin' AND enabled=1 AND id<>?1").bind(id).first();
    if(Number(others?.n||0)===0)return fail("不能将最后一名启用中的超级管理员降级",409);
   }
   if(pwd){
    const salt=generateRandomHex(16),hash=await hashPassword(pwd,salt);
    await db.batch([
     db.prepare("UPDATE users SET display_name=?1,role=?2,password_salt=?3,password_hash=?4 WHERE id=?5").bind(displayName,role,salt,hash,id),
     db.prepare("DELETE FROM user_sessions WHERE user_id=?1").bind(id),
     bumpVersion()
    ]);
   }else{
    await db.batch([db.prepare("UPDATE users SET display_name=?1,role=?2 WHERE id=?3").bind(displayName,role,id),bumpVersion()]);
   }
   return jsonResp({ok:true});
  }
  if(action==="toggle"||action==="delete"){
   const id=String(b.id||"");if(!id)return fail("缺少员工账号ID");
   const other=await db.prepare("SELECT COUNT(*) AS n FROM users WHERE role='admin' AND enabled=1 AND id<>?1").bind(id).first();
   const target=await db.prepare("SELECT role,enabled FROM users WHERE id=?1").bind(id).first();if(!target)return fail("员工账号不存在",404);
   if(target.role==="admin"&&Number(other?.n||0)===0)return fail("不能停用或删除最后一名启用中的超级管理员",409);
   if(action==="toggle"){
    const enabled=b.enabled?1:0;
    if(!enabled)await db.batch([
     db.prepare("UPDATE users SET enabled=?1 WHERE id=?2").bind(enabled,id),
     db.prepare("DELETE FROM user_sessions WHERE user_id=?1").bind(id),bumpVersion()
    ]);
    else await db.batch([db.prepare("UPDATE users SET enabled=1 WHERE id=?1").bind(id),bumpVersion()]);
    return jsonResp({ok:true});
   }
   await db.batch([db.prepare("DELETE FROM user_sessions WHERE user_id=?1").bind(id),db.prepare("DELETE FROM users WHERE id=?1").bind(id),bumpVersion()]);return jsonResp({ok:true});
  }
  return fail("未知操作类型");
 }catch(e){return fail(e.message||"员工账号操作失败",500);}
}
