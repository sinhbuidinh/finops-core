# Kế hoạch triển khai Correlation ID

Mục tiêu là dùng một `correlationId` để theo dõi thao tác từ HTTP qua saga, outbox và các lần retry, rồi dùng log và trạng thái nghiệp vụ để điều tra và phục hồi.

## Hiện trạng

HTTP giữ `X-Correlation-Id` hợp lệ hoặc sinh UUID v4, trả ID trong response header và error body, đồng thời ghi JSON log với `durationMs`. Docker context `kiri` đã chạy qua 311 test và xác minh ID trong response khớp với Docker log. Saga và outbox hiện chạy trên PostgreSQL, còn NestJS Observe trả `401` khi gửi telemetry trong lần kiểm tra.

## 1. Generate và Propagate

- [x] Giữ hợp đồng HTTP trong [`correlation-id.middleware.ts`](../src/common/correlation-id.middleware.ts). Dùng chung quy tắc kiểm tra ID tại các entry point mới.
- [x] Thêm migration PostgreSQL với cột `correlation_id` cho `fulfillment_saga_jobs` và `outbox_events`. Cho phép `NULL` để đọc được dữ liệu cũ và để các writer hiện tại vẫn chạy trong lúc triển khai.
- [x] Ghi ID hiện tại vào cùng transaction tạo saga job tại [`FulfillmentSagaService`](../src/modules/fulfillment-saga/fulfillment-saga.service.ts) và tạo event tại [`OutboxRepository`](../src/shared/infrastructure/outbox/outbox-repository.ts). Bao phủ cả câu lệnh ghi outbox trực tiếp khi saga hoàn tất hoặc thất bại. Job mới do scheduler tạo có UUID riêng được lưu ngay khi tạo.
- [x] Khi claim hàng cũ thiếu ID, sinh UUID và lưu trong transaction claim để các lần retry hoặc process khác vẫn đọc được cùng ID. [`FulfillmentSagaWorker`](../src/modules/fulfillment-saga/infrastructure/fulfillment-saga.worker.ts) và [`OutboxRelayWorker`](../src/shared/infrastructure/outbox/outbox-relay.worker.ts) thiết lập `AsyncLocalStorage` riêng cho từng job/event, bao gồm xử lý lỗi, lên lịch retry và ghi kết quả.
- [x] Với lần bàn giao từ phê duyệt sang saga, lưu ID của request thực sự enqueue job. Dùng `orderId` để nối những request độc lập trong cùng vòng đời order. Với outbound HTTP khi có adapter, truyền `X-Correlation-Id` qua adapter đó.
- [x] Xác nhận RabbitMQ có bắt buộc trong môi trường nghiệm thu hay không. Nếu có, publisher ghi ID vào thuộc tính `correlationId` của message, consumer đọc và xác thực trước khi chạy handler, và luồng redelivery giữ cùng ID. Chạy test với broker thật. Nếu môi trường dùng PostgreSQL outbox và dispatch nội bộ, ghi rõ RabbitMQ không áp dụng cho môi trường đó.

## 2. Log và Analyze

- [x] Ghi log JSON cho các bước HTTP, claim job, reserve inventory, settle ledger, publish event, retry, compensation và trạng thái cuối. Gắn `correlationId`, `action`, `outcome` cùng `orderId`, `sagaId` hoặc `eventId` theo bước. Ghi `attempt` cho retry và `durationMs` cho các bước cần đo thời gian.
- [x] Ghi lỗi với tên bước và thông tin lỗi có thể tìm kiếm. Giữ token, credential và request payload nhạy cảm ngoài log.
- [x] Chạy một luồng thành công và một luồng lỗi có retry. Kiểm tra có thể sắp xếp log theo thời gian, xác định bước lỗi, thời lượng và lần thử thành công hoặc trạng thái cuối.

## 3. Search

- [ ] Xác minh cấu hình NestJS Observe ở môi trường nghiệm thu và xử lý lỗi telemetry `401`. Gửi một request có ID biết trước, lọc theo giá trị chính xác của `correlationId` và xác nhận truy vấn trả về log HTTP, saga và outbox.
- [ ] Lưu truy vấn hoặc bộ lọc đã chạy và kết quả đã loại thông tin nhạy cảm làm bằng chứng nghiệm thu.

## 4. Recover

