# Creator Pulse｜B站视频小时监控 Demo

## 用途

这是面向账号拥有者的小时级视频监控看板。桌面采用左右视频工作区：左侧是最近完整小时全部正增长视频，右侧集中呈现近 30 天新视频、当前视频摘要和小时趋势。

当前版本由服务端只读查询 `bilibili_data_v2`，浏览器只调用同源 API，不接触数据库凭据。页面每 5 分钟自动刷新；标签页隐藏时暂停，重新可见后立即补刷一次。

仓库同时包含服务器整点运行的方案 B 采集端，入口和部署说明见 [`collector/README.md`](collector/README.md)。采集端与看板使用不同的系统用户和数据库权限：采集端写两张业务表，看板仅只读。

## 运行与校验

需要 Node.js 22.13.0 或更高版本：

```powershell
npm install
$env:DB_HOST='<RDS地址>'
$env:DB_PORT='3306'
$env:DB_USER='<仅有两张业务表SELECT权限的用户>'
$env:DB_PASSWORD='<密码>'
$env:DB_NAME='bilibili_data_v2'
npm run dev
```

完整校验：

```powershell
npm run lint
python -m unittest discover -s tests -p "test_*.py"
npm run build
node --experimental-strip-types --test tests/rendered-html.test.mjs
python -m venv collector/.venv
collector/.venv/Scripts/python -m pip install -r collector/requirements.txt
$env:PYTHONPATH=(Resolve-Path collector).Path
collector/.venv/Scripts/python -m unittest discover -s collector/tests -p "test_*.py"
```

在 Bash 中从仓库根目录执行采集器测试：

```bash
set -Eeuo pipefail
python -m venv collector/.venv
collector/.venv/bin/python -m pip install -r collector/requirements.txt
PYTHONPATH="$PWD/collector" collector/.venv/bin/python -m unittest discover -s collector/tests -p 'test_*.py'
```

## 页面能力

- 账号累计播放、最近完整小时新增、近 24 小时新增、最近小时增长视频数
- 左侧列出最近完整小时新增播放大于 0 的全部视频，并在固定高度内滚动
- 近 30 天视频使用单行封面横滑条；当前视频摘要合并累计播放、本小时新增、近 24 小时新增和瞬时在线
- “切换视频”使用只显示标题的轻量选择器，按发布时间倒序覆盖全部 170 个视频，并支持标题关键词过滤
- 三种趋势模式：播放对比、行为联动、在线趋势
- 播放对比固定显示当前小时蓝色实线和昨日同时段橙色虚线；两条线共用左侧“小时新增播放”轴，避免双刻度造成误读
- 行为联动使用左轴新增播放参照线和右轴点赞/投币/收藏/分享并排柱；默认只开启点赞，可独立多选或全部关闭
- 导出当前已加载范围为真正的 `.xlsx` 文件，视频信息包含 BV号与 AID
- 支持近 24 小时和按北京时间采集日期查看

## 统计口径

- 完整批次：该 `run_id` 覆盖视频数等于数据源期望视频数
- 完整批次还要求实际 BV 集合与该批次截止时所有已发布、应监控视频集合完全一致；数量相同但 BV 不同仍判定不完整
- 完整小时：相邻完整批次间隔为 45—75 分钟
- 上一完整小时必须与最近完整小时直接相邻；昨日同时段只接受 30 分钟内最近的有效小时
- 不完整批次不参与小时新增、排名和汇总
- 累计指标出现负差时标记为平台校正，该指标本区间不计新增
- 瞬时在线人数使用采集时点值，不做累计差分
- 缺失保持未知，不补 0
- 近24小时基线必须位于目标时点前后30分钟内，过远快照不冒充24小时基线

## 动态数据链路

- `GET /api/dashboard`：加载最新约 50 小时的有限窗口，供近 24 小时、昨日同时段和相邻基线计算。
- `GET /api/dashboard?date=YYYY-MM-DD`：按北京时间读取指定采集日并附带前置基线；日期严格校验，全部作为绑定参数传入。
- `GET /api/health`：只执行 `SELECT 1`，不返回数据库配置。
- 最新窗口成功结果缓存 2 分钟，历史日期缓存 30 分钟；刷新失败时只回退同一查询键最近一次成功结果，并标记为旧数据。失败结果不会进入缓存，最多保留 32 个查询键。
- MySQL 连接池上限 5，连接超时 8 秒、单次查询超时 15 秒、会话时区 `+08:00`。

