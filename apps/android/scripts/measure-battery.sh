#!/usr/bin/env bash
# Starhive Android 后台耗电与内存/冻结态量化基准采集脚本
# 封装 adb shell dumpsys batterystats / cpuinfo / meminfo / activity processes
# 用法：
#   ./apps/android/scripts/measure-battery.sh --reset
#   ./apps/android/scripts/measure-battery.sh --collect --output /tmp/after.json
#   ./apps/android/scripts/measure-battery.sh --duration 3600 --output /tmp/l0_1h.json
#   ./apps/android/scripts/measure-battery.sh --compare /tmp/before.json /tmp/after.json

set -euo pipefail

PACKAGE="dev.starhive.app"
MODE="collect"
DURATION_SEC=0
OUTPUT_FILE=""
COMPARE_A=""
COMPARE_B=""
ADB_SERIAL=""

usage() {
  cat <<'EOF'
Starhive Android 后台耗电量化基准采集脚本

选项:
  --reset                       重置 batterystats 统计（建议拔掉 USB 或先执行 battery unplug）
  --collect                     采集当前 batterystats / cpuinfo / meminfo / frozen 指标（默认）
  --duration <seconds>          先 --reset，等待指定秒数后再执行 --collect
  --compare <before> <after>    对比两次采集生成的 JSON 报告并输出降幅与验收结论
  --package <pkg>               目标 Android 包名（默认: dev.starhive.app）
  --serial <id>                 指定 adb 设备序列号（可选）
  --output <path.json>          将结构化指标写入指定 JSON 文件
  -h, --help                    显示此帮助信息
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --reset)
      MODE="reset"
      shift
      ;;
    --collect)
      MODE="collect"
      shift
      ;;
    --duration)
      MODE="timed"
      DURATION_SEC="${2:?missing duration seconds}"
      shift 2
      ;;
    --compare)
      MODE="compare"
      COMPARE_A="${2:?missing before json}"
      COMPARE_B="${3:?missing after json}"
      shift 3
      ;;
    --package)
      PACKAGE="${2:?missing package name}"
      shift 2
      ;;
    --serial)
      ADB_SERIAL="${2:?missing adb serial}"
      shift 2
      ;;
    --output)
      OUTPUT_FILE="${2:?missing output path}"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "未知参数: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

adb_cmd() {
  if [[ -n "$ADB_SERIAL" ]]; then
    adb -s "$ADB_SERIAL" "$@"
  else
    adb "$@"
  fi
}

require_adb() {
  if ! command -v adb >/dev/null 2>&1; then
    echo "错误: 未找到 adb，请先安装 Android Platform Tools 并加入 PATH。" >&2
    exit 1
  fi
  if ! adb_cmd get-state >/dev/null 2>&1; then
    echo "错误: 未检测到已连接的 Android 设备或模拟器（adb get-state 失败）。" >&2
    exit 1
  fi
}

do_reset() {
  require_adb
  echo "[measure-battery] 重置 batterystats (${PACKAGE})..."
  adb_cmd shell dumpsys batterystats --reset >/dev/null
  echo "[measure-battery] 已重置。请锁屏将应用置于后台静置后运行 --collect。"
}

