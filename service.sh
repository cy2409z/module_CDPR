#!/system/bin/sh
# 晨夕敛光后台守护进程：复用存活主进程，不提前删除其 PID。
MODDIR=${0%/*}
[ "$MODDIR" = "$0" ] && MODDIR=.
MODDIR=$(CDPATH= cd "$MODDIR" && pwd -P) || exit 1
# 将相对路径入口统一成绝对路径，保证 /proc 身份检查一致。
case "$0" in "$MODDIR/service.sh") ;; *) exec sh "$MODDIR/service.sh" "$@" ;; esac
MAINSCRIPT="$MODDIR/main.sh"
PIDFILE="$MODDIR/res/module.pid"
LOCKFILE="$MODDIR/res/daemon.pid"
CONFIG_HELPER="$MODDIR/scripts/config_helper.sh"
LOGFILE="$MODDIR/运行日志.log"
. "$MODDIR/scripts/process_helper.sh" || exit 1

read_pid "$LOCKFILE" "$MODDIR/service.sh" && exit 0
[ -f "$MODDIR/res/stopping" ] && exit 0
printf '%s\n' "$$" > "$LOCKFILE" || exit 1
MAIN_PID=
SLEEP_PID=

pause() {
    sleep "$1" &
    SLEEP_PID=$!
    wait "$SLEEP_PID"
    SLEEP_PID=
}

cleanup() {
    trap - EXIT TERM INT HUP
    if [ -n "$SLEEP_PID" ]; then
        kill "$SLEEP_PID" 2>/dev/null
        wait "$SLEEP_PID" 2>/dev/null
    fi
    local failed=0 target
    # 即使主进程尚未写入 PID，也能停止刚启动的子进程；失败不无限 wait。
    if stop_process "$MAIN_PID" "$MAINSCRIPT"; then
        [ -n "$MAIN_PID" ] && wait "$MAIN_PID" 2>/dev/null
    else
        failed=1
    fi
    if read_pid "$PIDFILE" "$MAINSCRIPT"; then
        target="$FOUND_PID"
        if stop_process "$target" "$MAINSCRIPT"; then
            remove_owned_pid "$PIDFILE" "$target"
        else
            # 保留仍存活进程的记录，供卸载再次确认，不能伪装已停止。
            failed=1
        fi
    fi
    remove_owned_pid "$LOCKFILE" "$$"
    exit "$failed"
}
trap cleanup EXIT TERM INT HUP

is_running() {
    read_pid "$PIDFILE" "$MAINSCRIPT"
}

start_main() {
    [ -f "$MODDIR/res/stopping" ] && return 1
    if is_running; then
        MAIN_PID="$FOUND_PID"
        return 0
    fi
    # 仅失效记录可以清理；主进程自身也会做身份检查。
    rm -f "$PIDFILE"
    sh "$MAINSCRIPT" &
    MAIN_PID=$!
    local count=0
    while [ "$count" -lt 50 ]; do
        is_running && return 0
        kill -0 "$MAIN_PID" 2>/dev/null || break
        pause 0.1
        count=$((count + 1))
    done
    return 1
}

remove_log() {
    local MAX_SIZE FILE_SIZE KEEP_SIZE TEMP_LOG
    MAX_SIZE=$(sh "$CONFIG_HELPER" get MAX_SIZE)
    case "$MAX_SIZE" in ''|*[!0-9]*) MAX_SIZE=10240 ;; esac
    [ "$MAX_SIZE" -gt 0 ] 2>/dev/null || return 0
    [ -f "$LOGFILE" ] || return 0
    FILE_SIZE=$(wc -c < "$LOGFILE" 2>/dev/null | tr -d ' ')
    if [ -n "$FILE_SIZE" ] && [ "$FILE_SIZE" -gt "$MAX_SIZE" ]; then
        KEEP_SIZE=$((FILE_SIZE / 2))
        TEMP_LOG="$LOGFILE.tmp"
        tail -c "$KEEP_SIZE" "$LOGFILE" > "$TEMP_LOG" 2>/dev/null
        if [ -n "$(dd if="$LOGFILE" bs=1 skip=$((FILE_SIZE - KEEP_SIZE - 1)) count=1 2>/dev/null)" ]; then
            tail -n +2 "$TEMP_LOG" > "$TEMP_LOG.2" 2>/dev/null && mv -f "$TEMP_LOG.2" "$TEMP_LOG"
        fi
        mv -f "$TEMP_LOG" "$LOGFILE" 2>/dev/null
        rm -f "$TEMP_LOG.2"
        sh "$MODDIR/scripts/logger.sh" "已触发自动清理日志文件"
    fi
}
while [ "$(getprop sys.boot_completed)" != "1" ]; do
    [ -f "$MODDIR/res/stopping" ] && exit 0
    pause 5
done

start_main
# 日志清理并入守护循环，不再额外创建长期存活的日志子进程。
LOG_ROUNDS=0
while true; do
    [ -f "$MODDIR/res/stopping" ] && exit 0
    if ! is_running; then
        start_main
    fi
    pause 30
    LOG_ROUNDS=$((LOG_ROUNDS + 1))
    if [ "$LOG_ROUNDS" -ge 60 ]; then
        remove_log
        LOG_ROUNDS=0
    fi
done
