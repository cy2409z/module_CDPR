#!/system/bin/sh
# 卸载时恢复默认频率
write() {
    local node="$1"
    local val="$2"
    if [ -f "$node" ]; then
        chmod 644 "$node" 2>/dev/null
        echo "$val" > "$node" 2>/dev/null
    fi
}

# 从 cpuinfo_max_freq 动态读取最大频率，比硬编码更可靠
restore_freq() {
    local node="$1"
    if [ -f "$node" ]; then
        chmod 644 "$node" 2>/dev/null
        local maxnode="${node%/*}/cpuinfo_max_freq"
        if [ -f "$maxnode" ]; then
            local maxval=$(cat "$maxnode" 2>/dev/null)
            [ -n "$maxval" ] && echo "$maxval" > "$node" 2>/dev/null
        fi
    fi
}

# 安全 kill：检查 PID 文件存在性和 PID 有效性
kill_pid() {
    local f="$1"
    if [ -f "$f" ]; then
        local pid=$(cat "$f" 2>/dev/null)
        if [ -n "$pid" ]; then
            kill -15 "$pid" 2>/dev/null
        fi
        rm -f "$f"
    fi
}

for cpu in /sys/devices/system/cpu/cpu[0-7]*; do
    [ -f "$cpu/online" ] && echo 1 > "$cpu/online" 2>/dev/null
done

restore_freq "/sys/devices/system/cpu/cpufreq/policy0/scaling_max_freq"
restore_freq "/sys/devices/system/cpu/cpufreq/policy6/scaling_max_freq"

write "/sys/class/kgsl/kgsl-3d0/max_gpuclk" 1225000000
write "/sys/class/kgsl/kgsl-3d0/max_pwrlevel" 0

kill_pid "/data/adb/modules/module_CDPR/res/module.pid"
kill_pid "/data/adb/modules/module_CDPR/res/daemon.pid"