- [x] Ghi cách tra từ `correlationId` đến `orderId`, `sagaId`, `eventId` và mã giao dịch ledger. Khi kết quả settlement chưa rõ, kiểm tra giao dịch đã ghi trước khi retry. Dùng idempotency key nghiệp vụ hiện có cho retry/replay.
- [x] Đối soát trạng thái order, saga, wallet hold và ledger sau recovery. Với event đã dead-letter, dùng định danh event gốc và giữ ID tương quan khi replay qua cơ chế recovery được hỗ trợ.
- [x] Mở rộng [test saga recovery](../test/integration/fulfillment-saga-recovery.spec.ts) và [test order/wallet/inventory](../test/order-funds-inventory.e2e-spec.ts) để kiểm tra luồng mất response sau khi ledger đã ghi, lần xử lý tiếp theo hoàn tất được order và ledger chỉ ghi một lần.

## Kiểm thử và thứ tự triển khai

1. Triển khai migration trước writer và worker. Test dữ liệu cũ thiếu ID, xử lý song song và retry sau khi tạo worker mới.
2. Thêm test PostgreSQL cho đường đi HTTP → saga → outbox. Dùng một ID cố định và xác nhận giá trị trong hàng đã lưu, log từng bước và lần retry. Kiểm tra hai job đồng thời giữ đúng ID riêng. Giữ coverage HTTP cho ID thiếu, ID sai và request đồng thời.
3. Chạy toàn bộ unit, integration và e2e test trên `kiri` với PostgreSQL và Redis.

   ```sh
   docker --context=kiri compose exec -T -e QUOTA_TEST_REDIS_URL=redis://redis:6379 api npm run test:all
   ```

   API container cần có `INVENTORY_TEST_DATABASE_URL` trỏ tới database test. Xem [hướng dẫn test trong Compose](architecture.md#61-running-tests-with-docker-compose).

4. Xác minh truy vấn log tập trung và diễn tập recovery. Chốt checklist khi có bằng chứng cho cả hai, cộng thêm kết quả test RabbitMQ nếu broker thuộc phạm vi nghiệm thu.

## Quy trình nghiệm thu và phục hồi

### Triển khai và tìm log

1. Chạy `npm run db:migrate` trên database đích để áp dụng `024_correlation_id.sql`, sau đó mới triển khai API và worker. Các bản ghi cũ vẫn đọc được với `NULL`; lần claim đầu sẽ lưu UUID.
2. Docker Compose hiện dùng PostgreSQL outbox và dispatch nội bộ qua `OutboxEventBus`. RabbitMQ không áp dụng cho cấu hình này. Repo hiện chưa có adapter HTTP outbound cho luồng fulfillment. Khi nghiệm thu publish thành công, cần subscriber đã đăng ký cho event tương ứng; kiểm thử e2e đăng ký subscriber trên bus thật.
3. Với Observe, kiểm tra API container nhận đủ `OBSERVE_APP_KEY` và `OBSERVE_APP_SECRET` từ cùng một API key của đúng project, rồi khởi động lại API để nạp cấu hình. Log forwarding cần gói Pro trở lên. Xem [hướng dẫn cấu hình Observe](https://www.observe.nestjs.com/documentation/sdk).
4. Dùng một `X-Correlation-Id` mới và biết trước cho request thực sự enqueue saga. Với order cần phê duyệt, gửi ID đó trong request phê duyệt cuối. Ở Observe → Telemetry → Logs, chọn đúng ứng dụng và khoảng thời gian rồi lọc thuộc tính `correlationId` bằng đúng ID đã gửi. Sắp xếp tăng dần theo thời gian. Lưu bộ lọc và các trường `timestamp`, `correlationId`, `action`, `outcome`, `attempt`, `durationMs` và định danh nghiệp vụ làm bằng chứng. Với một order qua nhiều request, dùng thêm `orderId` để nối lịch sử.
5. Có thể đối chiếu stdout của Docker bằng cùng phép so khớp chính xác.

   ```sh
   docker --context=kiri compose logs --since 15m --no-log-prefix api |
     jq -Rc --arg id "$CORRELATION_ID" '
       fromjson? | select(.correlationId == $id) |
       {timestamp, correlationId, step: .details[0]}'
   ```

### Tra cứu và đối soát khi mất response settlement

Trong `psql`, đặt biến `cid` thành ID đã tra được. Truy vấn chỉ lấy định danh và trạng thái.

```sql
WITH related_orders AS (
  SELECT order_id FROM fulfillment_saga_jobs WHERE correlation_id = :'cid'
  UNION
  SELECT aggregate_id FROM outbox_events
  WHERE correlation_id = :'cid'
    AND event_name IN ('FulfillmentSagaCOMPLETED', 'FulfillmentSagaFAILED')
)
SELECT o.id AS order_id, o.state AS order_state,
       s.saga_id, s.state AS saga_state, s.attempts,
       e.event_id, e.state AS event_state, h.state AS hold_state,
       o.payload #>> '{payment,id}' AS expected_entry_id, j.entry_id AS posted_entry_id
FROM related_orders r
JOIN fulfillment_orders o ON o.id::text = r.order_id
LEFT JOIN fulfillment_saga_jobs s ON s.saga_id = o.saga_id
LEFT JOIN outbox_events e ON e.aggregate_id = r.order_id
  AND e.event_name IN ('FulfillmentSagaCOMPLETED', 'FulfillmentSagaFAILED')
LEFT JOIN wallet_payment_holds h ON h.order_id = o.id
LEFT JOIN journal_entries j
  ON j.entry_id = COALESCE(h.journal_entry_id, o.payload #>> '{payment,id}')
 AND j.tenant_id = o.tenant_id
ORDER BY e.occurred_at;
```

- Nếu settlement chưa rõ kết quả, kiểm tra journal entry theo `payment.id`, tenant, số tiền, tiền tệ và hold trước khi retry. Với saga còn `PENDING` hoặc lease `RUNNING` đã hết hạn, để worker nhận lại cùng job. Settlement dùng `sagaId` làm idempotency key và giữ nguyên `payment.id`; inventory dùng `fulfillment:<sagaId>`. Nếu saga đã kết thúc và dữ liệu đối soát mâu thuẫn, xử lý qua nghiệp vụ ledger và order hiện có trước khi can thiệp.
- Sau retry thành công, xác nhận order `CONFIRMED`, saga `COMPLETED`, hold `POSTED` trỏ tới đúng journal entry, chỉ có một bút toán settlement và số dư cùng lượng tồn kho đã khớp. Khi thất bại cuối, kiểm tra trạng thái order và saga, việc giải phóng hoặc hoàn bù hold, cùng mọi bút toán liên quan.
- Với event `DEAD_LETTER`, kiểm tra nguyên nhân, khôi phục subscriber và xác nhận handler xử lý idempotent với `eventId` gốc. Lưu trạng thái và số attempt cũ vào hồ sơ vận hành. Dùng biến `event_id` và `cid` đã đối soát, rồi đưa chính bản ghi đó về hàng chờ bằng câu lệnh dưới. Kết quả phải trả về đúng một hàng. Kiểm tra relay sau đó ghi `PUBLISHED` cùng ID.

```sql
UPDATE outbox_events
SET state = 'PENDING', attempts = 0, available_at = now(),
    locked_at = NULL, locked_by = NULL, last_error = NULL
WHERE event_id = :'event_id'::uuid
  AND correlation_id = :'cid'
  AND state = 'DEAD_LETTER'
RETURNING event_id, correlation_id, state;
```

### Bằng chứng kiểm thử trên `kiri`

Bộ kiểm thử trên Docker context `kiri` chạy với PostgreSQL và Redis. Kết quả cuối là 314 test đạt trong 62 file. Phép lọc log JSON trong e2e dùng điều kiện `entry.correlationId === 'e2e-lost-settlement-response'`. Các bước dưới đây cùng mang ID đó. Định danh order, saga, event và ledger từ fixture đã được lược bỏ.

| Bước | Lần thử | Kết quả kiểm tra |
| --- | ---: | --- |
| HTTP tạo order | | HTTP 202, ID trong response và log khớp ID gửi vào |
| Ledger settlement | 1 | Ledger đã ghi, response bị mất, log bước settlement ghi `failed` và `durationMs` |
| Compensation và retry | 1 | Nhả reservation, lên lịch thử lại |
| Inventory và settlement | 2 | Reserve và settle thành công với cùng ID |
| Outbox | 1 | Subscriber nhận cùng ID, relay ghi `published` |
| Đối soát | | Order `CONFIRMED`, hold `POSTED`, đúng một journal entry, số dư và tồn kho khớp |

Kiểm thử PostgreSQL cũng diễn tập claim đồng thời, sinh ID cho bản ghi cũ, retry với worker mới và replay bản ghi dead-letter với nguyên `eventId` và `correlationId`.

**Observe vẫn chờ nghiệm thu.** API container có `OBSERVE_APP_KEY` nhưng thiếu `OBSERVE_APP_SECRET`. Cấu hình chỉ kích hoạt gửi telemetry khi có đủ cặp khóa. Chưa có kết quả truy vấn từ dashboard Observe hoặc bằng chứng collector đã chấp nhận khóa.
