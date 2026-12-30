#!/system/bin/sh
# 晨夕敛光 · 动态限频服务（dumpsys 版）
#
# 检测：dumpsys window → 当前焦点、焦点窗口、保持屏幕常亮窗口、顶层全屏窗口
#
# 充电豁免优先，其次为相机和白名单应用。只有日常与游戏直接互切才提示。
#
# 目录结构（与本脚本同级）：
#   main.sh
#   res/packages.txt          游戏包名，一行一个，# 注释
#   scripts/notify.sh         notify.sh <标题> <内容>
#   scripts/logger.sh         logger.sh <文本>

MODDIR=${0%/*}
[ "$MODDIR" = "$0" ] && MODDIR=.
MODDIR=$(CDPATH= cd "$MODDIR" && pwd -P) || exit 1
# 将相对路径入口统一成绝对路径，保证 /proc 身份检查一致。
case "$0" in "$MODDIR/main.sh") ;; *) exec sh "$MODDIR/main.sh" "$@" ;; esac

STATE_FILE="$MODDIR/current_state"
GAME_LIST_FILE="$MODDIR/res/packages.txt"
CAMERA_APP="com.oplus.camera"  # 内置豁免，不依赖包名列表
PIDFILE="$MODDIR/res/module.pid"

# 中核簇（policy0）
P0_DIR="/sys/devices/system/cpu/cpufreq/policy0"
# 大核簇（policy6）
P6_DIR="/sys/devices/system/cpu/cpufreq/policy6"
# GPU
GPU_DIR="/sys/class/kgsl/kgsl-3d0"

# ─── 单实例（保留 PID 检查，不新增原子锁）───
. "$MODDIR/scripts/process_helper.sh" || exit 1
. "$MODDIR/scripts/charging.sh" || exit 1
if read_pid "$PIDFILE" "$MODDIR/main.sh"; then
    echo "已有实例在运行: $FOUND_PID" >&2
    exit 1
fi
[ -f "$MODDIR/res/stopping" ] && exit 0
rm -f "$STATE_FILE" 2>/dev/null
printf '%s\n' "$$" > "$PIDFILE" || exit 1
SLEEP_PID=
pause() {
    sleep "$1" &
    SLEEP_PID=$!
    wait "$SLEEP_PID" 2>/dev/null || true
    SLEEP_PID=
}

log()    { sh "$MODDIR/scripts/logger.sh" "$1" >/dev/null 2>&1; }
notify() { ( sh "$MODDIR/scripts/notify.sh" "$1" "$2" ) >/dev/null 2>&1 & }

# ─── 读一个 sysfs 值（内建 read，零 fork）───
# 用法：readv <path>  结果在 RV
readv() {
    RV=
    { read -r RV < "$1"; } 2>/dev/null
    return 0
}

# 日常守值。模式、日志与提示统一由 switch_mode 处理。
apply_normal_mode() {
    if [ -d "$P0_DIR" ]; then
        readv "$P0_DIR/scaling_max_freq"
        if [ "$RV" != "2266000" ]; then
            echo 2266000 > "$P0_DIR/scaling_max_freq" 2>/dev/null
        fi
    fi

    if [ -d "$P6_DIR" ]; then
        readv "$P6_DIR/scaling_max_freq"
        if [ "$RV" != "1651000" ]; then
            echo 1651000 > "$P6_DIR/scaling_max_freq" 2>/dev/null
        fi
    fi

    if [ -d "$GPU_DIR" ]; then
        readv "$GPU_DIR/max_gpuclk"
        if [ "$RV" != "500000000" ]; then
            echo 13 > "$GPU_DIR/max_pwrlevel" 2>/dev/null
            echo 500000000 > "$GPU_DIR/max_gpuclk" 2>/dev/null
        fi
    fi
}

# 只对明确写失败的节点重试一次。系统另有温控上限时不强行追写。
release_node() {
    if [ -f "$1" ]; then
        { printf '%s\n' "$2" > "$1"; } 2>/dev/null && return 0
        { printf '%s\n' "$2" > "$1"; } 2>/dev/null && return 0
    fi
    RELEASE_ERRORS="${RELEASE_ERRORS}$1 "
}

release_limits() {
    local policy
    RELEASE_ERRORS=
    for policy in "$P0_DIR" "$P6_DIR"; do
        readv "$policy/cpuinfo_max_freq"
        case "$RV" in
            ''|0|*[!0-9]*) RELEASE_ERRORS="${RELEASE_ERRORS}$policy/cpuinfo_max_freq " ;;
            *) release_node "$policy/scaling_max_freq" "$RV" ;;
        esac
    done
    release_node "$GPU_DIR/max_gpuclk" 1225000000
    release_node "$GPU_DIR/max_pwrlevel" 0
}

# MODE 区分四种原因，相机在 WebUI 沿用游戏模式。原因变化不重复解除。
switch_mode() {
    local next="$1" state="$1" previous="$MODE"
    [ "$next" != normal ] || apply_normal_mode
    if [ "$previous" != "$next" ]; then
        if [ "$next" != normal ] && { [ "$previous" = normal ] || [ "$previous" = init ]; }; then
            release_limits
        fi
        MODE="$next"
        case "$next" in
            charging)
                log "切换至充电模式"
                charge_log "$previous" 2>/dev/null ;;
            normal) log "切换至日常模式" ;;
            camera) log "切换至相机豁免" ;;
            game) log "切换至游戏模式，触发应用:$2" ;;
        esac
        case "$previous/$next" in
            game/normal) notify "晨夕敛光 - 骁龙8Gen5限频" "日常限频已开启" ;;
            normal/game) [ -n "$RELEASE_ERRORS" ] || notify "晨夕敛光 - 骁龙8Gen5限频" "限频已解除，系统接管" ;;
        esac
    fi

    [ "$state" != camera ] || state=game
    if [ "$state" != normal ] && [ -n "$RELEASE_ERRORS" ]; then state="${state}_unconfirmed"; fi
    if [ "$PUBLISHED" != "$state" ]; then
        printf '%s\n' "$state" > "$STATE_FILE.tmp" && mv -f "$STATE_FILE.tmp" "$STATE_FILE" && PUBLISHED="$state"
    fi
}

# ─── 退出清理 ───
cleanup() {
    trap - EXIT TERM INT HUP
    if [ -n "$SLEEP_PID" ]; then
        kill "$SLEEP_PID" 2>/dev/null
        wait "$SLEEP_PID" 2>/dev/null
    fi
    remove_owned_pid "$PIDFILE" "$$"
    exit 0
}
trap cleanup EXIT TERM INT HUP

# ─── 包名列表：只在启动时读取一次；保存后由 WebUI 终止本进程，交由 service.sh 重启 ───
GAMES=" "
load_packages() {
    local parsed
    [ -f "$GAME_LIST_FILE" ] && [ ! -L "$GAME_LIST_FILE" ] || return 1
    parsed=$(awk '
        { sub(/#.*/, ""); gsub(/^[ \t\r]+|[ \t\r]+$/, "") }
        /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/ { printf "%s ", $0 }
    ' "$GAME_LIST_FILE") || return 1
    GAMES=" $parsed"
    return 0
}

