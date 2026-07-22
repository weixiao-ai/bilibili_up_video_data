#!/usr/bin/env bash
set -Eeuo pipefail

backup=${1:?usage: restore-after-failure.sh /absolute/path/to/myai.backup}
script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)

if [[ "${BILIBILI_STATIC_TEST_MODE:-0}" == "1" ]]; then
  site=${BILIBILI_NGINX_SITE:?BILIBILI_NGINX_SITE is required in test mode}
  snippet=${BILIBILI_NGINX_SNIPPET:?BILIBILI_NGINX_SNIPPET is required in test mode}
else
  site=/etc/nginx/sites-available/myai
  snippet=/etc/nginx/snippets/bilibili-dashboard.conf
fi

record_event() {
  [[ -z "${BILIBILI_DEPLOY_EVENT_LOG:-}" ]] || printf '%s\n' "$1" >> "$BILIBILI_DEPLOY_EVENT_LOG"
}

test -f "$backup"
record_event restore-site
if [[ "${BILIBILI_STATIC_TEST_MODE:-0}" == "1" ]]; then
  install -m 644 "$backup" "$site"
else
  install -m 644 -o root -g root "$backup" "$site"
fi

record_event remove-snippet
rm -f -- "$snippet"

# Restore the original public site first. Static rollback is deliberately not
# part of this success chain and therefore cannot prevent the Nginx reload.
record_event nginx-test
nginx -t
record_event nginx-reload
systemctl reload nginx

record_event static-rollback
if ! bash "$script_dir/rollback-static-assets.sh"; then
  printf 'Warning: static rollback failed; original Nginx site is already restored.\n' >&2
fi

systemctl daemon-reload
record_event stop-service
systemctl disable --now bilibili-hourly-dashboard
