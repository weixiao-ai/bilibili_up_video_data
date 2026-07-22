#!/usr/bin/env bash
set -Eeuo pipefail

install_dir=/opt/bilibili-collector
service_user=bilibili-collector
script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
source_dir=$(cd "$script_dir/.." && pwd)
runtime_files=(
  bilibili_final_video_test.py
  bilibili_direct.py
  bilibili_hourly_direct.py
  bilibili_online_test.py
  collection_config.py
  time_utils.py
)

if [[ "${EUID}" -ne 0 ]]; then
  printf 'Run as root: sudo collector/deploy/install_server.sh\n' >&2
  exit 1
fi

for file in "${runtime_files[@]}" requirements.txt .env.example; do
  test -f "$source_dir/$file" || {
    printf 'Missing collector source file: %s\n' "$source_dir/$file" >&2
    exit 1
  }
done

if ! id "$service_user" >/dev/null 2>&1; then
  useradd --system --home-dir "$install_dir" --shell /usr/sbin/nologin "$service_user"
fi
if ! python3 -c 'import venv, ensurepip' >/dev/null 2>&1; then
  printf 'python3 venv support is missing; install the OS python3-venv package first.\n' >&2
  exit 1
fi

install -d -o root -g "$service_user" -m 0750 "$install_dir"
install -d -o "$service_user" -g "$service_user" -m 0750 "$install_dir/output"
for file in "${runtime_files[@]}"; do
  install -o root -g "$service_user" -m 0640 "$source_dir/$file" "$install_dir/$file"
done
install -o root -g "$service_user" -m 0640 "$source_dir/requirements.txt" "$install_dir/requirements.txt"

python3 -m venv "$install_dir/.venv"
"$install_dir/.venv/bin/pip" install --requirement "$install_dir/requirements.txt"
chown -R root:"$service_user" "$install_dir/.venv"
chmod -R go-w "$install_dir/.venv"

install -o root -g root -m 0644 \
  "$script_dir/bilibili-collector.service" \
  /etc/systemd/system/bilibili-collector.service
install -o root -g root -m 0644 \
  "$script_dir/bilibili-collector.timer" \
  /etc/systemd/system/bilibili-collector.timer

if [[ ! -e /etc/bilibili-collector.env ]]; then
  install -o root -g "$service_user" -m 0640 \
    "$source_dir/.env.example" /etc/bilibili-collector.env
  printf 'Created /etc/bilibili-collector.env with placeholders.\n'
fi
chown root:"$service_user" /etc/bilibili-collector.env
chmod 0640 /etc/bilibili-collector.env
systemctl daemon-reload

if grep -q 'replace_me' /etc/bilibili-collector.env; then
  printf 'Installation complete. Replace every placeholder before a manual run.\n'
else
  printf 'Installation complete. Run the service manually before enabling the timer.\n'
fi
printf 'The installer did not enable or start the service or timer.\n'