运行时不读取 `app/dashboard-real-data.json`，该本地真实数据文件也被 Git 排除；公开回归测试只使用 `tests/fixtures/` 下的虚构数据。服务账户必须只对 `videos` 和 `video_metric_snapshot` 拥有 `SELECT` 权限。

现有 `video_metric_snapshot` 索引 `(bvid, snapshot_at)` 适合单视频时间序列。若后续慢查询证明扫描成本较高，建议评估 `(snapshot_at, run_id, bvid)` 复合索引以覆盖时间窗和批次筛选；当前仅提出建议，没有执行 DDL。

## 采集到看板的链路

整点任务由 [`collector/bilibili_final_video_test.py`](collector/bilibili_final_video_test.py) 执行：TikHub 每轮调用一次，仅发现新增 BV；视频详情和第一分P瞬时在线人数由 B站直连接口采集。采集结果以事务写入 `videos` 和 `video_metric_snapshot`，本看板再通过只读服务账户查询这两张表。

推荐部署顺序：

1. 先按 [`collector/README.md`](collector/README.md) 安装采集端，但不要启用 timer。
2. 在服务器外部配置 `/etc/bilibili-collector.env`，显式执行一次 `--init-schema`，核对两表结构和备注。
3. 手动运行一次 service，确认退出码为 0，并核对两表写入与飞书通知。
4. 部署并验证本看板的只读 API、页面与静态资源。
5. 最后显式启用 `bilibili-collector.timer`，让整点快照持续进入两张业务表。

采集端安装脚本默认不会启动或启用 timer，避免在环境变量、数据库权限和通知尚未核对时自动采集。

## 离线导出（仅调试）

导出器只执行 `SELECT`，读取 `bilibili_data_v2.videos` 与 `bilibili_data_v2.video_metric_snapshot`：

```powershell
$env:TARGET_V2_DB_HOST='<V2 RDS地址>'
$env:TARGET_V2_DB_PORT='3306'
$env:TARGET_V2_DB_USER='<只读用户>'
$env:TARGET_V2_DB_PASSWORD='<只读密码>'
python scripts/export_bilibili_data_v2_dashboard.py
```

离线导出不再是页面运行时数据源。

## 主要文件

- `app/page.tsx`：页面与交互
- `app/globals.css`：深色 Apple TV 风格响应式界面
- `app/dashboard-data.ts`：完整批次、完整小时、指标增量、排名和导出口径
- `app/api/dashboard/route.ts`：动态看板只读 API
- `app/server/dashboard-query.ts`：有限时间窗 SQL 与北京时间映射
- `app/server/dashboard-service.ts`：缓存、并发去重与 last-good 回退
- `app/server/db.ts`：MySQL 连接池配置
- `collector/`：方案 B 两表采集器、systemd 单元、安装脚本和无网络单元测试
- `scripts/export_bilibili_data_v2_dashboard.py`：真实库只读导出器
- `tests/rendered-html.test.mjs`：页面与业务口径回归测试
- `tests/test_exporter.py`：只读导出器测试
- `docs/playback-shared-axis-desktop.png`：桌面播放对比共享轴验收截图
- `docs/playback-shared-axis-mobile.png`：移动端播放对比共享轴验收截图

下文命令默认从项目根目录执行。

## 子路径部署

本地开发默认挂在根路径。以下命令只适用于确认过的目标目录 `/opt/bilibili-hourly-dashboard`。先准备一个不进入仓库的环境文件，再以明确的属主和权限安装：

