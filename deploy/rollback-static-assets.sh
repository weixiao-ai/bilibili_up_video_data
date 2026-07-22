#!/usr/bin/env bash
set -Eeuo pipefail

die() {
  printf 'rollback-static-assets: %s\n' "$*" >&2
  exit 1
}

if [[ "${BILIBILI_STATIC_TEST_MODE:-0}" == "1" ]]; then
  static_root=${BILIBILI_STATIC_ROOT:?BILIBILI_STATIC_ROOT is required in test mode}
  test_mode=1
else
  static_root=/var/www/bilibili-hourly-dashboard
  test "$static_root" = "/var/www/bilibili-hourly-dashboard" || die "unsafe production static root"
  test_mode=0
fi

if [[ ! -d "$static_root" ]]; then
  printf 'No static root; nothing to roll back.\n'
  exit 0
fi

releases="$static_root/releases"
lock_path="$static_root/.release.lock"
current_tmp=
previous_tmp=
portable_lock=0

cleanup() {
  local status=$?
  trap - EXIT INT TERM
  [[ -z "$current_tmp" ]] || rm -f -- "$current_tmp"
  [[ -z "$previous_tmp" ]] || rm -f -- "$previous_tmp"
  if [[ "$portable_lock" == "1" ]]; then
    rmdir -- "$lock_path" 2>/dev/null || true
  fi
  exit "$status"
}
trap cleanup EXIT INT TERM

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

# A first publication intentionally has no previous link. That is a successful no-op.
if [[ ! -L "$static_root/previous" ]]; then
  if [[ -e "$static_root/previous" ]]; then
    die "previous exists but is not a symbolic link"
  fi
  printf 'No previous static release; nothing to roll back.\n'
  exit 0
fi

test -d "$releases" || die "missing releases directory"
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

current_target=$(resolve_release_link "$static_root/current")
previous_target=$(resolve_release_link "$static_root/previous")
test "$current_target" != "$previous_target" || die "current and previous resolve to the same release"
current_tmp="$static_root/.rollback-current-$$-${RANDOM}"
previous_tmp="$static_root/.rollback-previous-$$-${RANDOM}"

make_link "$previous_target" "$current_tmp"
test "$(resolve_release_link "$current_tmp")" = "$previous_target" || die "generated current rollback link changed target"
make_link "$current_target" "$previous_tmp"
test "$(resolve_release_link "$previous_tmp")" = "$current_target" || die "generated previous rollback link changed target"
mv -Tf -- "$current_tmp" "$static_root/current"
mv -Tf -- "$previous_tmp" "$static_root/previous"
printf 'Rolled static assets back to: %s\n' "$previous_target"
