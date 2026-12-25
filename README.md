# TRMNL Live – TikTok Live trên TRMNL

Plugin TRMNL hiện trạng thái live của các tài khoản **TikTok, YouTube, Facebook**:

- **Đang live** → ảnh chụp màn hình phòng live hiện tại.
- **Không live** → avatar + chữ **OFFLINE**.
- Tối đa 3 người hiện cạnh nhau trên màn hình (ưu tiên người đang live).
- Điều khiển bằng bot Telegram, báo tin khi ai đó bắt đầu / kết thúc live.

Chạy hoàn toàn trên **Cloudflare Workers** (không cần máy chủ). **Đẩy code lên nhánh `main` là bot tự cập nhật** (xem "Tự cập nhật" bên dưới).

## Cài đặt (1 lần)

### 1. Cloudflare API token
Cloudflare → *My Profile → API Tokens → Create Token* → dùng mẫu **Edit Cloudflare Workers**, rồi **thêm quyền**:
- `Account › Browser Rendering › Edit`

(Mẫu đã có sẵn Workers Scripts, Workers KV Storage, Account Settings.)

### 2. GitHub Secrets
Repo → *Settings → Secrets and variables → Actions → New repository secret*:

| Tên | Giá trị | Bắt buộc |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | token ở bước 1 | ✅ |
| `CLOUDFLARE_ACCOUNT_ID` | Account ID Cloudflare | ✅ |
| `TELEGRAM_BOT_TOKEN` | token từ @BotFather | cho bot |
| `TELEGRAM_OWNER_ID` | Telegram user ID của bạn | không (nếu bỏ trống, người đầu tiên bấm /start là chủ) |
| `TIKTOK_COOKIE` | cookie TikTok (nếu phòng live yêu cầu đăng nhập) | không |
| `GH_TOKEN` | GitHub fine-grained token, quyền **Actions: Read and write** cho repo này (để lệnh /update chạy được) | cho /update |
| `FACEBOOK_COOKIE` | cookie Facebook (bắt buộc nếu theo dõi Facebook; nên dùng tài khoản phụ) | cho Facebook |

Sau đó vào tab **Actions → Deploy Worker → Run workflow**.

### 3. TRMNL
Tạo **Private Plugin** → Strategy **Polling** → Polling URL:
`https://trmnl-live.<subdomain>.workers.dev/trmnl`
Markup: dán nội dung file [`trmnl/full.liquid`](trmnl/full.liquid).

## Tự cập nhật
Mỗi lần có code mới trên `main`, GitHub Actions (`.github/workflows/deploy.yml`) tự làm, mất khoảng 1–2 phút:
1. chạy bài thử `npm test` và đóng gói thử; không qua thì dừng, bot vẫn chạy bản cũ;
2. đưa lên Cloudflare, rồi hỏi `/health` và `/setup` của bot thật (`scripts/release.mjs`);
3. bản mới chạy lỗi thì tự quay về bản đang chạy trước đó;
4. nhắn Telegram cho chủ bot: ✅ khi xong, ⚠️ hoặc ↩️ khi lỗi. Dòng 📝 trong tin nhắn là **tiêu đề commit**, nên viết tiêu đề bằng tiếng Việt, nói rõ có gì mới.

Chỉ sửa README, `lab/`, `test/` thì bot không cập nhật. Vì `main` là bot thật, muốn thử trước thì đẩy lên nhánh khác rồi chạy workflow *Lab* trên nhánh đó (`mode=release` thử cả đường quay về bản cũ, trên Worker thử nghiệm).

Lệnh **/update** vẫn còn để chạy lại khi cần, ví dụ vừa thêm secret trên GitHub.

## Lệnh Telegram
`/status` `/shot` `/shot tên` `/add link` (TikTok/YouTube/Facebook) `/add yt tên` `/add fb tên` `/add tt tên` `/remove tên` `/list` `/settings` `/preview` `/trmnl` `/version` `/update` `/help`

