# B站方案 B 两表采集器

本目录是服务器当前 `bilibili_final_video_test.py` 入口的最小运行闭包。它只负责视频维度和视频小时快照，不包含旧 TikHub 全明细方案、评论/弹幕任务、数据库迁移、历史导出或测试库采集任务。

## 每小时链路

1. `bilibili-collector.timer` 在北京时间每个整点触发一次 oneshot 服务。
2. 入口连接目标 MySQL，并用 MySQL 命名锁防止同一任务重叠。
3. 每轮只调用 **1 次 TikHub** 投稿列表接口，目的仅是发现最新一页中的新增 BV；随后与 `videos`、`video_metric_snapshot` 已有 BV 合并，防止旧稿件丢失。TikHub 失败或返回空列表时，自动用动态 WBI 影子链路（实时读取 `/x/web-interface/nav` 的密钥并生成 `w_rid`）全量翻页发现 BV。只有 TikHub 和 WBI 同时失败时，才退回数据库已知 BV 并将任务标记为 `partial`。
4. 对每个 BV 直连 B站视频详情接口 `/x/web-interface/view`，一次取得视频标题、发布时间、累计播放、点赞、投币、收藏、分享、评论、弹幕、分P列表等公开字段。
5. 仅取详情返回的第一分P CID，再直连 `/x/player/online/total` 获取该视频采集时点的 `total_online_count`。这个数不跨分P累加。
6. 一个事务内 upsert `videos`，并向 `video_metric_snapshot` 写入本轮每 BV 一行的指标快照。任务不会写评论、弹幕、分P或独立在线快照表。
7. 无论成功、部分成功还是失败，入口都会尝试向飞书机器人发送状态、run_id、耗时、请求数、视频数和失败 BV。

看板服务只读这两张表：

```text
TikHub（每轮1次，仅发现BV）
          ↓ 失败/空列表
动态 WBI 影子全量发现
          ↓
B站直连详情 + 第一分P在线
          ↓
videos + video_metric_snapshot
          ↓
小时监控看板
```

## 文件闭包

- `bilibili_final_video_test.py`：systemd 最终入口、锁、事务、两表建表/修复、飞书通知。
- `bilibili_direct.py`：B站 JSON 请求、重试和可选进程内 Cookie。
- `bilibili_hourly_direct.py`：TikHub 单页发现、并发数、限速与请求计数。
- `bilibili_online_test.py`：第一分P瞬时在线请求。文件名沿用服务器入口的 import，内容已裁剪为运行所需函数。
- `collection_config.py`：跳过已知异常 BV，并允许部署环境追加忽略项。
- `time_utils.py`：统一生成写库用的北京时间。
- `deploy/`：systemd service、timer 和默认不启用定时器的安装脚本。
- `tests/`：最终入口、两表边界和依赖闭包的无网络单元测试。

第三方运行依赖只有 `PyMySQL`；Python 3.8 额外安装 `backports.zoneinfo`。

## 环境变量

先复制 `.env.example` 到服务器的 `/etc/bilibili-collector.env`，再在服务器上填写真实值。真实配置文件必须保持在 Git 之外，建议属主 `root:bilibili-collector`、权限 `0640`。

必填变量：

- `BILIBILI_DB_HOST`、`BILIBILI_DB_PORT`、`BILIBILI_DB_USER`、`BILIBILI_DB_PASSWORD`、`BILIBILI_DB_NAME`
- `TIKHUB_API_KEY`：只用于每轮一次的新增 BV 发现
- `FEISHU_WEBHOOK`：每轮状态通知
- `BILIBILI_SERVER_LABEL`：飞书消息中的服务器显示名，不要填写登录密码或内部凭据

可调变量：

- `BILIBILI_DIRECT_WORKERS`、`BILIBILI_DIRECT_MIN_INTERVAL`
- `BILIBILI_VIEW_RETRIES`、`BILIBILI_VIEW_TIMEOUT`
- `BILIBILI_ONLINE_RETRIES`、`BILIBILI_ONLINE_TIMEOUT`
- `BILIBILI_IGNORED_BVIDS`：逗号或空白分隔的额外忽略 BV
- `BILIBILI_COOKIE`：WBI 影子发现的风控凭据，只能保存在服务器环境文件中，绝不写入仓库或日志。Cookie 失效时 TikHub 主链仍可工作，但 WBI 影子兜底会失败；应监控飞书中的 WBI 失败提示并及时轮换

