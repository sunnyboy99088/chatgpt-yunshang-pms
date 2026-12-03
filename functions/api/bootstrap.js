import { jsonResp, getAuthenticatedUser } from "../_auth.js";

// 非管理员的业务页面仍可查看统计所需业务数据，但不直接读取身份证号、手机号。
// POST 全量同步时从 D1 保留既有记录中的敏感字段，避免脱敏快照把原值覆盖为空。
function redactSensitiveFields(value) {
  if (Array.isArray(value)) return value.map(redactSensitiveFields);
  if (!value || typeof value !== "object") return value;
  const out = {};
  for (const [key, child] of Object.entries(value)) {
    if (["idCard", "id_card", "phone"].includes(key)) out[key] = "";
    else out[key] = redactSensitiveFields(child);
  }
  return out;
}

function preserveSensitiveFields(incoming, existing) {
  if (Array.isArray(incoming)) return incoming.map((item, i) => preserveSensitiveFields(item, Array.isArray(existing) ? existing[i] : undefined));
  if (!incoming || typeof incoming !== "object") return incoming;
  const out = { ...incoming };
  for (const key of Object.keys(out)) {
    if (["idCard", "id_card", "phone"].includes(key)) {
      if (existing && Object.prototype.hasOwnProperty.call(existing, key)) out[key] = existing[key];
    } else if (out[key] && typeof out[key] === "object") {
      out[key] = preserveSensitiveFields(out[key], existing && existing[key]);
    }
  }
  return out;
}

