/**
 * ctrip.js · 携程酒店订单标准化与办理入住写入模块（完整版）
 * 逻辑说明：
 * 1. booked_rooms：记录携程平台取到的原始间数（默认 1），一直保持不变
 * 2. booked_rooms_2：已办理入住的间数，默认 0，每次确认办理入住后 +1，直到 booked_rooms_2 === booked_rooms
 * 3. status：0 = 已入住或已过离店日期，1 = 订单取消（后期新增状态可在 ORDER_STATUS_LABELS 中扩展）
 */
(function (global) {
  const DEFAULT_BOOKED_ROOMS = 1;
  const DEFAULT_BOOKED_ROOMS_2 = 0;

  // 状态码配置表（后期测试出新状态码，直接在这里加一行即可）
  const ORDER_STATUS_LABELS = {
    0: '已入住/已过离店',
    1: '订单取消'
  };

  function normalizeText(val) {
    return val === undefined || val === null ? '' : String(val).trim();
  }

  function normalizeIdCard(val) {
    return normalizeText(val).toUpperCase();
  }

  function normalizePositiveInt(val, fallback) {
    const num = parseInt(val, 10);
    return Number.isFinite(num) && num >= 0 ? num : fallback;
  }

  /**
   * 解析订单状态（兼容后期新增状态码）
   */
  function parseOrderStatus(rawStatus) {
    const code = Number(rawStatus);
    if (Number.isInteger(code) && Object.prototype.hasOwnProperty.call(ORDER_STATUS_LABELS, code)) {
      return { code, label: ORDER_STATUS_LABELS[code], isUnknown: false };
    }
    return {
      code: Number.isNaN(code) ? rawStatus : code,
      label: `未知状态(${rawStatus ?? '空'})`,
      isUnknown: true
    };
  }

  /**
   * 解析 used_room 字符串，例如 "101/102(103)" -> 2 间
   */
  function parseUsedRooms(usedRoomStr) {
    if (!usedRoomStr) return { rooms: [], checkedInCount: 0 };
    const cleaned = String(usedRoomStr)
      .replace(/\([^)]*\)/g, '')
      .replace(/（[^）]*）/g, '')
      .trim();
    if (!cleaned) return { rooms: [], checkedInCount: 0 };
    const rooms = [...new Set(cleaned.split('/').map(s => s.trim()).filter(Boolean))];
    return { rooms, checkedInCount: rooms.length };
  }

  /**
   * 标准化携程订单字段
   */
  function normalizeCtripOrder(raw = {}) {
    const guestName = normalizeText(
      raw.guest_name ?? raw.guestName ?? raw.passengerName ?? raw.contactName ?? ''
    );
    const idCard = normalizeIdCard(
      raw.id_card ?? raw.idCard ?? raw.idNumber ?? raw.certNo ?? ''
    );
    const phone = normalizeText(
      raw.phone ?? raw.guest_phone ?? raw.guestPhone ?? raw.contactPhone ?? raw.mobile ?? ''
    );

    // 平台取到的预订间数（默认 1，一直不变）
    const bookedRooms = Math.max(
      1,
      normalizePositiveInt(
        raw.booked_rooms ?? raw.bookedRooms ?? raw.roomQuantity ?? raw.rooms,
        DEFAULT_BOOKED_ROOMS
      )
    );

    // 预订间数2（已办理入住间数，默认 0）
    const bookedRooms2 = normalizePositiveInt(
      raw.booked_rooms_2 ?? raw.bookedRooms2,
      DEFAULT_BOOKED_ROOMS_2
    );

    const days = Math.max(1, parseInt(raw.days ?? raw.nights ?? 1, 10) || 1);
    const bottomPrice = Number(raw.bottom_price ?? raw.bottomPrice ?? raw.costPrice ?? raw.amount ?? 0) || 0;
    const statusCode = raw.status !== undefined && raw.status !== null && raw.status !== '' ? Number(raw.status) : 0;
    const usedRoom = normalizeText(raw.used_room ?? raw.usedRoom ?? '');

    return {
      orderNo: normalizeText(raw.order_no ?? raw.orderNo ?? raw.ctripOrderId ?? ''),
      order_no: normalizeText(raw.order_no ?? raw.orderNo ?? raw.ctripOrderId ?? ''),
      platform: '携程',
      status: statusCode,
      statusLabel: parseOrderStatus(statusCode).label,
      guestName,
      guest_name: guestName,
      idCard,
      id_card: idCard,
      phone,
      guest_phone: phone,
      bookedRooms,
      booked_rooms: bookedRooms,
      bookedRooms2,
      booked_rooms_2: bookedRooms2,
      days,
      bottomPrice,
      bottom_price: bottomPrice,
      roomTypeHint: normalizeText(raw.roomTypeHint ?? raw.room_type ?? ''),
      usedRoom,
      used_room: usedRoom,
      used: bookedRooms2 >= bookedRooms || Boolean(raw.used)
    };
  }

  /**
   * 拉取携程订单列表（从真实接口或数据库读取，无硬编码测试数据）
   */
  async function fetchCtripOrders(fetcher) {
    if (typeof fetcher !== 'function') {
      return [];
    }
    const list = await fetcher();
    return Array.isArray(list) ? list.map(normalizeCtripOrder) : [];
  }

  /**
   * 携程线上订单办理入住：
   * 1. 入住前检查 booked_rooms_2 和 used_room 是否已经达到 booked_rooms
   * 2. 写入 guest_name、id_card、phone
   * 3. booked_rooms 保持不变，booked_rooms_2 执行 +1
   */
  async function checkInCtripOrder(params = {}, apiPost = null) {
    const orderNo = normalizeText(params.order_no ?? params.orderNo);
    const roomId = normalizeText(params.room_id ?? params.roomId);
    const guestName = normalizeText(params.guest_name ?? params.guestName);
    const idCard = normalizeIdCard(params.id_card ?? params.idCard);
    const phone = normalizeText(params.phone ?? params.guest_phone ?? params.guestPhone);

    const bookedRooms = Math.max(
      1,
      normalizePositiveInt(params.booked_rooms ?? params.bookedRooms, DEFAULT_BOOKED_ROOMS)
    );
    const prevBookedRooms2 = normalizePositiveInt(
      params.booked_rooms_2 ?? params.bookedRooms2,
      DEFAULT_BOOKED_ROOMS_2
    );
    const prevUsedRoom = normalizeText(params.used_room ?? params.usedRoom ?? '');
    const { rooms: usedRoomList, checkedInCount } = parseUsedRooms(prevUsedRoom);

    if (!guestName || !idCard || !phone) {
      throw new Error('携程订单办理入住失败：guest_name、id_card、phone 必须完整');
    }

    if (prevBookedRooms2 >= bookedRooms || checkedInCount >= bookedRooms) {
      throw new Error(`携程订单 ${orderNo} 已达到最大预订间数（${bookedRooms} 间），禁止重复办理入住`);
    }

    const nextBookedRooms2 = prevBookedRooms2 + 1;
    if (roomId && !usedRoomList.includes(roomId)) {
      usedRoomList.push(roomId);
    }
    const nextUsedRoom = usedRoomList.join('/');
    const isAllCompleted = nextBookedRooms2 >= bookedRooms;

    const payload = {
      order_no: orderNo,
      platform: '携程',
      room_id: roomId,
      guest_name: guestName,
      id_card: idCard,
      phone: phone,
      booked_rooms: bookedRooms,         // 保持平台原值不变
      booked_rooms_2: nextBookedRooms2,  // 每次办理入住 +1
      used_room: nextUsedRoom,
      used: isAllCompleted ? 1 : 0,
      checkin_time: params.checkin_time || new Date().toISOString().slice(0, 19).replace('T', ' '),
      checkout_time: params.checkout_time || ''
    };

    if (typeof apiPost === 'function') {
      await apiPost('/api/online-orders/checkin', payload);
    }

    return payload;
  }

  const CtripModule = {
    DEFAULT_BOOKED_ROOMS,
    DEFAULT_BOOKED_ROOMS_2,
    ORDER_STATUS_LABELS,
    parseOrderStatus,
    parseUsedRooms,
    normalizeCtripOrder,
    fetchCtripOrders,
    checkInCtripOrder
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = CtripModule;
  }
  global.CtripModule = CtripModule;
})(typeof window !== 'undefined' ? window : globalThis);
