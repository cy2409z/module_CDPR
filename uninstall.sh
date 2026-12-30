#!/system/bin/sh
# 卸载：先阻止重启、确认进程停止，再解除本模块频率限制。
MODDIR=${0%/*}
[ "$MODDIR" = "$0" ] && MODDIR=.
MODDIR=$(CDPATH= cd "$MODDIR" && pwd -P) || exit 1
# 将相对路径入口统一成绝对路径，保证 /proc 身份检查一致。
case "$0" in "$MODDIR/uninstall.sh") ;; *) exec sh "$MODDIR/uninstall.sh" "$@" ;; esac
. "$MODDIR/scripts/process_helper.sh" || exit 1
STOP_FILE="$MODDIR/res/stopping"
printf '%s\n' "$$" > "$STOP_FILE" || exit 1

stop_recorded() {
    local file="$1" script="$2" pid
    if read_pid "$file" "$script"; then
        pid="$FOUND_PID"
        if ! stop_process "$pid" "$script"; then
            echo "停止失败，暂不恢复频率: $script ($pid)" >&2
            return 1
        fi
        remove_owned_pid "$file" "$pid"
    fi
    return 0
}

# 守护先停，不给它再次启动主进程的机会；主进程记录再复核。
stop_recorded "$MODDIR/res/daemon.pid" "$MODDIR/service.sh" || exit 1
stop_recorded "$MODDIR/res/module.pid" "$MODDIR/main.sh" || exit 1
# 主进程或写入进程被强制终止时可能留下临时文件。保留用户的 packages.txt。
rm -f "$MODDIR/res/packages.applied" "$MODDIR/res/packages.applied.new" \
    "$MODDIR/res/.packages.txt.new" "$MODDIR/res"/.packages.txt.new.* \
    "$MODDIR/res/restart_worker.pid" "$MODDIR/res"/restart_worker.pid.tmp.*

FAILED=0
write() {
    local node="$1" val="$2" actual
    [ -f "$node" ] || return 0
    if ! { printf '%s\n' "$val" > "$node"; } 2>/dev/null; then
        echo "卸载恢复写入失败: $node" >&2
        FAILED=1
        return 1
    fi
    actual=
    if ! { read -r actual < "$node"; } 2>/dev/null || [ "$actual" != "$val" ]; then
        echo "卸载恢复未确认（可能受驱动或系统策略调整）: $node，目标=$val，读回=$actual" >&2
        FAILED=1
    fi
    return 0
}

restore_freq() {
    local dir="$1" value
    [ -f "$dir/scaling_max_freq" ] || return 0
    value=
    { read -r value < "$dir/cpuinfo_max_freq"; } 2>/dev/null
    case "$value" in ''|*[!0-9]*)
        echo "无法读取 CPU 最大频率: $dir" >&2; FAILED=1; return 1 ;;
    esac
    [ "$value" -gt 0 ] 2>/dev/null || { FAILED=1; return 1; }
    write "$dir/scaling_max_freq" "$value"
}

# 不改变 cpu/online：本版本运行时没有管理核心上下线。
restore_freq "/sys/devices/system/cpu/cpufreq/policy0"
restore_freq "/sys/devices/system/cpu/cpufreq/policy6"
GPU_DIR="/sys/class/kgsl/kgsl-3d0"
# 优先使用 KGSL 支持频率表；读不到时才沿用本适配机型的恢复值。
GPU_MAX=$(awk '{ for (i=1; i<=NF; i++) if ($i ~ /^[0-9]+$/ && $i+0>max) max=$i+0 } END { if (max>0) printf "%.0f\n",max }' "$GPU_DIR/gpu_available_frequencies" 2>/dev/null)
[ -n "$GPU_MAX" ] || GPU_MAX=1225000000
write "$GPU_DIR/max_gpuclk" "$GPU_MAX"
write "$GPU_DIR/max_pwrlevel" 0
# 停止标记保留到模块目录移除，防止卸载期间被再次手工启动。
exit "$FAILED"
