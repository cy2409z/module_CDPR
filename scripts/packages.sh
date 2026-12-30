#!/system/bin/sh
# 包名文件原子写入与基于明确实例基线的主进程重启确认；不提供热重载或回执文件。
MODDIR=$(CDPATH= cd "${0%/*}/.." && pwd -P) || exit 1
RES="$MODDIR/res"
LIST="$RES/packages.txt"
PIDFILE="$RES/module.pid"
MAIN_SCRIPT="$MODDIR/main.sh"
SERVICE_SCRIPT="$MODDIR/service.sh"
SELF_SCRIPT="$MODDIR/scripts/packages.sh"
WORKER_PID="$RES/restart_worker.pid"

# 独立临时文件 + mv：失败或中断不破坏原 packages.txt，允许明确保存空列表。
save_list() {
    local input encoded current
    input="$1"
    [ ! -f "$RES/stopping" ] || { echo stopping; return 1; }
    [ -f "$LIST" ] && [ ! -L "$LIST" ] || return 1
    TMP="$RES/.packages.txt.new.$$"
    trap 'rm -f "$TMP"' EXIT
    trap 'exit 1' HUP INT TERM
    rm -f "$TMP" || return 1
    printf '%s' "$input" | base64 -d > "$TMP" || return 1
    encoded=$(base64 < "$TMP") || return 1
    encoded=$(printf '%s' "$encoded" | tr -d '\r\n') || return 1
    [ "$encoded" = "$input" ] || return 1
    chmod 0644 "$TMP" || return 1
    if command -v fsync >/dev/null 2>&1; then
        fsync "$TMP" 2>/dev/null || true
    fi
    [ ! -f "$RES/stopping" ] || { echo stopping; return 1; }
    mv -f "$TMP" "$LIST" || return 1
    trap - EXIT HUP INT TERM
    # mv 后再次回读；若期间被外部完整覆盖，不把本次误报为已落盘去重启。
    current=$(base64 < "$LIST") || return 1
    current=$(printf '%s' "$current" | tr -d '\r\n') || return 1
    [ "$current" = "$input" ] || { echo verify_failed; return 1; }
    echo saved
}

# 供重启前后比较的实例标识：PID + 启动时间；starttime 暂不可读时仍可按 PID 区分。
main_token() {
    local stamp
    if read_pid "$PIDFILE" "$MAIN_SCRIPT"; then
        stamp=$(process_stamp "$FOUND_PID" 2>/dev/null) || stamp=
        printf '%s:%s\n' "$FOUND_PID" "$stamp"
    else
        echo none
    fi
}

valid_token() {
    case "$1" in
        none) return 0 ;;
        *:*)
            token_pid=${1%%:*}; token_stamp=${1#*:}
            case "$token_pid" in ''|*[!0-9]*) return 1 ;; esac
            case "$token_stamp" in *[!0-9]*) return 1 ;; esac
            return 0
            ;;
        *) return 1 ;;
    esac
}

case "${1:-}" in
    status)
        [ "$#" -eq 2 ] && valid_token "$2" || exit 1
        # process_helper 仅在重启/状态查询时需要；读写包名不依赖它。
        # 非交互 sh 的 . 失败会直接退出，先在子 shell 试载才能进入兜底分支。
        if ( . "$MODDIR/scripts/process_helper.sh" ) 2>/dev/null; then
            . "$MODDIR/scripts/process_helper.sh"
        else
            echo helper_error
            exit 0
        fi
        [ ! -f "$RES/stopping" ] || { echo stopped; exit 0; }
        # 守护与主进程都存活才算运行正常，守护中途退出不能误报重启成功。
        read_pid "$RES/daemon.pid" "$SERVICE_SCRIPT" || { echo stopped; exit 0; }
        now=$(main_token)
        if [ "$now" = none ]; then
            echo stopped
        elif [ "$2" != none ] && [ "$now" = "$2" ]; then
            echo old
        else
            printf 'running %s\n' "$now"
        fi
        ;;
    read)
        [ "$#" -eq 1 ] || exit 1
        [ -f "$LIST" ] && [ ! -L "$LIST" ] || exit 1
        base64 < "$LIST" || exit 1
        printf '.\n'
        ;;
    save)
        [ "$#" -eq 2 ] || exit 1
        save_list "$2"
        ;;
    restart-prepare)
        # 只读准备：绝不终止主进程，先给 WebUI 一个确定的旧实例基线。
        [ "$#" -eq 1 ] || exit 1
        if ( . "$MODDIR/scripts/process_helper.sh" ) 2>/dev/null; then
            . "$MODDIR/scripts/process_helper.sh"
        else
            echo helper_error
            exit 0
        fi
        [ ! -f "$RES/stopping" ] || { echo stopping; exit 0; }
        before=$(main_token)
        if ! read_pid "$RES/daemon.pid" "$SERVICE_SCRIPT"; then
            printf 'service_inactive %s\n' "$before"
            exit 0
        fi
        printf 'ready %s\n' "$before"
        ;;
    restart)
        # 非阻塞触发：只启动后台 worker 并立即返回，停止等待绝不卡 WebUI 的 exec 调用。
        [ "$#" -eq 2 ] && valid_token "$2" || exit 1
        if ( . "$MODDIR/scripts/process_helper.sh" ) 2>/dev/null; then
            . "$MODDIR/scripts/process_helper.sh"
        else
            echo helper_error
            exit 0
        fi
        [ ! -f "$RES/stopping" ] || { echo stopping; exit 0; }
        if ! read_pid "$RES/daemon.pid" "$SERVICE_SCRIPT"; then
            echo service_inactive
            exit 0
        fi
        if read_pid "$WORKER_PID" "$SELF_SCRIPT"; then
            echo busy
            exit 0
        fi
        rm -f "$WORKER_PID"
        # 三个标准句柄全部脱离 exec 管道；即使 worker 尚未结束，内核也不会因等待管道 EOF 而不返回。
        sh "$SELF_SCRIPT" worker-stop "$2" </dev/null >/dev/null 2>&1 &
        echo ok
        exit 0
        ;;
    worker-stop)
        [ "$#" -eq 2 ] && valid_token "$2" || exit 1
        if ( . "$MODDIR/scripts/process_helper.sh" ) 2>/dev/null; then
            . "$MODDIR/scripts/process_helper.sh"
        else
            exit 1
        fi
        trap '' HUP
        TMPW="$WORKER_PID.tmp.$$"
        if ! { printf '%s\n' "$$" > "$TMPW" && mv -f "$TMPW" "$WORKER_PID"; }; then
            rm -f "$TMPW"
            exit 1
        fi
        trap 'trap - EXIT TERM INT; remove_owned_pid "$WORKER_PID" "$$"; exit 0' EXIT TERM INT
        [ ! -f "$RES/stopping" ] || exit 0
        read_pid "$RES/daemon.pid" "$SERVICE_SCRIPT" || exit 0
        now=$(main_token)
        # 只有旧实例仍是基线对应的那一个才停止它；已经换过或本来不在跑都不动。
        if [ "$2" != none ] && [ "$now" = "$2" ]; then
            old_pid=${now%%:*}
            stop_process "$old_pid" "$MAIN_SCRIPT" || true
        fi
        exit 0
        ;;
    *) exit 1 ;;
esac
