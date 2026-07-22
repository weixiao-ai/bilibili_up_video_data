#!/usr/bin/env bash
set -Eeuo pipefail

die() {
  printf 'publish-static-assets: %s\n' "$*" >&2
  exit 1
}

if [[ "${BILIBILI_STATIC_TEST_MODE:-0}" == "1" ]]; then
  project_root=${BILIBILI_PROJECT_ROOT:?BILIBILI_PROJECT_ROOT is required in test mode}
  static_root=${BILIBILI_STATIC_ROOT:?BILIBILI_STATIC_ROOT is required in test mode}
  test_mode=1
else
  project_root=/opt/bilibili-hourly-dashboard
  static_root=/var/www/bilibili-hourly-dashboard
  test_mode=0
fi

asset_source="$project_root/dist/client/assets"
favicon_source="$project_root/dist/client/favicon.svg"
releases="$static_root/releases"
lock_path="$static_root/.release.lock"
release_real=
current_tmp=
previous_tmp=
published=0
portable_lock=0

cleanup() {
  local status=$?
  trap - EXIT INT TERM
  [[ -z "$current_tmp" ]] || rm -f -- "$current_tmp"
  [[ -z "$previous_tmp" ]] || rm -f -- "$previous_tmp"
  if [[ "$published" == "0" && -n "$release_real" ]]; then
    validate_release_target "$release_real"
    rm -rf -- "$release_real"
  fi
  if [[ "$portable_lock" == "1" ]]; then
    rmdir -- "$lock_path" 2>/dev/null || true
  fi
  exit "$status"
}
trap cleanup EXIT INT TERM

if [[ "$test_mode" == "1" ]]; then
  mkdir -p "$releases"
else
  test "$static_root" = "/var/www/bilibili-hourly-dashboard" || die "unsafe production static root"
  install -d -o root -g www-data -m 750 "$static_root" "$releases"
fi

acquire_release_lock() {
  if [[ "$test_mode" == "1" && "$(uname -s)" =~ ^(MINGW|MSYS|CYGWIN) ]]; then
    local attempt
    for attempt in {1..400}; do
      if mkdir -- "$lock_path" 2>/dev/null; then
        portable_lock=1
        return 0
      fi
      sleep 0.05
    done
    die "timed out waiting for release lock: $lock_path"
  else
    exec {release_lock_fd}>"$lock_path"
    flock -x -w 30 "$release_lock_fd" || die "timed out waiting for release lock: $lock_path"
  fi
}

acquire_release_lock
[[ -z "${BILIBILI_STATIC_TEST_LOCK_READY_FILE:-}" ]] || : > "$BILIBILI_STATIC_TEST_LOCK_READY_FILE"
[[ -z "${BILIBILI_STATIC_TEST_LOCK_HOLD_SECONDS:-}" ]] || sleep "$BILIBILI_STATIC_TEST_LOCK_HOLD_SECONDS"

# Everything that reads or mutates release state runs after the shared lock.
test -d "$asset_source" || die "missing asset source: $asset_source"
test -f "$favicon_source" || die "missing favicon source: $favicon_source"
releases_real=$(readlink -f -- "$releases")
test -n "$releases_real" && test -d "$releases_real" || die "cannot resolve releases directory"

validate_release_target() {
  local target=$1
  test -n "$target" && test -d "$target" || die "release target does not exist: $target"
  case "$target" in
    "$releases_real"/release-*) ;;
    *) die "release target escapes releases directory: $target" ;;
  esac
  test "$(dirname -- "$target")" = "$releases_real" || die "release target is not a direct child: $target"
}

resolve_release_link() {
  local link=$1
  test -L "$link" || die "expected symbolic link: $link"
  local target
  target=$(readlink -f -- "$link") || die "cannot resolve symbolic link: $link"
  validate_release_target "$target"
  printf '%s\n' "$target"
}

make_link() {
  local target=$1
  local link=$2
  if [[ "$test_mode" == "1" && "$(uname -s)" =~ ^(MINGW|MSYS|CYGWIN) ]]; then
    node -e 'require("node:fs").symlinkSync(process.argv[1], process.argv[2], "junction")' "$target" "$link"
  else
    ln -s "$target" "$link"
  fi
}

current_target=
if [[ -e "$static_root/current" && ! -L "$static_root/current" ]]; then
  die "current exists but is not a symbolic link"
fi
if [[ -L "$static_root/current" ]]; then
  current_target=$(resolve_release_link "$static_root/current")
fi

release_dir=$(mktemp -d -p "$releases_real" 'release-XXXXXXXX')
release_real=$(readlink -f -- "$release_dir")
validate_release_target "$release_real"
current_tmp="$static_root/.current-$$-${RANDOM}"
previous_tmp="$static_root/.previous-$$-${RANDOM}"

mkdir "$release_real/assets"
cp -a "$asset_source/." "$release_real/assets/"
install -m 640 "$favicon_source" "$release_real/favicon.svg"
test -n "$(find "$release_real/assets" -type f -print -quit)" || die "copied release contains no assets"

if [[ "$test_mode" == "1" ]]; then
  find "$release_real" -type d -exec chmod 750 {} +
  find "$release_real" -type f -exec chmod 640 {} +
else
  chown -R root:www-data "$release_real"
  find "$release_real" -type d -exec chmod 750 {} +
  find "$release_real" -type f -exec chmod 640 {} +
fi

if [[ -n "$current_target" ]]; then
  make_link "$current_target" "$previous_tmp"
  test "$(resolve_release_link "$previous_tmp")" = "$current_target" || die "generated previous link changed target"
  mv -Tf -- "$previous_tmp" "$static_root/previous"
fi

make_link "$release_real" "$current_tmp"
test "$(resolve_release_link "$current_tmp")" = "$release_real" || die "generated current link changed target"
mv -Tf -- "$current_tmp" "$static_root/current"
published=1
printf 'Published static release: %s\n' "$release_real"
