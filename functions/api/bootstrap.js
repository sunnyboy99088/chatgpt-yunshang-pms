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
      orderRoomsRes,
      catsRes,
      perisRes,
      cafeRes,
      incRes,
      logsRes,
      ledgerRes,
      cafeFinanceRes
    ] = await Promise.all([
      db.prepare("SELECT * FROM system_config").all(),
      db.prepare("SELECT * FROM payment_channels ORDER BY sort_order ASC").all(),
      db.prepare("SELECT * FROM online_orders ORDER BY created_at DESC").all(),
      db.prepare("SELECT * FROM online_order_rooms ORDER BY order_no, slot_no").all(),
      db.prepare("SELECT * FROM peripheral_categories ORDER BY sort_order ASC").all(),
      db.prepare("SELECT * FROM peripherals ORDER BY rowid ASC").all(),
      db.prepare("SELECT * FROM cafe_rentals ORDER BY rent_time DESC").all(),
      db.prepare("SELECT * FROM peripheral_incidents WHERE status IN ('pending','repairing') ORDER BY created_time DESC").all(),
      db.prepare("SELECT * FROM peripheral_logs ORDER BY log_time DESC LIMIT 300").all(),
      db.prepare("SELECT * FROM ledger_records ORDER BY biz_date DESC, biz_time DESC").all(),
      db.prepare("SELECT * FROM cafe_rental_finance_events ORDER BY biz_date DESC, created_at DESC").all()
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

    const orderRoomGroups = new Map();
    (orderRoomsRes.results || []).forEach(unit => {
      const key = String(unit.order_no);
      if (!orderRoomGroups.has(key)) orderRoomGroups.set(key, []);
      orderRoomGroups.get(key).push({
        id: unit.id, slotNo: Number(unit.slot_no), checkinStatus: unit.checkin_status,
        roomNo: unit.room_no || "", checkinTime: unit.checkin_time || "", checkoutTime: unit.checkout_time || ""
      });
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
      cafeRentalFinanceEvents: (cafeFinanceRes.results || []).map(e => ({ eventId:e.event_id,rentalId:e.rental_id,eventKind:e.event_kind,amount:Number(e.amount||0),deposit:Number(e.deposit||0),channel:e.channel,bizDate:e.biz_date,shiftName:e.shift_name,createdAt:e.created_at,handoverId:e.handover_id||'',guestName:e.guest_name||'',machineNo:e.machine_no||'',periName:e.peri_name||'',qty:Number(e.qty||0),operator:e.operator||'' })),
      peripheralBorrowLogs,
      peripheralStockLogs,
      onlineOrders: (ordersRes.results || []).map(o => ({
        orderNo: o.order_no,
        platform: o.platform,
        status: o.status ?? 4,
        platformStatus: o.platform_status || "unknown",
        platformStatusRaw: o.platform_status_raw || "",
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
        redeemedRooms: o.redeemed_rooms || 0,
        pmsCheckedInRooms: (orderRoomGroups.get(String(o.order_no)) || []).filter(x => ["checked_in","checked_out"].includes(x.checkinStatus)).length,
        pmsCurrentStayingRooms: (orderRoomGroups.get(String(o.order_no)) || []).filter(x => x.checkinStatus === "checked_in").length,
        pmsCheckinStatus: (() => { const booked=Math.max(1,Number(o.booked_rooms)||1); const count=(orderRoomGroups.get(String(o.order_no))||[]).filter(x=>["checked_in","checked_out"].includes(x.checkinStatus)).length; return count===0?"not_checked_in":(count>=booked?"fully_checked_in":"partially_checked_in"); })(),
        orderRooms: orderRoomGroups.get(String(o.order_no)) || [],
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
        phone: l.phone || "",
        payMode: l.pay_mode,
        channel: l.channel,
        otaPlatform: l.ota_platform || "",
        otaOrderNo: l.ota_order_no || "",
        otaRoomUnitId: l.ota_room_unit_id || "",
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

    // 已登录的业务账号均可读取办理业务所需的客户资料，供入住、预订和外设租赁匹配使用。
    const responseState = assembledState;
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


// 全量快照写入已永久停用。所有业务和配置必须经各自专用 API 原子保存，
// 此端点只保留 GET 读取能力，避免浏览器旧快照覆盖其他终端的新数据。
export async function onRequestPost(context) {
  const user = await getAuthenticatedUser(context);
  if (!user) return jsonResp({ ok:false, error:"未登录或登录已过期" },401);
  return jsonResp({ ok:false, error:"全量快照写入已停用，请使用对应业务接口保存数据。" },405);
}