```bash
set -Eeuo pipefail
cd /opt/bilibili-hourly-dashboard
npm ci
NEXT_PUBLIC_BASE_PATH=/bilibili npm run build

# 幂等创建无登录权限的服务组与用户。
getent group bilibili-dashboard >/dev/null || \
  sudo groupadd --system bilibili-dashboard
id -u bilibili-dashboard >/dev/null 2>&1 || \
  sudo useradd --system --gid bilibili-dashboard \
    --home-dir /nonexistent --shell /usr/sbin/nologin bilibili-dashboard
test "$(id -gn bilibili-dashboard)" = "bilibili-dashboard"

# 源码和构建产物由root持有，服务用户只能读取；运行日志目录单独授权写入。
sudo chown -R root:bilibili-dashboard /opt/bilibili-hourly-dashboard
sudo chmod -R u=rwX,g=rX,o= /opt/bilibili-hourly-dashboard

# 静态文件发布到独立公共目录，Nginx不穿越/opt源码。每次创建全新release，
# 文件完整复制并收紧权限后才原子切换current，避免残留旧hash或半更新。
sudo install -d -o bilibili-dashboard -g bilibili-dashboard -m 750 \
  /opt/bilibili-hourly-dashboard/.wrangler
sudo chown -R bilibili-dashboard:bilibili-dashboard \
  /opt/bilibili-hourly-dashboard/.wrangler
sudo chmod -R u=rwX,g=rX,o= \
  /opt/bilibili-hourly-dashboard/.wrangler

# /secure/path/bilibili-hourly-dashboard.env 应只包含真实运行配置，不能提交到仓库。
# EnvironmentFile由systemd管理器以root身份读取，仍保持root:root 0600。
sudo install -m 600 -o root -g root \
  /secure/path/bilibili-hourly-dashboard.env \
  /etc/bilibili-hourly-dashboard.env
sudo install -m 644 -o root -g root \
  deploy/bilibili-hourly-dashboard.service \
  /etc/systemd/system/bilibili-hourly-dashboard.service
sudo systemctl daemon-reload
sudo systemctl enable --now bilibili-hourly-dashboard
sudo systemctl is-active bilibili-hourly-dashboard
curl -fsS http://127.0.0.1:3002/bilibili/api/health
```

Vinext Node 进程负责 SSR 与 API；`/bilibili/assets/` 由 Nginx 从独立的 `/var/www/bilibili-hourly-dashboard/current/assets/` 提供，Nginx 无需读取 `/opt` 源码。其余 `/bilibili/` 请求使用不带尾斜杠的 `proxy_pass http://127.0.0.1:3002;`，保留原始 URI。

### Nginx 最小接入

先记录原站基线，并用时间戳和 SHA-256 备份原配置。不要直接覆盖整个站点配置：

```bash
set -Eeuo pipefail
SITE=/etc/nginx/sites-available/myai
STAMP=$(date +%Y%m%d-%H%M%S)
BACKUP=/root/myai.${STAMP}.bak
sudo install -m 600 -o root -g root "$SITE" "$BACKUP"
sudo sha256sum "$SITE" | sudo tee "${BACKUP}.sha256"
curl -fsS http://127.0.0.1/ -o /tmp/root-before.html
sha256sum /tmp/root-before.html

sudo install -m 644 -o root -g root \
  deploy/nginx-bilibili-location.conf \
  /etc/nginx/snippets/bilibili-dashboard.conf
```

只在现有 `default_server` 的 `server { ... }` 内增加一行最小 include，不移动或改写其他 location：

```nginx
include /etc/nginx/snippets/bilibili-dashboard.conf;
```

上线前必须先检查配置，再 reload，并同时验证原路径和新路径：

```bash
set -Eeuo pipefail
sudo nginx -t && \
  sudo bash /opt/bilibili-hourly-dashboard/deploy/publish-static-assets.sh && \
  sudo systemctl reload nginx
curl -fsS http://127.0.0.1/ -o /tmp/root-after.html
cmp /tmp/root-before.html /tmp/root-after.html
curl -fsS http://127.0.0.1/bilibili/ -o /tmp/bilibili.html
curl -fsS http://127.0.0.1/bilibili/api/health
curl -fsS http://127.0.0.1/bilibili/api/dashboard -o /tmp/bilibili-dashboard.json
```

### 失败回滚

任何一步失败都先恢复 Nginx 原文件并移除新增 snippet；`nginx -t` 成功后立即 reload，让原站先恢复。静态资源回滚随后执行且没有 `previous` 时会安全跳过，最后才停止新增服务。`BACKUP` 使用上一步实际生成的绝对路径：

```bash
set -Eeuo pipefail
sudo bash /opt/bilibili-hourly-dashboard/deploy/restore-after-failure.sh "$BACKUP"
curl -fsS http://127.0.0.1/ -o /tmp/root-rollback.html
cmp /tmp/root-before.html /tmp/root-rollback.html
```

若 `nginx -t` 在恢复后仍失败，不得 reload；保留备份和错误输出继续排查。静态 `releases/` 不自动删除，`previous` 始终保留上一版完整资源，确认稳定后再人工清理更早release。环境文件不在回滚时自动删除，以免误删凭据，需人工确认后处理。