export async function onRequestGet(context) {
  const user = await getAuthenticatedUser(context);
  if (!user) {
    return jsonResp({ ok: false, error: "未登录或登录已过期" }, 401);
  }

  const db = context.env.DB;
  try {
    const roomsRes = await db.prepare("SELECT * FROM rooms ORDER BY room_no ASC").all();
    const initializedRow = await db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM system_config) +
        (SELECT COUNT(*) FROM rooms) +
        (SELECT COUNT(*) FROM online_orders) +
        (SELECT COUNT(*) FROM peripherals) +
        (SELECT COUNT(*) FROM ledger_records) +
        (SELECT COUNT(*) FROM cafe_rentals) +
        (SELECT COUNT(*) FROM peripheral_incidents) AS total
    `).first();
    if (!initializedRow || Number(initializedRow.total) === 0) {
      return jsonResp({ ok: true, initialized: false, state: null });
    }

    const [
      cfgRes,
      chRes,
      ordersRes,
      catsRes,
      perisRes,
      cafeRes,
      incRes,
      logsRes,
      ledgerRes
    ] = await Promise.all([
      db.prepare("SELECT * FROM system_config").all(),
      db.prepare("SELECT * FROM payment_channels ORDER BY sort_order ASC").all(),
      db.prepare("SELECT * FROM online_orders ORDER BY created_at DESC").all(),
      db.prepare("SELECT * FROM peripheral_categories ORDER BY sort_order ASC").all(),
      db.prepare("SELECT * FROM peripherals ORDER BY rowid ASC").all(),
      db.prepare("SELECT * FROM cafe_rentals ORDER BY rent_time DESC").all(),
      db.prepare("SELECT * FROM peripheral_incidents WHERE status IN ('pending','repairing') ORDER BY created_time DESC").all(),
      db.prepare("SELECT * FROM peripheral_logs ORDER BY log_time DESC LIMIT 300").all(),
      db.prepare("SELECT * FROM ledger_records ORDER BY biz_date DESC, biz_time DESC").all()
    ]);

    const cfgMap = {};
    (cfgRes.results || []).forEach(r => {
      try { cfgMap[r.cfg_key] = JSON.parse(r.cfg_value); } catch (e) { cfgMap[r.cfg_key] = r.cfg_value; }
    });


    const rooms = (roomsRes.results || []).map(r => ({
      roomUid: r.id,
      id: r.room_no,
      type: r.type,
      todayDayPrice: r.today_day_price,
      maxCheckInDays: r.max_check_in_days,
      todayHourPrice: r.today_hour_price,
      defaultDayPrice: r.default_day_price,
      defaultHourPrice: r.default_hour_price,
      otaBottomRef: r.ota_bottom_ref,
      status: r.status,
      pc: {
        cpu: r.pc_cpu,
        gpu: r.pc_gpu,
        monitor: r.pc_monitor,
        ram: r.pc_ram
      },
      stay: r.stay_json ? JSON.parse(r.stay_json) : null
    }));

    // 从数据库 img_data 列完整还原外设图片
    const peripherals = (perisRes.results || []).map(p => ({
      id: p.id,
      name: p.name,
      category: p.category,
      imgUrl: p.img_data || "",
      rentFee: p.rent_fee,
      total: p.total,
      available: p.available,
      repair: p.repair,
      damaged: p.damaged,
      active: Boolean(p.active)
    }));

    const damageList = [];
    const repairItems = [];
    (incRes.results || []).forEach(inc => {
      if (inc.incident_type === "damage") {
        const faultText = inc.fault || "";
        damageList.push({
          id: inc.id,
          periId: inc.peri_id,
          periName: inc.peri_name,
          qty: inc.qty,
          faultDesc: faultText,
          fault: faultText,
          sourceLabel: inc.source_label,
          guestName: inc.guest_name,
          time: inc.created_time,
          operator: inc.operator,
          status: inc.status,
          handleNote: inc.handle_note
        });
      } else {
        repairItems.push({
          id: inc.id,
          periId: inc.peri_id,
          periName: inc.peri_name,
          qty: inc.qty,
          fault: inc.fault,
          contact: inc.contact,
          address: inc.address,
          sendTime: inc.created_time,
          operator: inc.operator
        });
      }
    });

    const peripheralById = new Map((perisRes.results || []).map(p => [String(p.id || ''), p]));
    const peripheralBorrowLogs = [];
    const peripheralStockLogs = [];
    (logsRes.results || []).forEach(lg => {
      // 操作流水以稳定的外设 ID 为准；只有历史流水缺少 ID 时才回退名称匹配。
      const livePeri = peripheralById.get(String(lg.peri_id || ''));
      const legacyPeri = !livePeri ? (perisRes.results || []).find(p => String(p.name || '') === String(lg.peri_name || '')) : null;
      const periId = livePeri?.id || lg.peri_id || legacyPeri?.id || '';
      const periImage = livePeri?.img_data || legacyPeri?.img_data || lg.peri_img_snapshot || '';
      if (lg.log_type === "borrow") {
        peripheralBorrowLogs.push({
          id: lg.id,
          time: lg.log_time,
          targetType: lg.target_type,
          targetNo: lg.target_no,
          guestName: lg.guest_name,
          periName: lg.peri_name,
          periId,
          periImage,
          qty: lg.qty,
          action: lg.action,
          amount: lg.amount,
          operator: lg.operator
        });
      } else {
        peripheralStockLogs.push({
          id: lg.id,
          time: lg.log_time,
          periName: lg.peri_name,
          periId,
          periImage,
          action: lg.action,
          deltaQty: lg.qty,
          totalAfter: lg.total_after,
          operator: lg.operator
        });
      }
    });

    const assembledState = {
      currentShiftName: cfgMap.currentShiftName || "白班",
      currentCashier: cfgMap.currentCashier || "张悦",
      offlineChannels: (chRes.results || [])
        .filter(c => c.channel_type === "offline")
        .map(c => ({ id: c.id, name: c.name, enabled: Boolean(c.enabled) })),
      otaPlatforms: (chRes.results || [])
        .filter(c => c.channel_type === "online")
        .map(c => ({ id: c.id, name: c.name, enabled: Boolean(c.enabled) })),
      peripheralCategories: (catsRes.results || []).map(c => c.name),
      peripherals,
      damageList,
      repairItems,
      cafeRentals: (cafeRes.results || []).map(cf => ({
        id: cf.id,
        guestName: cf.guest_name,
        idCard: cf.id_card,
        phone: cf.phone,
        machineNo: cf.machine_no,
        periId: cf.peri_id,
        periName: cf.peri_name,
        qty: cf.qty,
        rentFee: cf.rent_fee,
        deposit: cf.deposit,
        channel: cf.channel,
        rentTime: cf.rent_time,
        operator: cf.operator
      })),
      peripheralBorrowLogs,
      peripheralStockLogs,
      onlineOrders: (ordersRes.results || []).map(o => ({
        orderNo: o.order_no,
        platform: o.platform,
        status: o.status ?? 0,
        guestName: o.guest_name,
        idCard: o.id_card,
        phone: o.phone,
        roomTypeHint: o.room_type_hint,
        days: o.days,
        bottomPrice: o.bottom_price,
        used: Boolean(o.used),
        usedRoom: o.used_room || "",
        reservedRoom: o.reserved_room || "",
        bookedRooms: o.booked_rooms || 1,
        bookedRooms2: o.booked_rooms_2 || 0,
        platformStayRange: o.platform_stay_range || "",
        actualStayRange: o.actual_stay_range || ""
      })),
      rooms,
      ledger: (ledgerRes.results || []).map(l => ({
        id: l.id,
        date: l.biz_date,
        time: l.biz_time,
        shift: l.shift,
        receiptBizDate: l.receipt_biz_date || l.biz_date,
        receiptShift: l.receipt_shift || l.shift,
        roomId: l.room_id,
        guestName: l.guest_name,
        idCard: l.id_card,
        payMode: l.pay_mode,
        channel: l.channel,
        bizType: l.biz_type,
        desc: l.description,
        stdFee: l.std_fee,
        fee: l.fee,
        deposit: l.deposit,
        cashier: l.cashier,
        auditStatus: l.audit_status,
        locked: Boolean(l.locked)
      })),

    };

    // 非管理员身份证号和手机号脱敏；上面的财务权限过滤在脱敏前执行。
    const responseState = user.role === "admin" ? assembledState : redactSensitiveFields(assembledState);
    return jsonResp({
      ok: true,
      initialized: true,
      version: cfgMap.syncVersion || "1",
      state: responseState
    });
  } catch (err) {
    return jsonResp({ ok: false, error: err.message }, 500);
  }
}

export async function onRequestPost(context) {
  const user = await getAuthenticatedUser(context);
  if (!user) {
    return jsonResp({ ok: false, error: "未登录或登录已过期" }, 401);
  }

  const db = context.env.DB;
  let syncLockToken = "";
  let syncLockReleased = false;
  try {
    const body = await context.request.json();
    const st = body && body.state;
    if (!st || !Array.isArray(st.rooms)) {
      return jsonResp({ ok: false, error: "无效的业务数据包" }, 400);
    }

    // 非管理员收到的是脱敏快照。同步前将已有业务记录中的身份证号/手机号从 D1 合并回来，
    // 避免正常入住、退房、外设租赁或自动保存时把数据库中的原始资料清空。
    if (user.role !== "admin") {
      const [oldRooms, oldOrders, oldCafe, oldLedger] = await Promise.all([
        db.prepare("SELECT id, stay_json FROM rooms").all(),
        db.prepare("SELECT order_no, guest_name, id_card, phone FROM online_orders").all(),
        db.prepare("SELECT id, guest_name, id_card, phone FROM cafe_rentals").all(),
        db.prepare("SELECT id, id_card FROM ledger_records").all()
      ]);
      const roomMap = new Map((oldRooms.results || []).map(x => { let stay=null; try { stay=x.stay_json ? JSON.parse(x.stay_json) : null; } catch {} return [String(x.id), stay]; }));
      const orderMap = new Map((oldOrders.results || []).map(x => [String(x.order_no), { guestName:x.guest_name, idCard:x.id_card, phone:x.phone }]));
      const cafeMap = new Map((oldCafe.results || []).map(x => [String(x.id), { guestName:x.guest_name, idCard:x.id_card, phone:x.phone }]));
      const ledgerMap = new Map((oldLedger.results || []).map(x => [String(x.id), { idCard:x.id_card }]));
      st.rooms = st.rooms.map(room => ({ ...room, stay: preserveSensitiveFields(room.stay, roomMap.get(String(room.id))) }));
      st.onlineOrders = (st.onlineOrders || []).map(item => preserveSensitiveFields(item, orderMap.get(String(item.orderNo))));
      st.cafeRentals = (st.cafeRentals || []).map(item => preserveSensitiveFields(item, cafeMap.get(String(item.id))));
      st.ledger = (st.ledger || []).map(item => preserveSensitiveFields(item, ledgerMap.get(String(item.id))));
    }

    // 财务流水采用追加式保护：任何角色都不能删除既有流水或改写金额/业务事实。
    // 财务审核状态仅由管理员处理；交班锁定仅由服务端交班接口执行。
    const existingLedgerForAppend = await db.prepare("SELECT * FROM ledger_records").all();
    const canViewStatsForSync = true;
    const existingLedgerMapForAppend = new Map((existingLedgerForAppend.results || []).map(row => [String(row.id), row]));
    const submittedLedgerForAppend = Array.isArray(st.ledger) ? st.ledger : [];
    const submittedLedgerMapForAppend = new Map(submittedLedgerForAppend.map(row => [String(row.id), row]));
    // 所有新财务流水必须由服务端业务 API 创建。bootstrap 仅同步已存在的只读流水快照，不能充当记账入口。
    for (const item of submittedLedgerForAppend) {
      if (!existingLedgerMapForAppend.has(String(item.id))) {
        return jsonResp({ ok:false, error:"财务流水只能由服务端业务接口创建，禁止通过全量同步伪造流水或金额。" }, 403);
      }
    }
    // OTA 订单池是外部平台/服务端核销数据源，不能由浏览器快照改写底价、核销状态或预订房间。
    const orderDbRes = await db.prepare("SELECT * FROM online_orders ORDER BY order_no").all();
    const orderDbCanonical = (orderDbRes.results || []).map(o => ({
      orderNo:String(o.order_no), platform:String(o.platform), status:Number(o.status ?? 0), guestName:String(o.guest_name||""),
      idCard:String(o.id_card||""), phone:String(o.phone||""), roomTypeHint:String(o.room_type_hint||""), days:Number(o.days)||1,
      bottomPrice:Number(o.bottom_price)||0, used:Boolean(o.used), usedRoom:String(o.used_room||""), reservedRoom:String(o.reserved_room||""),
      bookedRooms:Number(o.booked_rooms)||1, bookedRooms2:Number(o.booked_rooms_2)||0,
      platformStayRange:String(o.platform_stay_range||""), actualStayRange:String(o.actual_stay_range||"")
    })).sort((a,b)=>a.orderNo.localeCompare(b.orderNo));
    const submittedOrderCanonical = (Array.isArray(st.onlineOrders) ? st.onlineOrders : []).map(o => ({
      orderNo:String(o.orderNo), platform:String(o.platform), status:Number(o.status ?? 0), guestName:String(o.guestName||""),
      idCard:String(o.idCard||""), phone:String(o.phone||""), roomTypeHint:String(o.roomTypeHint||""), days:Number(o.days)||1,
      bottomPrice:Number(o.bottomPrice)||0, used:Boolean(o.used), usedRoom:String(o.usedRoom||""), reservedRoom:String(o.reservedRoom||""),
      bookedRooms:Number(o.bookedRooms)||1, bookedRooms2:Number(o.bookedRooms2)||0,
      platformStayRange:String(o.platformStayRange||""), actualStayRange:String(o.actualStayRange||"")
    })).sort((a,b)=>a.orderNo.localeCompare(b.orderNo));
    if (JSON.stringify(orderDbCanonical) !== JSON.stringify(submittedOrderCanonical)) {
      return jsonResp({ ok:false, error:"OTA订单、平台底价、核销及预订状态只能由服务端订单接口更新，请刷新页面后重试。" }, 403);
    }
    for (const [id, oldRow] of (canViewStatsForSync ? existingLedgerMapForAppend : new Map())) {
      const next = submittedLedgerMapForAppend.get(id);
      if (!next) return jsonResp({ ok:false, error:"财务流水为追加式记录，不能删除已有流水；如需冲正，请新增退款/调整流水。" }, 403);
      const immutable = [
        ["date","biz_date"],["time","biz_time"],["shift","shift"],["roomId","room_id"],
        ["guestName","guest_name"],["idCard","id_card"],["payMode","pay_mode"],["channel","channel"],
        ["bizType","biz_type"],["desc","description"],["stdFee","std_fee"],
        ["fee","fee"],["deposit","deposit"],["cashier","cashier"]
      ];
      for (const [clientKey, dbKey] of immutable) {
        const numeric = ["stdFee","fee","deposit"].includes(clientKey);
        const a = next[clientKey] ?? (numeric ? 0 : "");
        const b = oldRow[dbKey] ?? (numeric ? 0 : "");
        if (String(a) !== String(b)) return jsonResp({ ok:false, error:"已有财务流水不可直接改写金额、日期、班次、客人或业务内容；请使用新增冲正/退款流水。" }, 403);
      }
      if (Boolean(next.locked) !== Boolean(oldRow.locked)) {
        return jsonResp({ ok:false, error:"流水锁定/解锁只能由服务端交接班接口执行。" }, 403);
      }
      if (user.role !== "admin" && String(next.auditStatus || "pending") !== String(oldRow.audit_status || "pending")) {
        return jsonResp({ ok:false, error:"只有超级管理员可以修改财务审核状态。" }, 403);
      }
    }

    // D1 原子租约锁：先抢锁，再读取版本并写入，避免两个请求同时通过版本检查。
    syncLockToken = crypto.randomUUID();
    const lockNow = Date.now();
    await db.prepare(`INSERT INTO sync_lock (id, lock_token, expires_at)
      VALUES (1, ?1, ?2)
      ON CONFLICT(id) DO UPDATE SET lock_token = excluded.lock_token, expires_at = excluded.expires_at
      WHERE sync_lock.expires_at < ?3`)
      .bind(syncLockToken, lockNow + 120000, lockNow).run();
    const lockRow = await db.prepare("SELECT lock_token FROM sync_lock WHERE id = 1").first();
    if (!lockRow || lockRow.lock_token !== syncLockToken) {
      syncLockToken = "";
      return jsonResp({ ok: false, busy: true, error: "另一台电脑正在保存数据，请稍候重试。" }, 409);
    }

    // 锁已取得，再检查版本；只有版本仍匹配的请求可以覆盖保存。
    const versionRow = await db.prepare("SELECT cfg_value FROM system_config WHERE cfg_key = 'syncVersion'").first();
    let serverVersion = "";
    if (versionRow?.cfg_value) {
      try { serverVersion = String(JSON.parse(versionRow.cfg_value)); }
      catch { serverVersion = String(versionRow.cfg_value); }
    }
    const clientVersion = String(body.version || "");
    if (serverVersion && clientVersion !== serverVersion) {
      return jsonResp({ ok: false, conflict: true, error: "数据已被其他电脑更新。为避免覆盖新数据，请刷新页面后重新操作。", version: serverVersion }, 409);
    }

    // 班次由程序按北京时间自动计算，不允许全量状态同步写入班次配置。

    // 服务端权限校验：前端隐藏按钮不是安全边界。非 admin 角色只能提交被明确授权的变更。
    if (user.role !== "admin") {
      const [dbRoomsRes, dbCatsRes, dbChannelsRes, dbCfgRes, dbLedgerAuditRes] = await Promise.all([
        db.prepare("SELECT * FROM rooms").all(),
        db.prepare("SELECT name FROM peripheral_categories ORDER BY sort_order ASC").all(),
        db.prepare("SELECT id, channel_type, name, enabled, sort_order FROM payment_channels ORDER BY channel_type, sort_order").all(),
        db.prepare("SELECT cfg_key, cfg_value FROM system_config WHERE cfg_key != 'syncVersion'").all(),
        db.prepare("SELECT id, audit_status FROM ledger_records").all()
      ]);
      // 账目统计可查看，但夜审核准结论只能由管理员修改。
      const oldAuditById = new Map((dbLedgerAuditRes.results || []).map(x => [String(x.id), x]));
      const submittedLedgerIds = new Set((st.ledger || []).map(x => String(x.id)));
      if (canViewStatsForSync) {
        for (const oldId of oldAuditById.keys()) {
          if (!submittedLedgerIds.has(oldId)) return jsonResp({ok:false,error:"收银员和主管不能删除已有账目流水。"},403);
        }
      }
      const oldLedgerRowsRes = await db.prepare("SELECT * FROM ledger_records").all();
      const oldLedgerRows = new Map((oldLedgerRowsRes.results || []).map(x => [String(x.id), x]));
      for (const item of (canViewStatsForSync ? (st.ledger || []) : [])) {
        const old = oldAuditById.get(String(item.id));
        if (old && String(item.auditStatus || "pending") !== String(old.audit_status || "pending")) {
          return jsonResp({ok:false, error:"当前角色不能修改财务审核状态，请联系管理员处理。"},403);
        }
        if (old) {
          const row = oldLedgerRows.get(String(item.id));
          const immutableChecks = [
            ["date", "biz_date"], ["time", "biz_time"], ["shift", "shift"], ["roomId", "room_id"],
            ["guestName", "guest_name"], ["payMode", "pay_mode"], ["channel", "channel"],
            ["bizType", "biz_type"], ["desc", "description"], ["stdFee", "std_fee"],
            ["fee", "fee"], ["deposit", "deposit"], ["cashier", "cashier"]
          ];
          for (const [clientKey, dbKey] of immutableChecks) {
            const a = item[clientKey] ?? (clientKey === "stdFee" || clientKey === "fee" || clientKey === "deposit" ? 0 : "");
            const b = row?.[dbKey] ?? (clientKey === "stdFee" || clientKey === "fee" || clientKey === "deposit" ? 0 : "");
            if (String(a) !== String(b)) return jsonResp({ok:false,error:"非管理员不能修改已有财务流水的金额、日期、客人、渠道或业务内容。"},403);
          }
          if (Boolean(item.locked) !== Boolean(row?.locked)) {
            return jsonResp({ok:false,error:"流水锁定/解锁只能由服务端交接班接口执行。"},403);
          }
        } else if (! ["pending", "auto_exempt", "flagged_refund"].includes(String(item.auditStatus || "pending"))) {
          return jsonResp({ ok:false, error:"当前角色不能创建已审核的账目记录。" },403);
        }
      }
      const oldRooms = new Map((dbRoomsRes.results || []).map(r => [String(r.room_no), r]));
      const newRooms = Array.isArray(st.rooms) ? st.rooms : [];
      if (newRooms.length !== oldRooms.size || newRooms.some(r => !oldRooms.has(String(r.id)))) {
        return jsonResp({ ok: false, error: "当前角色不能添加、删除或修改房号。" }, 403);
      }
      for (const r of newRooms) {
        const old = oldRooms.get(String(r.id));
        const roomPricesUnchanged = Number(r.todayDayPrice) === Number(old.today_day_price)
          && Number(r.maxCheckInDays) === Number(old.max_check_in_days)
          && Number(r.todayHourPrice) === Number(old.today_hour_price)
          && Number(r.defaultDayPrice) === Number(old.default_day_price)
          && Number(r.defaultHourPrice) === Number(old.default_hour_price)
          && Number(r.otaBottomRef) === Number(old.ota_bottom_ref);
        const roomIdentityUnchanged = String(r.type || "") === String(old.type || "");
        const pcUnchanged = String(r.pc?.cpu || "") === String(old.pc_cpu || "")
          && String(r.pc?.gpu || "") === String(old.pc_gpu || "")
          && String(r.pc?.monitor || "") === String(old.pc_monitor || "")
          && String(r.pc?.ram || "") === String(old.pc_ram || "");
        if (!roomPricesUnchanged || !roomIdentityUnchanged || (user.role === "cashier" && !pcUnchanged)) {
          return jsonResp({ ok: false, error: user.role === "cashier" ? "收银员无权修改房间资料、电脑配置或价格。" : "主管只能修改房间电脑配置，不能修改房间名称、房型或任何价格。" }, 403);
        }
      }

      // 外设库存、租赁、报损和维修已迁移到服务端业务 API；不再根据浏览器快照做权限判断。
      const oldCategories = (dbCatsRes.results || []).map(x => String(x.name));
      if (user.role === "cashier" && JSON.stringify(st.peripheralCategories || []) !== JSON.stringify(oldCategories)) {
        return jsonResp({ ok: false, error: "收银员不能修改外设分类设置。" }, 403);
      }
      const newChannels = [
        ...(st.offlineChannels || []).map((c, i) => ({ id: String(c.id ?? `offline_${i}`), channel_type: "offline", name: String(c.name ?? ""), enabled: c.enabled ? 1 : 0, sort_order: i })),
        ...(st.otaPlatforms || []).map((c, i) => ({ id: String(c.id ?? `online_${i}`), channel_type: "online", name: String(c.name ?? ""), enabled: c.enabled ? 1 : 0, sort_order: i }))
      ].sort((a, b) => a.channel_type.localeCompare(b.channel_type) || a.sort_order - b.sort_order);
      const oldChannels = (dbChannelsRes.results || []).map(c => ({ id: String(c.id), channel_type: c.channel_type, name: c.name, enabled: Number(c.enabled), sort_order: Number(c.sort_order) }));
      if (JSON.stringify(newChannels) !== JSON.stringify(oldChannels)) {
        return jsonResp({ ok: false, error: "当前角色不能修改收款渠道或线上平台设置。" }, 403);
      }
    }

    const nowStr = new Date().toISOString();
    const newVersion = String(Date.now());
    const oversizedImage = (st.peripherals || []).find(p => {
      if (typeof p.imgUrl !== "string" || !p.imgUrl.startsWith("data:image/")) return false;
      const comma = p.imgUrl.indexOf(",");
      const bytes = comma >= 0 ? Math.floor((p.imgUrl.length - comma - 1) * 3 / 4) : p.imgUrl.length;
      return bytes > 500 * 1024;
    });
    if (oversizedImage) {
      return jsonResp({ ok: false, error: `外设“${oversizedImage.name || oversizedImage.id}”的图片超过500KB，请重新上传压缩图片。` }, 413);
    }
    const [existingOfflineChannels, existingOnlineChannels] = await Promise.all([
      db.prepare("SELECT id FROM payment_channels WHERE channel_type='offline'").all(),
      db.prepare("SELECT id FROM payment_channels WHERE channel_type='online'").all()
    ]);
    const desiredOfflineChannelIds = new Set((Array.isArray(st.offlineChannels) ? st.offlineChannels : []).map((c, i) => String(c.id ?? `offline_${i}`)));
    const desiredOnlinePlatformIds = new Set((Array.isArray(st.otaPlatforms) ? st.otaPlatforms : []).map((p, i) => String(p.id ?? `online_${i}`)));
    const statements = [];
    if (Array.isArray(st.offlineChannels)) {
      for (const oldChannel of (existingOfflineChannels.results || [])) {
        if (!desiredOfflineChannelIds.has(String(oldChannel.id))) {
          statements.push(db.prepare("DELETE FROM payment_channels WHERE id=?1 AND channel_type='offline'").bind(String(oldChannel.id)));
        }
      }
    }
    if (Array.isArray(st.otaPlatforms) && user.role === "admin") {
      for (const oldPlatform of (existingOnlineChannels.results || [])) {
        if (!desiredOnlinePlatformIds.has(String(oldPlatform.id))) {
          statements.push(db.prepare("DELETE FROM payment_channels WHERE id=?1 AND channel_type='online'").bind(String(oldPlatform.id)));
        }
      }
    }

    statements.push(
      db.prepare("INSERT OR REPLACE INTO system_config (cfg_key, cfg_value, updated_at) VALUES (?1, ?2, ?3)")
        .bind("currentCashier", JSON.stringify(st.currentCashier || "张悦"), nowStr),
      db.prepare("INSERT OR REPLACE INTO system_config (cfg_key, cfg_value, updated_at) VALUES (?1, ?2, ?3)")
        .bind("syncVersion", JSON.stringify(newVersion), nowStr)
    );

    (st.offlineChannels || []).forEach((c, idx) => {
      statements.push(
        db.prepare("INSERT INTO payment_channels (id, channel_type, name, enabled, sort_order) VALUES (?1, 'offline', ?2, ?3, ?4) ON CONFLICT(id) DO UPDATE SET name=excluded.name, enabled=excluded.enabled, sort_order=excluded.sort_order WHERE payment_channels.channel_type=excluded.channel_type")
          .bind(String(c.id ?? `offline_${idx}`), String(c.name ?? ""), c.enabled ? 1 : 0, idx)
      );
    });
    (st.otaPlatforms || []).forEach((p, idx) => {
      statements.push(
        db.prepare("INSERT INTO payment_channels (id, channel_type, name, enabled, sort_order) VALUES (?1, 'online', ?2, ?3, ?4) ON CONFLICT(id) DO UPDATE SET name=excluded.name, enabled=excluded.enabled, sort_order=excluded.sort_order WHERE payment_channels.channel_type=excluded.channel_type")
          .bind(String(p.id ?? `online_${idx}`), String(p.name ?? ""), p.enabled ? 1 : 0, idx)
      );
    });


    // 房间由 /api/rooms 专用接口维护；bootstrap 快照不得创建、改名或覆盖房间配置/房态。

    // OTA 订单池由服务端同步与核销/预订 API 管理，不参与 bootstrap 快照写入。

    (st.peripheralCategories || []).forEach((cat, idx) => {
      statements.push(
        db.prepare("INSERT INTO peripheral_categories (name, sort_order) VALUES (?1, ?2) ON CONFLICT(name) DO UPDATE SET sort_order=excluded.sort_order")
          .bind(cat, idx)
      );
    });

    // 财务与库存审计事件只能由对应服务端业务 API 写入；bootstrap 不再代写审计事件。

    // 财务流水改为只追加：不再 DELETE + 全量重建。已有流水由 D1 主键和触发器保护。
    (st.ledger || []).forEach(l => {
      statements.push(
        db.prepare(`INSERT OR IGNORE INTO ledger_records (
          id, biz_date, biz_time, shift, room_id, guest_name, id_card, pay_mode, channel, biz_type, description, std_fee, fee, deposit, cashier, audit_status, locked
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)`)
          .bind(
            l.id ?? "",
            l.date ?? "",
            l.time ?? "",
            l.shift ?? "",
            l.roomId ?? "",
            l.guestName ?? "",
            String(l.idCard ?? "").trim(),
            l.payMode ?? "",
            l.channel ?? "",
            l.bizType ?? "",
            l.desc ?? "",
            Number(l.stdFee) || 0,
            Number(l.fee) || 0,
            Number(l.deposit) || 0,
            l.cashier ?? "",
            l.auditStatus || "pending",
            l.locked ? 1 : 0
          )
      );
    });

    // 只有 admin 可以更新审核类字段；金额、客人、日期等业务事实永远不通过快照更新。
    if (user.role === "admin") {
      (st.ledger || []).forEach(l => {
        statements.push(db.prepare(`UPDATE ledger_records
          SET audit_status = ?1
          WHERE id = ?2`)
          .bind(String(l.auditStatus || "pending"), String(l.id)));
      });
    }

    statements.push(db.prepare("UPDATE sync_lock SET lock_token = '', expires_at = 0 WHERE id = 1 AND lock_token = ?1").bind(syncLockToken));
    await db.batch(statements);
    syncLockReleased = true;
    return jsonResp({ ok: true, version: newVersion, updated_at: nowStr });
  } catch (err) {
    return jsonResp({ ok: false, error: err.message }, 500);
  } finally {
    if (syncLockToken && !syncLockReleased) {
      try {
        await db.prepare("UPDATE sync_lock SET lock_token = '', expires_at = 0 WHERE id = 1 AND lock_token = ?1").bind(syncLockToken).run();
      } catch (releaseErr) {
        console.error("释放 D1 同步锁失败:", releaseErr);
      }
    }
  }
}