- TikTok: lấy 1 khung hình từ chính luồng video mà trang live đang tải (xem "Cách lấy hình" bên dưới); dự phòng ảnh cover.
- YouTube: khi trình duyệt phát được video, bot lấy **khung hình nét** từ trình phát (từ 25/12/2026 lại phát được). Mỗi lượt TRMNL chỉ mở trang 1 lần, ngay trước khi TRMNL lấy dữ liệu (`ytDue`), ảnh nét được giữ tối đa 40 phút.
  Không có ảnh nét thì dùng **ảnh xem trước của buổi live** (`src/yt-preview.js`): cảnh thật, trễ 20–60 giây, nhưng chỉ 159×90 điểm nên mờ. Ảnh công khai cỡ lớn của YouTube (`maxresdefault_live`…) chỉ là ảnh bìa chủ kênh đặt, không phải cảnh live.
  Buổi nào trình duyệt không phát được thì bot chỉ mở trang tới khi có mẫu link ảnh xem trước, sau đó chỉ tải 1–2 ảnh nhỏ mỗi lượt.
  YouTube hỏi "Sign in to confirm you're not a bot" → bot dừng, dùng thumbnail, 30 phút sau mới thử lại. Bot không tìm cách vượt lớp kiểm tra này, không giả làm ứng dụng khác, không chặn quảng cáo.
  Đã thử (12/2026) và không dùng: đọc thẳng luồng video (YouTube trả 403); Chrome bản đầy đủ trong Cloudflare Containers (phát được, nhưng mở mới lần nào cũng bị hỏi robot — mã thử nghiệm ở commit 27c8213).
- Facebook (thử nghiệm): cần `FACEBOOK_COOKIE`.

## Cách lấy hình
Trình duyệt Cloudflare Browser Run (Chrome 159, từ tháng 12/2026) không giải mã được video H.264/AAC, nên trang TikTok báo "Try another browser" và không thể chụp màn hình video như trước.

Bot vẫn mở trang live như cũ, nhưng thay vì chụp màn hình thì:
1. bắt link luồng `.flv` mà trang tự tải, rồi tải ~700KB đầu của luồng ngay trong trang;
2. chuyển đoạn đó sang trang `/ff/` (do chính Worker phục vụ) để giải mã 1 khung hình bằng [ffmpeg.wasm](https://github.com/ffmpegwasm/ffmpeg.wasm), cắt viền đen và nén JPEG.

Hình lấy theo cách này không bị popup/nút bấm của trang che. Nếu sau này trình duyệt phát lại được video thì cách chụp màn hình cũ vẫn là phương án dự phòng.

Thư mục `public/ff/` chứa trang giải mã; `scripts/prep-ff.mjs` (tự chạy khi deploy) chép ffmpeg.wasm từ `node_modules` vào đó và chia lõi `.wasm` 32MB thành 2 phần vì Cloudflare giới hạn 25MB mỗi tệp. Lõi `@ffmpeg/core` là bản dựng FFmpeg theo giấy phép GPL; mã nguồn ở kho ffmpeg.wasm nêu trên.

Mã xử lý nằm ở `src/shot-core.js` (không phụ thuộc Cloudflare, chạy thử được với Chrome thường + `puppeteer-core`).

## Khi nào bot lấy hình
TRMNL lấy dữ liệu của plugin ngay trước khi tới lượt plugin hiện trên thiết bị (vài phút trước khi hình lên màn hình), không theo đồng hồ cố định.
- **Lúc TRMNL gọi `/trmnl`**: nếu có người TikTok đang live (bật Screen), bot lấy 1 khung hình mới rồi mới trả lời. TRMNL chờ tối đa 10 giây, nên bot dừng chờ sau 7 giây: hình nào chưa kịp thì lần này dùng hình gần nhất, phần còn lại chạy tiếp ở nền. Kết quả ghi vào khoá KV `fresh` (riêng với `state` của các lượt kiểm tra, để hai bên không ghi đè nhau).
- **Dự phòng**: nếu lượt trên không kịp, các lượt sau bot chụp đón trước theo lịch đoán từ các lần TRMNL đã gọi (`pollSchedule` / `jitDue` trong `src/store.js`).
- **Lượt kiểm tra thường** (theo "Kiểm tra mỗi N phút"): chụp mỗi lượt khi TRMNL đang thức, 30 phút/lần khi TRMNL ngủ.
- **`/preview`**: kiểm tra + chụp hình mới trước, rồi bot tự vẽ màn hình TRMNL bằng trình duyệt của Cloudflare (không cần khoá nào của TRMNL).

## Cách chia ô trên TRMNL
Mỗi người chỉ hiện **một lần** (`src/payload.js`):
- đang live + bật Screen → ô hình live (thanh tiêu đề của ô đã ghi LIVE + số người xem);
- không có ô hình + bật Status → một dòng ở phần trạng thái;
- không ai chiếu hình live → người bật Screen hiện thẻ OFFLINE lớn.
Bảng bố cục tính sẵn: `node scripts/gen-layouts.mjs` (chạy ~8 phút) → `src/layouts.json`.

## Giới hạn gói Free
- Browser Rendering: 10 phút/ngày → bot tự dừng chụp màn hình ở 540s và chuyển sang ảnh cover.
- KV: 1.000 lượt ghi/ngày → kiểm tra mỗi 10 phút (mặc định) là an toàn.
