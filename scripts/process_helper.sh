#!/system/bin/sh
# 仅提供进程身份检查和有限停止；不是原子锁。
# 调用方先设置绝对 MODDIR。PID 文件保持单个数字，兼容现有 WebUI。
valid_pid() {
    case "$1" in ''|*[!0-9]*) return 1 ;; esac
    [ "$1" -gt 1 ] 2>/dev/null && [ "$1" != "$$" ]
}

process_matches() {
    valid_pid "$1" || return 1
    kill -0 "$1" 2>/dev/null || return 1
    # 必须是独立的脚本路径参数。tr 用 timeout 兜底，避免退出中的进程管道把调用方永久挂住。
    if command -v timeout >/dev/null 2>&1; then
        timeout 2 tr '\000' '\n' 2>/dev/null < "/proc/$1/cmdline" | grep -F -x -q -- "$2"
    else
        tr '\000' '\n' 2>/dev/null < "/proc/$1/cmdline" | grep -F -x -q -- "$2"
    fi
}

read_pid() {
    FOUND_PID=
    { read -r FOUND_PID < "$1"; } 2>/dev/null
    process_matches "$FOUND_PID" "$2"
}

# /proc stat 去掉可能含空格/括号的 comm，再取 starttime（原始第22字段）。
process_stamp() {
    local line
    line=
    { read -r line < "/proc/$1/stat"; } 2>/dev/null || return 1
    line=${line##*) }
    set -- $line
    [ "$#" -ge 20 ] || return 1
    shift 19
    case "$1" in ''|*[!0-9]*) return 1 ;; esac
    printf '%s\n' "$1"
}

# 纯内建判断进程仍存活且不是僵尸，不读取 /proc/cmdline、不启动外部管道。
_proc_not_zombie() {
    local line rest state
    kill -0 "$1" 2>/dev/null || return 1
    { read -r line < "/proc/$1/stat"; } 2>/dev/null || return 1
    rest=${line##*) }
    state=${rest%% *}
    [ "$state" != "Z" ] && [ "$state" != "X" ]
}

# 进入时只做一次 cmdline 身份确认；后续循环只看 starttime 与僵尸状态，避免退出窗口反复读 cmdline 卡死。
stop_process() {
    local pid="$1" script="$2" stamp current count
    process_matches "$pid" "$script" || return 0
    stamp=$(process_stamp "$pid" 2>/dev/null) || stamp=
    kill -TERM "$pid" 2>/dev/null || true
    count=0
    while [ "$count" -lt 50 ]; do
        _proc_not_zombie "$pid" || return 0
        if [ -n "$stamp" ]; then
            current=$(process_stamp "$pid" 2>/dev/null) || current=
            [ -n "$current" ] && [ "$current" != "$stamp" ] && return 0
        fi
        sleep 0.1
        count=$((count + 1))
    done

    _proc_not_zombie "$pid" || return 0
    # KILL 前必须确认还是同一个启动实例；读不到 starttime 时宁可返回失败交给上层重试，也不强杀。
    [ -n "$stamp" ] || return 1
    current=$(process_stamp "$pid" 2>/dev/null) || current=
    [ -n "$current" ] || return 1
    [ "$current" = "$stamp" ] || return 0

    kill -KILL "$pid" 2>/dev/null || true
    count=0
    while [ "$count" -lt 10 ]; do
        _proc_not_zombie "$pid" || return 0
        current=$(process_stamp "$pid" 2>/dev/null) || current=
        [ -n "$current" ] && [ "$current" != "$stamp" ] && return 0
        sleep 0.1
        count=$((count + 1))
    done
    _proc_not_zombie "$pid" || return 0
    current=$(process_stamp "$pid" 2>/dev/null) || current=
    [ -n "$current" ] && [ "$current" != "$stamp" ] && return 0
    return 1
}

remove_owned_pid() {
    local recorded
    recorded=
    { read -r recorded < "$1"; } 2>/dev/null
    [ "$recorded" = "$2" ] && rm -f "$1"
    return 0
}
