#!/system/bin/sh
# 晨夕敛光 · 动态限频服务（dumpsys 版）
#
# 检测：dumpsys window → 当前焦点、焦点窗口、保持屏幕常亮窗口、顶层全屏窗口
#
# 语义：活跃窗口中有白名单应用或相机，就解除限频；相机切换静默执行。
#
# 目录结构（与本脚本同级）：
#   main.sh
#   res/packages.txt          游戏包名，一行一个，# 注释
#   scripts/notify.sh         notify.sh <标题> <内容>
#   scripts/logger.sh         logger.sh <文本>

MODDIR=${0%/*}
[ "$MODDIR" = "$0" ] && MODDIR=$(pwd)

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

# ─── 单实例 ───
if [ -f "$PIDFILE" ]; then
    _old=$(cat "$PIDFILE" 2>/dev/null)
    if [ -n "$_old" ] && [ "$_old" != "$$" ] && kill -0 "$_old" 2>/dev/null \
       && grep -q "main.sh" "/proc/$_old/cmdline" 2>/dev/null; then
        echo "已有实例在运行: $_old" >&2
        exit 1
    fi
fi
echo $$ > "$PIDFILE"

log()    { sh "$MODDIR/scripts/logger.sh" "$1" >/dev/null 2>&1; }
notify() { ( sh "$MODDIR/scripts/notify.sh" "$1" "$2" ) >/dev/null 2>&1 & }

# ─── 读一个 sysfs 值（内建 read，零 fork）───
# 用法：readv <path>  结果在 RV
readv() {
    RV=
    { read -r RV < "$1"; } 2>/dev/null
    return 0
}

# ─── 日常模式：限频 + 守值 ───
# 说明：状态变化时才发通知；每次调用都校验底层真实值（系统/游戏空间会改回去）
apply_normal_mode() {
    readv "$STATE_FILE"
    if [ "$RV" != "normal" ]; then
        echo "normal" > "$STATE_FILE"
        [ "$1" != "silent" ] && notify "晨夕敛光 - 骁龙8Gen5限频" "日常限频已开启"
        log "切换至日常模式"
    fi

    if [ -d "$P0_DIR" ]; then
        readv "$P0_DIR/scaling_max_freq"
        if [ "$RV" != "2266000" ]; then
            chmod 644 "$P0_DIR/scaling_max_freq" 2>/dev/null
            echo 2266000 > "$P0_DIR/scaling_max_freq" 2>/dev/null
        fi
    fi

    if [ -d "$P6_DIR" ]; then
        readv "$P6_DIR/scaling_max_freq"
        if [ "$RV" != "1651000" ]; then
            chmod 644 "$P6_DIR/scaling_max_freq" 2>/dev/null
            echo 1651000 > "$P6_DIR/scaling_max_freq" 2>/dev/null
        fi
    fi

    if [ -d "$GPU_DIR" ]; then
        readv "$GPU_DIR/max_gpuclk"
        if [ "$RV" != "500000000" ]; then
            chmod 644 "$GPU_DIR/max_gpuclk" 2>/dev/null
            chmod 644 "$GPU_DIR/max_pwrlevel" 2>/dev/null
            echo 13 > "$GPU_DIR/max_pwrlevel" 2>/dev/null
            echo 500000000 > "$GPU_DIR/max_gpuclk" 2>/dev/null
        fi
    fi
}

# ─── 游戏模式：解除限频，交给系统调度 ───
apply_game_mode() {
    # 双保险：状态已是 game 就直接返回，游戏内不重复写
    readv "$STATE_FILE"
    [ "$RV" = "game" ] && return 0

    log "切换至游戏模式，触发应用:$1"

    for policy in "$P0_DIR" "$P6_DIR"; do
        if [ -d "$policy" ]; then
            chmod 644 "$policy/scaling_max_freq" "$policy/scaling_min_freq" 2>/dev/null
            readv "$policy/cpuinfo_max_freq"
            [ -n "$RV" ] && echo "$RV" > "$policy/scaling_max_freq" 2>/dev/null
        fi
    done

    if [ -d "$GPU_DIR" ]; then
        chmod 644 "$GPU_DIR/max_gpuclk" 2>/dev/null
        chmod 644 "$GPU_DIR/max_pwrlevel" 2>/dev/null
        echo 1225000000 > "$GPU_DIR/max_gpuclk" 2>/dev/null
        echo 0 > "$GPU_DIR/max_pwrlevel" 2>/dev/null
    fi

    echo "game" > "$STATE_FILE"
    [ "$2" != "silent" ] && notify "晨夕敛光 - 骁龙8Gen5限频" "限频已解除，系统接管"
    return 0
}

# ─── 退出清理 ───
cleanup() {
    trap - EXIT TERM INT HUP
    rm -f "$PIDFILE"
    exit 0
}
trap cleanup EXIT TERM INT HUP

# ─── 启动：清除旧状态，首轮按活跃应用初始化，避免相机内先触发日常提醒 ───
log "服务启动，强制初始化"
rm -f "$STATE_FILE" 2>/dev/null
CAMERA_ACTIVE=0

# ─── 主循环：使用 dumpsys 获取当前活跃窗口 ───
while true; do
    # 同时抓取焦点应用、底层全屏应用和保持屏幕常亮的应用
    CURRENT_APPS=$(dumpsys window 2>/dev/null | grep -E 'mCurrentFocus|mFocusedApp|mHoldScreenWindow|mTopFullscreenOpaque' | sed -E 's/.* ([a-zA-Z0-9.]+)\/.*/\1/' | sort -u)

    GAME_RUNNING=0
    GAME_APP=""
    PREVIOUS_CAMERA_ACTIVE="$CAMERA_ACTIVE"
    CAMERA_ACTIVE=0

    # 相机优先且独立于包名列表；游戏命中后继续扫描，避免漏掉后面的相机
    for app in $CURRENT_APPS; do
        if [ "$app" = "$CAMERA_APP" ]; then
            CAMERA_ACTIVE=1
            GAME_RUNNING=1
            GAME_APP="$app"
            break
        fi
        if [ -n "$app" ] && [ "$app" != "null" ] && [ "$GAME_RUNNING" = "0" ]; then
            if grep -q -w "$app" "$GAME_LIST_FILE" 2>/dev/null; then
                GAME_RUNNING=1
                GAME_APP="$app"
            fi
        fi
    done

    if [ "$GAME_RUNNING" = "1" ]; then
        if [ "$CAMERA_ACTIVE" = "1" ]; then
            apply_game_mode "$GAME_APP" silent
        else
            apply_game_mode "$GAME_APP"
        fi
        # 解限频期间低频检测
        sleep 10
    else
        if [ "$PREVIOUS_CAMERA_ACTIVE" = "1" ]; then
            apply_normal_mode silent
        else
            apply_normal_mode
        fi
        # 日常使用拉长检测间隔，降低开销
        sleep 5
    fi
done
