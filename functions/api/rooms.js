import { jsonResp, getAuthenticatedUser } from "../_auth.js";

const fail = (message, status = 400) => jsonResp({ ok: false, error: message }, status);
const clean = (v, max = 100) => String(v ?? "").trim().slice(0, max);

export async function onRequestPost(context) {
  const user = await getAuthenticatedUser(context);
  if (!user) return fail("未登录或登录已过期", 401);
  const db = context.env.DB;
  let body;
  try { body = await context.request.json(); } catch { return fail("请求数据格式错误"); }
  const action = clean(body?.action, 40);
  const now = new Date().toISOString();
  const bumpVersion = () => db.prepare(`INSERT INTO system_config(cfg_key,cfg_value,updated_at) VALUES('syncVersion',?1,?2) ON CONFLICT(cfg_key) DO UPDATE SET cfg_value=excluded.cfg_value,updated_at=excluded.updated_at`).bind(JSON.stringify(String(Date.now())),now);

  try {
    if (action === "create") {
      if (!["admin", "director"].includes(user.role)) return fail("仅主管及超级管理员可添加房间", 403);
      const roomNo = clean(body.roomNo, 40), type = clean(body.type, 80);
      if (!roomNo || !type) return fail("房号和房型不能为空");
      const dayPrice = body.dayPrice === undefined || body.dayPrice === null || body.dayPrice === "" ? 228 : Number(body.dayPrice);
      const hourPrice = body.hourPrice === undefined || body.hourPrice === null || body.hourPrice === "" ? 88 : Number(body.hourPrice);
      if (!Number.isFinite(dayPrice) || dayPrice < 0 || dayPrice > 100000 || !Number.isFinite(hourPrice) || hourPrice < 0 || hourPrice > 100000) return fail("房间日价和钟点价必须在0至100000元之间");
      const exists = await db.prepare("SELECT 1 FROM rooms WHERE room_no=?1").bind(roomNo).first();
      if (exists) return fail("房号已存在", 409);
      const uid = crypto.randomUUID();
      await db.batch([
        db.prepare(`INSERT INTO rooms (id,room_no,type,today_day_price,max_check_in_days,today_hour_price,default_day_price,default_hour_price,ota_bottom_ref,status,pc_cpu,pc_gpu,pc_monitor,pc_ram,stay_json,updated_at)
          VALUES (?1,?2,?3,?4,1,?5,?4,?5,?6,'free',?7,?8,?9,?10,NULL,?11)`)
          .bind(uid,roomNo,type,dayPrice,hourPrice,Math.max(98,dayPrice-40),clean(body.pc?.cpu),clean(body.pc?.gpu),clean(body.pc?.monitor),clean(body.pc?.ram),now),
        bumpVersion()
      ]);
      return jsonResp({ok:true,room:{roomUid:uid,id:roomNo,type,status:"free",stay:null,pc:body.pc||{}}});
    }

    const roomNo = clean(body.roomNo, 40);
    if (!roomNo) return fail("房号不能为空");
    const room = await db.prepare("SELECT * FROM rooms WHERE room_no=?1").bind(roomNo).first();
    if (!room) return fail("房间不存在",404);

    if (action === "update") {
      if (!['admin','director'].includes(user.role)) return fail("无权修改房间配置",403);
      const pc = body.pc || {};
      if (user.role === "director") {
        const result = await db.batch([
          db.prepare("UPDATE rooms SET pc_cpu=?1,pc_gpu=?2,pc_monitor=?3,pc_ram=?4,updated_at=?5 WHERE id=?6 AND updated_at IS ?7 AND status=?8 AND stay_json IS ?9")
            .bind(clean(pc.cpu),clean(pc.gpu),clean(pc.monitor),clean(pc.ram),now,room.id,room.updated_at,room.status,room.stay_json),
          db.prepare("INSERT INTO system_config(cfg_key,cfg_value,updated_at) SELECT 'syncVersion',?1,?2 WHERE changes()=1 ON CONFLICT(cfg_key) DO UPDATE SET cfg_value=excluded.cfg_value,updated_at=excluded.updated_at")
            .bind(JSON.stringify(String(Date.now())),now)
        ]);
        if (Number(result?.[0]?.meta?.changes || 0) !== 1) return fail("房间资料已被其他操作更新，请刷新后重试",409);
      } else {
        const newNo=clean(body.newRoomNo,40)||roomNo, type=clean(body.type,80)||room.type;
        const hasDayPrice = body.dayPrice !== undefined && body.dayPrice !== null && body.dayPrice !== "";
        const hasHourPrice = body.hourPrice !== undefined && body.hourPrice !== null && body.hourPrice !== "";
        const dayPrice = hasDayPrice ? Number(body.dayPrice) : Number(room.today_day_price);
        const defaultDayPrice = hasDayPrice ? dayPrice : Number(room.default_day_price);
        const hourPrice = hasHourPrice ? Number(body.hourPrice) : Number(room.today_hour_price);
        const defaultHourPrice = hasHourPrice ? hourPrice : Number(room.default_hour_price);
        if (![dayPrice, defaultDayPrice, hourPrice, defaultHourPrice].every(v => Number.isFinite(v) && v >= 0 && v <= 100000)) return fail("房间日价和钟点价必须在0至100000元之间");
        if (newNo!==roomNo) {
          const dup=await db.prepare("SELECT 1 FROM rooms WHERE room_no=?1 AND id<>?2").bind(newNo,room.id).first();
          if(dup) return fail("新房号已存在",409);
        }
        const result = await db.batch([
          db.prepare(`UPDATE rooms SET room_no=?1,type=?2,pc_cpu=?3,pc_gpu=?4,pc_monitor=?5,pc_ram=?6,
            today_day_price=?7,default_day_price=?8,today_hour_price=?9,default_hour_price=?10,updated_at=?11
            WHERE id=?12 AND updated_at IS ?13 AND status=?14 AND stay_json IS ?15`)
            .bind(newNo,type,clean(pc.cpu),clean(pc.gpu),clean(pc.monitor),clean(pc.ram),dayPrice,defaultDayPrice,hourPrice,defaultHourPrice,now,room.id,room.updated_at,room.status,room.stay_json),
          db.prepare("INSERT INTO system_config(cfg_key,cfg_value,updated_at) SELECT 'syncVersion',?1,?2 WHERE changes()=1 ON CONFLICT(cfg_key) DO UPDATE SET cfg_value=excluded.cfg_value,updated_at=excluded.updated_at")
            .bind(JSON.stringify(String(Date.now())),now),
          ...(newNo!==roomNo ? [
            db.prepare("UPDATE online_orders SET reserved_room=?1 WHERE reserved_room=?2 AND EXISTS(SELECT 1 FROM rooms WHERE id=?3 AND room_no=?1 AND updated_at=?4)")
              .bind(newNo,roomNo,room.id,now)
          ] : [])
        ]);
        if (Number(result?.[0]?.meta?.changes || 0) !== 1) return fail("房间资料已被其他操作更新，请刷新后重试",409);
      }
      return jsonResp({ok:true});
    }

    if (action === "prices") {
      if (user.role !== "admin") return fail("仅超级管理员可修改房价",403);
      const values = [body.todayDayPrice, body.todayHourPrice, body.defaultDayPrice, body.defaultHourPrice].map(Number);
      if (values.some(v => !Number.isFinite(v) || v < 0 || v > 100000)) return fail("房价必须在0至100000元之间");
      const result = await db.batch([
        db.prepare(`UPDATE rooms SET today_day_price=?1,max_check_in_days=?2,today_hour_price=?3,default_day_price=?4,default_hour_price=?5,updated_at=?6
          WHERE id=?7 AND updated_at IS ?8 AND status=?9 AND stay_json IS ?10`)
          .bind(values[0],Math.max(1,Math.min(60,Number(body.maxCheckInDays)||1)),values[1],values[2],values[3],now,room.id,room.updated_at,room.status,room.stay_json),
        db.prepare("INSERT INTO system_config(cfg_key,cfg_value,updated_at) SELECT 'syncVersion',?1,?2 WHERE changes()=1 ON CONFLICT(cfg_key) DO UPDATE SET cfg_value=excluded.cfg_value,updated_at=excluded.updated_at")
          .bind(JSON.stringify(String(Date.now())),now)
      ]);
      if (Number(result?.[0]?.meta?.changes || 0) !== 1) return fail("房间资料已被其他操作更新，请刷新后重试",409);
      return jsonResp({ok:true});
    }

    if (action === "finish_cleaning") {
      const result=await db.batch([
        db.prepare("UPDATE rooms SET status='free',updated_at=?1 WHERE id=?2 AND status='cleaning' AND stay_json IS NULL").bind(now,room.id),
        db.prepare(`INSERT INTO system_config(cfg_key,cfg_value,updated_at) SELECT 'syncVersion',?1,?2 WHERE changes()=1 ON CONFLICT(cfg_key) DO UPDATE SET cfg_value=excluded.cfg_value,updated_at=excluded.updated_at`).bind(JSON.stringify(String(Date.now())),now)
      ]);
      if(Number(result?.[0]?.meta?.changes||0)!==1) return fail("房间状态已变化，或仍有入住信息，无法置为空闲",409);
      return jsonResp({ok:true});
    }

    if (action === "delete") {
      if(user.role!=="admin") return fail("仅超级管理员可删除房间",403);
      if(room.status!=="free"||room.stay_json) return fail("只能删除空闲且没有入住信息的房间",409);
      const result=await db.batch([
        db.prepare("DELETE FROM rooms WHERE id=?1 AND status='free' AND stay_json IS NULL").bind(room.id),
        db.prepare(`INSERT INTO system_config(cfg_key,cfg_value,updated_at) SELECT 'syncVersion',?1,?2 WHERE changes()=1 ON CONFLICT(cfg_key) DO UPDATE SET cfg_value=excluded.cfg_value,updated_at=excluded.updated_at`).bind(JSON.stringify(String(Date.now())),now)
      ]);
      if(Number(result?.[0]?.meta?.changes||0)!==1) return fail("房间状态已变化，删除未完成，请刷新后重试",409);
      return jsonResp({ok:true});
    }
    return fail("不支持的房间操作");
  } catch (error) {
    console.error("rooms api error",error);
    if(String(error?.message||"").includes("UNIQUE")) return fail("房号已存在",409);
    return fail("房间操作失败，请稍后重试",500);
  }
}
