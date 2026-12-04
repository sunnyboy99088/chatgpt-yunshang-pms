# 美团订单 JSON 接口字段说明

本文档说明 PMS 美团订单同步接口当前支持的响应结构、字段映射和状态规则。示例字段值均为脱敏/示意值，不包含真实账号凭据、Cookie、Token 或动态请求参数。

## 1. 响应结构

美团后台订单列表的完整响应通常为：

```json
{
  "status": 0,
  "message": "成功",
  "data": {
    "results": [
      { "orderId": "示例订单号", "status": "ACCEPTED" }
    ],
    "total": 1568
  }
}
```

同步接口兼容以下两种输入：
- 完整响应：`body.data.results`
- 已提取列表：`body.results` 或 `body.orders`

同步程序逐条处理完整数组，不再只截取前 10 条。响应中的 `total` 是平台分页/列表总数提示，不代替实际收到的 `results` 数组；如果平台接口本身分页，扩展端仍需按平台分页规则采集各页后再提交。

## 2. 核心字段到 PMS 的映射

| 美团 JSON 字段 | PMS 字段/用途 | 处理规则 |
|---|---|---|
| `orderId` | `online_orders.order_no` | 订单唯一编号；作为主键，同订单重复同步更新原记录。 |
| `status` | `online_orders.status` | 按第 3 节映射为内部状态码。 |
| `appointmentStatus` | `online_orders.status` | 与 `status`、`checkInStatus` 联合判定，优先识别取消、入住、未接单、已接单。 |
| `checkInStatus` | `online_orders.status` | 与订单状态联合判定。 |
| `orderDisplayLabel` / `orderLabel` | 状态辅助信息 | 仅作辅助判断，不替代明确状态字段。 |
| `contacts[].name` / `guests[].name` | `guest_name` | 优先取 `guests`，其次取 `contacts`，多人姓名以顿号连接。 |
| `contacts[].identity` / `guests[].identity` | `id_card` | 证件信息可能为空或脱敏。 |
| `contacts[].phone` / `guests[].phone` | `phone` | 联系电话可能为空。 |
| `roomName` | `room_type_hint` | 平台房型名称。 |
| `roomCount` | `booked_rooms` | 订单预订房间数，至少按 1 处理。 |
| `checkInDateString` / `checkOutDateString` | `platform_stay_range` | 取日期部分，组合为入住日期至离店日期。 |
| `checkInDate` / `checkOutDate` | 日期备用来源 | 毫秒时间戳；在字符串日期缺失时按北京时间提取日期。 |
| `realFloorPrice` | `bottom_price` | 单位为分，除以 100 转成人民币元；缺失时依次回退 `floorPrice`、`price` 等字段。 |
| `bookingTimeString` / `aptCreatTimeString` | `created_at` | 订单创建时间的备用来源。 |
| `totalRoomNightCount` | 间夜信息 | 是总间夜数，不直接作为单间入住晚数；晚数优先由入住/离店日期计算。 |
| `partRefundInfo` / `refundRecords` | 退款辅助信息 | 当前同步状态主要依据订单状态字段；部分退款明细不等同于整单取消。 |

## 3. 美团状态映射

`online_orders.status` 使用以下内部状态码：

| 内部码 | PMS 显示 | 美团样本特征 | 入住核销 |
|---:|---|---|---|
| `0` | 已接单·待入住 | `status=ACCEPTED`，或 `appointmentStatus=1050`，或 `checkInStatus=2` | 允许继续判断核销条件 |
| `1` | 已取消 | `status=CANCELED/CANCELLED/REFUNDED`，或 `appointmentStatus=1070`，或 `checkInStatus=8` | 禁止 |
| `2` | 已入住/已消费 | `status=CONSUMED/CHECKED_IN/CHECKIN`，或 `appointmentStatus=1110`，或 `checkInStatus=4` | 禁止重复入住 |
| `3` | 新订单·未接单 | `status=NEW_ORDER`，或 `appointmentStatus=1020`，或 `checkInStatus=1` | 禁止，等待平台接单 |
| `4` | 未知状态 | 无法匹配以上规则 | 禁止，需核实平台状态 |

状态判定顺序为：取消/退款 → 已入住/已消费 → 新订单未接单 → 已接单待入住 → 未知状态。这样可以避免同一条记录的辅助字段覆盖更明确的状态。

## 4. 入住登记订单选择框规则

- 选择框显示该平台已同步到 PMS 的全部订单，而不只显示待入住订单。
- 已取消、已入住/已消费、新订单未接单、未知状态、已全部核销、或已指定其他房间的订单仍可查看，但选项禁用，不能用于办理入住。
- 已接单待入住订单且入住日期晚于 PMS 当前北京时间日期时，选项以橙色背景/文字突出显示，并附加“未到入住日”提示；该颜色用于提醒，不改变平台状态。
- 正常可核销订单仍受预订间数、已核销间数、房间指定关系和重复入住检查约束。

## 5. 同步与更新行为

- 同步接口：`POST /api/sync/meituan`。
- 鉴权请求头：`X-Meituan-Sync-Key`；密钥只保存在服务端环境变量和扩展设置中，不写入本文档或源码示例。
- 接口接受 `data.results`、`results` 或 `orders` 数组。
- 同一 `orderId` 通过 `ON CONFLICT(order_no)` 更新原订单的状态、客人、房型、日期和底价等平台字段。
- PMS 本地核销字段（如 `redeemed_rooms`、`used_room`）由 PMS 入住业务维护，不应被平台订单同步清零。
- 示例中如果人为重复使用同一个 `orderId`，数据库只保留一条记录，最终状态由最后一次同步的数据决定；这属于主键更新，不代表平台同时存在两笔订单。