if ! load_packages; then
    GAMES=" "
    log "包名列表读取失败，本次启动暂不匹配列表游戏"
fi
is_game() {
    case "$GAMES" in *" $1 "*) return 0 ;; esac
    return 1
}

# 首轮直接初始化目标模式，重启不产生额外提示。
log "服务启动，强制初始化"
MODE=init
PUBLISHED=
RELEASE_ERRORS=

# ─── 主循环：使用 dumpsys 获取当前活跃窗口 ───
while true; do
    [ -f "$MODDIR/res/stopping" ] && exit 0
    check_charging
    [ -f "$MODDIR/res/stopping" ] && exit 0
    if [ "$CHARGE_ACTIVE" = 1 ]; then
        switch_mode charging
        pause 5
        continue
    fi

    # 一次筛选四类窗口并提取包名。重复命中不影响模式，按窗口输出顺序处理。
    CURRENT_APPS=$(dumpsys window 2>/dev/null | sed -nE '
        /mCurrentFocus|mFocusedApp|mHoldScreenWindow|mTopFullscreenOpaque/s#.* ([a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)+)/.*#\1#p
    ')

    # 拔线后先确认前台，空结果时保持上次策略，避免游戏中瞬间回限。
    if [ -z "$CURRENT_APPS" ]; then
        case "$MODE" in game|camera) pause 10 ;; *) pause 5 ;; esac
        continue
    fi
    NEXT=normal
    GAME_APP=""

    # 相机优先且独立于包名列表；游戏命中后继续扫描，避免漏掉后面的相机
    for app in $CURRENT_APPS; do
        if [ "$app" = "$CAMERA_APP" ]; then
            NEXT=camera
            break
        fi
        if [ "$NEXT" = normal ] && is_game "$app"; then
            NEXT=game
            GAME_APP="$app"
        fi
    done

    switch_mode "$NEXT" "$GAME_APP"
    if [ "$NEXT" = normal ]; then pause 5; else pause 10; fi
done