只有人工显式运行 `--init-schema` 时，入口才执行两张表的 `CREATE TABLE IF NOT EXISTS` 以及字段、备注和索引修复；默认小时入口只读校验结构后执行业务采集，不运行任何 CREATE 或 ALTER。采集账户仍需具备初始化所需的建表/变更权限和日常查询/写入权限；看板服务应继续使用独立的只读账户。

## 本地验证

从仓库根目录：

```powershell
python -m venv collector/.venv
collector/.venv/Scripts/python -m pip install -r collector/requirements.txt
$env:PYTHONPATH=(Resolve-Path collector).Path
collector/.venv/Scripts/python -m unittest discover -s collector/tests -p "test_*.py"
```

Bash：

```bash
set -Eeuo pipefail
python -m venv collector/.venv
collector/.venv/bin/python -m pip install -r collector/requirements.txt
PYTHONPATH="$PWD/collector" collector/.venv/bin/python -m unittest discover -s collector/tests -p 'test_*.py'
```

这些测试会 mock 外部请求和数据库，不调用 TikHub、B站、飞书或真实 MySQL。

## 服务器安装与启用

可从仓库根目录执行：

```bash
set -Eeuo pipefail
sudo bash collector/deploy/install_server.sh
```

也可以先进入 `collector/`：

```bash
set -Eeuo pipefail
cd collector
sudo bash deploy/install_server.sh
```

脚本安装到 `/opt/bilibili-collector`，创建隔离用户和虚拟环境，安装 systemd 单元，并在缺失时创建 `/etc/bilibili-collector.env` 模板。**安装脚本不会启动 service，也不会启用 timer。**

填好环境变量后，先在同一把采集锁保护下显式初始化或修复两表。这个命令只处理结构，不采集视频，也不发送采集通知。MySQL DDL 可能自动提交；若命令失败，先检查实际表结构再决定是否重跑，不能按事务回滚理解：

```bash
set -Eeuo pipefail
sudo systemd-run --wait --pipe --collect \
  --unit=bilibili-collector-schema-init \
  --property=User=bilibili-collector \
  --property=Group=bilibili-collector \
  --property=WorkingDirectory=/opt/bilibili-collector \
  --property=EnvironmentFile=/etc/bilibili-collector.env \
  /opt/bilibili-collector/.venv/bin/python \
  /opt/bilibili-collector/bilibili_final_video_test.py --init-schema
```

初始化摘要写入独立的 `output/bilibili_schema_init_latest.json`，不会覆盖每小时采集摘要。

核对两张表的字段、唯一键和中文备注后，再手动验证一轮采集。即使 `systemctl start` 失败，下面的写法也会保留退出码并继续展示状态和日志：

```bash
set -Eeuo pipefail
set +e
sudo systemctl start bilibili-collector.service
collector_exit=$?
set -e
sudo systemctl status bilibili-collector.service --no-pager || true
sudo journalctl -u bilibili-collector.service -n 100 --no-pager || true
if (( collector_exit != 0 )); then
  printf 'Manual collector run failed with exit code %s; timer remains disabled.\n' "$collector_exit" >&2
  exit "$collector_exit"
fi
```

每次手工重跑都会产生新的 `run_id` 和一批新快照。先检查本轮输出、飞书消息及数据库行数，不要为了查看错误反复重跑。

只有同时满足以下条件，才允许开启整点任务：手工采集退出码为 0；数据库中本轮 `run_id` 的视频数、快照数和字段值核验成功；飞书通知正确。随后再显式启用 timer：

```bash
set -Eeuo pipefail
sudo systemctl enable --now bilibili-collector.timer
systemctl list-timers bilibili-collector.timer --all
```

需要停止自动采集时：

```bash
set -Eeuo pipefail
sudo systemctl disable --now bilibili-collector.timer
```

`completed` 返回 0；`partial`、通知失败、重叠跳过或采集失败会返回非零，让 systemd 和飞书都能暴露异常。结果摘要只写入 `/opt/bilibili-collector/output/`，不应复制回 Git。
