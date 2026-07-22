#!/usr/bin/env bash
set -Eeuo pipefail

project_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
publish_script="$project_dir/deploy/publish-static-assets.sh"
rollback_script="$project_dir/deploy/rollback-static-assets.sh"
restore_script="$project_dir/deploy/restore-after-failure.sh"
test_root=$(mktemp -d)
trap 'rm -rf -- "$test_root"' EXIT

fail() {
  printf 'static-release.test: %s\n' "$*" >&2
  exit 1
}

make_project() {
  local root=$1
  mkdir -p "$root/dist/client/assets"
  printf 'asset-v1\n' > "$root/dist/client/assets/app.js"
  printf '<svg/>\n' > "$root/dist/client/favicon.svg"
}

run_publish() {
  BILIBILI_STATIC_TEST_MODE=1 \
  BILIBILI_PROJECT_ROOT=$1 \
  BILIBILI_STATIC_ROOT=$2 \
    "$publish_script"
}

make_test_link() {
  local target=$1
  local link=$2
  if [[ "$(uname -s)" =~ ^(MINGW|MSYS|CYGWIN) ]]; then
    node -e 'require("node:fs").symlinkSync(process.argv[1], process.argv[2], "junction")' "$target" "$link"
  else
    ln -s "$target" "$link"
  fi
}

# Every publication gets a fresh mktemp release. The second publication keeps
# the first one as a validated previous target, and rollback swaps them safely.
project_one="$test_root/project-one"
static_one="$test_root/static-one"
make_project "$project_one"
run_publish "$project_one" "$static_one"
first_target=$(readlink -f -- "$static_one/current")
run_publish "$project_one" "$static_one"
second_target=$(readlink -f -- "$static_one/current")
test "$first_target" != "$second_target" || fail "release directory was reused"
test "$(readlink -f -- "$static_one/previous")" = "$first_target" || fail "previous does not point to the first release"
case "$first_target" in
  "$static_one"/releases/release-*) ;;
  *) fail "first release target is outside the release namespace" ;;
esac
case "$second_target" in
  "$static_one"/releases/release-*) ;;
  *) fail "release target is outside the release namespace" ;;
esac
BILIBILI_STATIC_TEST_MODE=1 BILIBILI_STATIC_ROOT=$static_one "$rollback_script"
test "$(readlink -f -- "$static_one/current")" = "$first_target" || fail "rollback did not restore previous"
test "$(readlink -f -- "$static_one/previous")" = "$second_target" || fail "rollback did not preserve replaced current"

# An existing current link that resolves outside releases must stop publication.
project_two="$test_root/project-two"
static_two="$test_root/static-two"
outside="$test_root/outside-release"
make_project "$project_two"
mkdir -p "$static_two/releases" "$outside"
make_test_link "$outside" "$static_two/current"
if run_publish "$project_two" "$static_two" >/dev/null 2>&1; then
  fail "out-of-bound current symlink was accepted"
fi
test "$(readlink -f -- "$static_two/current")" = "$outside" || fail "rejected current symlink was changed"
test -z "$(find "$static_two/releases" -mindepth 1 -maxdepth 1 -print -quit)" || fail "rejected publication created a release"

# A copy error happens before the atomic current switch and leaves it untouched.
project_three="$test_root/project-three"
static_three="$test_root/static-three"
fake_bin="$test_root/fake-bin"
make_project "$project_three"
run_publish "$project_three" "$static_three"
stable_target=$(readlink -f -- "$static_three/current")
mkdir "$fake_bin"
cat > "$fake_bin/cp" <<'EOF'
#!/usr/bin/env bash
exit 73
EOF
chmod +x "$fake_bin/cp"
if PATH="$fake_bin:$PATH" run_publish "$project_three" "$static_three" >/dev/null 2>&1; then
  fail "injected copy failure unexpectedly succeeded"
fi
test "$(readlink -f -- "$static_three/current")" = "$stable_target" || fail "copy failure switched current"
test "$(find "$static_three/releases" -mindepth 1 -maxdepth 1 -type d | wc -l | tr -d ' ')" = "1" || fail "failed release was not cleaned up"

printf 'static release boundary tests passed\n'

# Concurrent first publications serialize: the waiter must observe the first
# publication and preserve it as previous instead of interleaving state reads.
project_concurrent="$test_root/project-concurrent"
static_concurrent="$test_root/static-concurrent"
ready_first="$test_root/ready-first"
out_first="$test_root/out-first"
out_second="$test_root/out-second"
make_project "$project_concurrent"
BILIBILI_STATIC_TEST_MODE=1 \
BILIBILI_PROJECT_ROOT=$project_concurrent \
BILIBILI_STATIC_ROOT=$static_concurrent \
BILIBILI_STATIC_TEST_LOCK_READY_FILE=$ready_first \
BILIBILI_STATIC_TEST_LOCK_HOLD_SECONDS=0.5 \
  "$publish_script" > "$out_first" &
