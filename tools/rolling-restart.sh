#!/usr/bin/env bash
#
# Rolling restart per akun lewat control API.
#
# Kenapa: `pm2 restart` memutus voice semua akun sekaligus. Script ini merelogin
# satu akun pada satu waktu dan menunggu akun itu kembali ke voice sebelum lanjut,
# jadi akun lain tetap berada di voice channel.
#
# Pemakaian:
#   tools/rolling-restart.sh                 # semua akun, urut seperti di /stats
#   tools/rolling-restart.sh account1 account2  # akun tertentu saja
#   HEALTH_TOKEN=... tools/rolling-restart.sh
#
# Butuh: curl dan node (untuk parsing JSON).

set -uo pipefail

BASE_URL="${BASE_URL:-http://127.0.0.1:3000}"
HEALTH_TOKEN="${HEALTH_TOKEN:-}"
TIMEOUT="${TIMEOUT:-120}"

auth_args=()
if [ -n "$HEALTH_TOKEN" ]; then
  auth_args=(-H "Authorization: Bearer $HEALTH_TOKEN")
fi

api() {
  curl -s -m 10 "${auth_args[@]}" "$@"
}

# stdin: JSON /stats, argumen: nama akun -> cetak status akun itu
status_of() {
  node -e '
    let raw = "";
    process.stdin.on("data", (chunk) => (raw += chunk));
    process.stdin.on("end", () => {
      try {
        const stats = JSON.parse(raw);
        const account = stats.accounts.find((item) => item.name === process.argv[1]);
        process.stdout.write(account ? account.status : "unknown");
      } catch {
        process.stdout.write("unknown");
      }
    });
  ' "$1"
}

stats_json=$(api "$BASE_URL/stats")
if [ -z "$stats_json" ]; then
  echo "Gagal menghubungi $BASE_URL/stats" >&2
  exit 1
fi

if [ "$#" -gt 0 ]; then
  names="$*"
else
  names=$(printf '%s' "$stats_json" | node -e '
    let raw = "";
    process.stdin.on("data", (chunk) => (raw += chunk));
    process.stdin.on("end", () => {
      try {
        const stats = JSON.parse(raw);
        process.stdout.write(stats.accounts.map((account) => account.name).join(" "));
      } catch {}
    });
  ')
fi

if [ -z "${names// /}" ]; then
  echo "Tidak ada akun yang bisa di-restart." >&2
  exit 1
fi

failed=0
for name in $names; do
  echo "== $name =="

  response=$(api -X POST "$BASE_URL/accounts/$name/reconnect")
  if ! printf '%s' "$response" | grep -q '"ok":true'; then
    echo "   gagal reconnect: $response"
    failed=1
    continue
  fi

  deadline=$((SECONDS + TIMEOUT))
  status="unknown"
  while [ "$SECONDS" -lt "$deadline" ]; do
    sleep 2
    status=$(api "$BASE_URL/stats" | status_of "$name")
    case "$status" in
      voice_connected|ready|error) break ;;
    esac
  done

  if [ "$status" = "voice_connected" ] || [ "$status" = "ready" ]; then
    echo "   ok: $status"
  else
    echo "   GAGAL: status=$status setelah ${TIMEOUT}s"
    failed=1
  fi
done

exit "$failed"