do_collect() {
  require_adb
  local ts
  ts="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

  local bs_out cpu_out mem_out proc_out
  bs_out="$(adb_cmd shell dumpsys batterystats "$PACKAGE" 2>/dev/null || true)"
  cpu_out="$(adb_cmd shell dumpsys cpuinfo 2>/dev/null | grep -i "$PACKAGE" || true)"
  mem_out="$(adb_cmd shell dumpsys meminfo "$PACKAGE" 2>/dev/null || true)"
  proc_out="$(adb_cmd shell dumpsys activity processes 2>/dev/null | grep -A 12 "$PACKAGE" || true)"

  local total_pss_kb frozen_state oom_adj cpu_line wakeup_line
  total_pss_kb="$(printf '%s\n' "$mem_out" | awk '/TOTAL PSS:/ {print $3; exit} /TOTAL[[:space:]]+[0-9]+/ {print $2; exit}')"
  total_pss_kb="${total_pss_kb:-0}"
  local total_pss_mb
  total_pss_mb="$(awk -v kb="$total_pss_kb" 'BEGIN { printf "%.1f", kb / 1024.0 }')"

  if printf '%s\n' "$proc_out" | grep -q "frozen=true"; then
    frozen_state="true"
  elif printf '%s\n' "$proc_out" | grep -q "frozen=false"; then
    frozen_state="false"
  else
    frozen_state="unknown"
  fi

  oom_adj="$(printf '%s\n' "$proc_out" | grep -oE 'oomAdj=[0-9-]+|curAdj=[0-9-]+' | head -n 1 || true)"
  oom_adj="${oom_adj:-unknown}"
  cpu_line="$(printf '%s\n' "$bs_out" | grep -E 'Total cpu time|Foreground for|User time' | head -n 2 | tr '\n' ' ' | sed 's/"/\\"/g' || true)"
  wakeup_line="$(printf '%s\n' "$bs_out" | grep -E 'Wake lock|Mobile radio active|Wifi running|Job ' | head -n 4 | tr '\n' ' ' | sed 's/"/\\"/g' || true)"
  local cpu_pct
  cpu_pct="$(printf '%s\n' "$cpu_out" | head -n 1 | awk '{print $1}' | tr -d '%' || true)"
  cpu_pct="${cpu_pct:-0}"

  local json
  json="$(cat <<EOF
{
  "timestamp": "${ts}",
  "package": "${PACKAGE}",
  "totalPssKb": ${total_pss_kb},
  "totalPssMb": ${total_pss_mb},
  "frozen": "${frozen_state}",
  "oomAdj": "${oom_adj}",
  "cpuInfoPct": "${cpu_pct}",
  "batteryCpuSummary": "${cpu_line}",
  "batteryWakeSummary": "${wakeup_line}"
}
EOF
)"

  echo "================ Starhive Android 电量/资源基准报告 ================"
  echo "采集时间     : ${ts}"
  echo "目标包名     : ${PACKAGE}"
  echo "总内存 PSS   : ${total_pss_mb} MB (${total_pss_kb} KB)  [L0 目标 <= 45 MB]"
  echo "App Freezer  : frozen=${frozen_state} (${oom_adj})  [L0 目标 frozen=true]"
  echo "瞬时 CPUInfo : ${cpu_pct}%"
  echo "Battery CPU  : ${cpu_line:-N/A}"
  echo "Wake/Radio   : ${wakeup_line:-N/A}"
  echo "===================================================================="

  if [[ -n "$OUTPUT_FILE" ]]; then
    mkdir -p "$(dirname "$OUTPUT_FILE")"
    printf '%s\n' "$json" > "$OUTPUT_FILE"
    echo "[measure-battery] 报告已保存至: ${OUTPUT_FILE}"
  fi
}

do_compare() {
  if [[ ! -f "$COMPARE_A" || ! -f "$COMPARE_B" ]]; then
    echo "错误: 对比文件不存在: $COMPARE_A / $COMPARE_B" >&2
    exit 1
  fi
  node -e '
    const fs = require("node:fs");
    const a = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const b = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
    const pssDiff = (b.totalPssMb - a.totalPssMb).toFixed(1);
    const pssDropPct = a.totalPssMb > 0 ? (((a.totalPssMb - b.totalPssMb) / a.totalPssMb) * 100).toFixed(1) : "N/A";
    console.log("========== Starhive Android 省电对比 ==========");
    console.log(`基线 (${a.timestamp}): PSS=${a.totalPssMb}MB, frozen=${a.frozen}, ${a.oomAdj}`);
    console.log(`优化 (${b.timestamp}): PSS=${b.totalPssMb}MB, frozen=${b.frozen}, ${b.oomAdj}`);
    console.log(`内存变化: ${pssDiff} MB (降幅 ${pssDropPct}%) | L0 达标(<=45MB & frozen=true): ${b.totalPssMb <= 45 && b.frozen === "true" ? "PASS" : "CHECK"}`);
  ' "$COMPARE_A" "$COMPARE_B"
}

case "$MODE" in
  reset)
    do_reset
    ;;
  collect)
    do_collect
    ;;
  timed)
    do_reset
    echo "[measure-battery] 等待 ${DURATION_SEC}s 后自动采集..."
    sleep "$DURATION_SEC"
    do_collect
    ;;
  compare)
    do_compare
    ;;
esac