pid_first=$!
for _ in {1..100}; do [[ -f "$ready_first" ]] && break; sleep 0.02; done
test -f "$ready_first" || fail "first concurrent publisher never acquired the lock"
run_publish "$project_concurrent" "$static_concurrent" > "$out_second" &
pid_second=$!
wait "$pid_first"
wait "$pid_second"
first_concurrent_line=$(tail -n 1 "$out_first")
second_concurrent_line=$(tail -n 1 "$out_second")
first_concurrent_target=${first_concurrent_line##*: }
second_concurrent_target=${second_concurrent_line##*: }
test "$(readlink -f -- "$static_concurrent/current")" = "$second_concurrent_target" || fail "concurrent first publish did not leave the waiter current"
test "$(readlink -f -- "$static_concurrent/previous")" = "$first_concurrent_target" || fail "concurrent first publish did not serialize previous"

# The same invariant must hold when current already exists.
ready_existing="$test_root/ready-existing"
out_third="$test_root/out-third"
out_fourth="$test_root/out-fourth"
BILIBILI_STATIC_TEST_MODE=1 \
BILIBILI_PROJECT_ROOT=$project_concurrent \
BILIBILI_STATIC_ROOT=$static_concurrent \
BILIBILI_STATIC_TEST_LOCK_READY_FILE=$ready_existing \
BILIBILI_STATIC_TEST_LOCK_HOLD_SECONDS=0.5 \
  "$publish_script" > "$out_third" &
pid_third=$!
for _ in {1..100}; do [[ -f "$ready_existing" ]] && break; sleep 0.02; done
test -f "$ready_existing" || fail "existing-current publisher never acquired the lock"
run_publish "$project_concurrent" "$static_concurrent" > "$out_fourth" &
pid_fourth=$!
wait "$pid_third"
wait "$pid_fourth"
third_line=$(tail -n 1 "$out_third")
fourth_line=$(tail -n 1 "$out_fourth")
third_target=${third_line##*: }
fourth_target=${fourth_line##*: }
test "$(readlink -f -- "$static_concurrent/current")" = "$fourth_target" || fail "existing-current concurrency produced the wrong current"
test "$(readlink -f -- "$static_concurrent/previous")" = "$third_target" || fail "existing-current concurrency produced the wrong previous"

# A first release has no previous. Rollback is a successful no-op.
project_no_previous="$test_root/project-no-previous"
static_no_previous="$test_root/static-no-previous"
make_project "$project_no_previous"
run_publish "$project_no_previous" "$static_no_previous" >/dev/null
only_target=$(readlink -f -- "$static_no_previous/current")
BILIBILI_STATIC_TEST_MODE=1 BILIBILI_STATIC_ROOT=$static_no_previous "$rollback_script" >/dev/null
test "$(readlink -f -- "$static_no_previous/current")" = "$only_target" || fail "no-previous rollback changed current"

# Failure restoration gives the original Nginx site priority. A failed nginx -t
# must prevent reload, static rollback, and service shutdown; success follows the
# documented restore -> remove snippet -> test -> reload -> optional rollback -> stop order.
restore_root="$test_root/restore"
fake_restore_bin="$restore_root/bin"
mkdir -p "$fake_restore_bin" "$restore_root/nginx"
backup="$restore_root/myai.bak"
site="$restore_root/nginx/myai"
snippet="$restore_root/nginx/bilibili-dashboard.conf"
event_log="$restore_root/events.log"
printf 'original-site\n' > "$backup"
printf 'changed-site\n' > "$site"
printf 'new-snippet\n' > "$snippet"
cat > "$fake_restore_bin/nginx" <<'EOF'
#!/usr/bin/env bash
exit "${NGINX_TEST_EXIT:-0}"
EOF
cat > "$fake_restore_bin/systemctl" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
chmod +x "$fake_restore_bin/nginx" "$fake_restore_bin/systemctl"
if PATH="$fake_restore_bin:$PATH" \
  NGINX_TEST_EXIT=1 \
  BILIBILI_STATIC_TEST_MODE=1 \
  BILIBILI_STATIC_ROOT=$static_no_previous \
  BILIBILI_NGINX_SITE=$site \
  BILIBILI_NGINX_SNIPPET=$snippet \
  BILIBILI_DEPLOY_EVENT_LOG=$event_log \
  "$restore_script" "$backup" >/dev/null 2>&1; then
  fail "simulated nginx failure unexpectedly continued"
fi
test "$(cat "$site")" = "original-site" || fail "nginx failure did not restore the original site file"
test ! -e "$snippet" || fail "nginx failure did not remove the added snippet"
test "$(tr '\n' ' ' < "$event_log")" = "restore-site remove-snippet nginx-test " || fail "nginx failure continued past validation"
test "$(readlink -f -- "$static_no_previous/current")" = "$only_target" || fail "nginx failure reached static rollback"

printf 'changed-site\n' > "$site"
printf 'new-snippet\n' > "$snippet"
: > "$event_log"
PATH="$fake_restore_bin:$PATH" \
NGINX_TEST_EXIT=0 \
BILIBILI_STATIC_TEST_MODE=1 \
BILIBILI_STATIC_ROOT=$static_no_previous \
BILIBILI_NGINX_SITE=$site \
BILIBILI_NGINX_SNIPPET=$snippet \
BILIBILI_DEPLOY_EVENT_LOG=$event_log \
  "$restore_script" "$backup" >/dev/null
test "$(tr '\n' ' ' < "$event_log")" = "restore-site remove-snippet nginx-test nginx-reload static-rollback stop-service " || fail "successful restoration order changed"

printf 'static release concurrency and restoration-order tests passed\n'
