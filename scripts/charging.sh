#!/system/bin/sh
# 由 main.sh 加载，复用 readv、pause。配置和节点内容始终作为数据读取。
POWER_DIR=/sys/class/power_supply
CHARGE_ACTIVE=0
CHARGE_UNCERTAIN=0

charge_enabled() {
    local key value
    while IFS='=' read -r key value || [ -n "$key" ]; do
        if [ "$key" = CHARGE_UNLOCK ]; then
            [ "$value" = 1 ]
            return
        fi
    done < "$MODDIR/res/config.conf"
    return 1
}

# 只取方括号内的当前类型，不能匹配驱动列出的全部可选项。
charge_sample() {
    SAMPLE=x
    USB_TYPE=-
    USB_RAW=
    readv "$POWER_DIR/usb/online"
    USB_ONLINE=${RV:-?}
    case "$USB_ONLINE" in
        0) SAMPLE=0; return ;;
        1) ;;
        *) return ;;
    esac
    readv "$POWER_DIR/usb/usb_type"
    USB_RAW=$RV
    case "$USB_RAW" in
        *'['*']'*)
            USB_TYPE=${USB_RAW#*'['}
            USB_TYPE=${USB_TYPE%%']'*}
            case "$USB_RAW" in *'['*'['*) USB_TYPE=?; return ;; esac ;;
        *) USB_TYPE=${USB_RAW:-?} ;;
    esac
    case "$USB_TYPE" in
        C|DCP|PD|PD_PPS) SAMPLE=1 ;;
        SDP|CDP|ACA|PD_DRP|BrickID) SAMPLE=0 ;;
        *) SAMPLE=x ;;
    esac
}

# 稳定时只采一轮。变化后连续三次判定一致才切换，协议可以变化。
# 异常读数打断计数，单轮最多四次。连续两轮未知才撤销充电豁免。
check_charging() {
    local count=0 consecutive=0
    if ! charge_enabled 2>/dev/null; then
        CHARGE_ACTIVE=0
        CHARGE_UNCERTAIN=0
        return
    fi
    CHARGE_TRACE=
    while :; do
        charge_sample
        count=$((count + 1))
        CHARGE_TRACE="${CHARGE_TRACE}${count}=$USB_ONLINE/[$USB_TYPE] "
        if [ "$SAMPLE" = "$CHARGE_ACTIVE" ]; then
            CHARGE_UNCERTAIN=0
            return
        fi
        if [ "$SAMPLE" = x ]; then
            consecutive=0
            if [ "$count" = 1 ] && [ "$CHARGE_UNCERTAIN" = 1 ]; then
                CHARGE_ACTIVE=0
                return
            fi
        else
            consecutive=$((consecutive + 1))
            if [ "$consecutive" = 3 ]; then
                CHARGE_ACTIVE=$SAMPLE
                CHARGE_UNCERTAIN=0
                return
            fi
        fi
        [ "$count" -lt 4 ] || break
        pause 0.3
    done
    if [ "$SAMPLE" = x ]; then CHARGE_UNCERTAIN=1; else CHARGE_UNCERTAIN=0; fi
}

# 每次进入充电模式才采一次诊断，保留最近 20 条完整记录。无包名或设备标识。
charge_log() (
    [ "$(sh "$MODDIR/scripts/config_helper.sh" get WRITE_LOG)" = 1 ] || exit 0
    umask 077
    file="$MODDIR/充电日志.log"
    [ ! -L "$file" ] || exit 1
    tmp=$(mktemp "$MODDIR/.charge-log.XXXXXX") || exit 1
    trap 'rm -f "$tmp"' EXIT
    if [ -f "$file" ]; then tail -n 19 "$file" > "$tmp" || exit 1; fi
    {
        printf '[%s] from=%s mode=charging release=%s ' "$(date '+%Y-%m-%d %H:%M:%S %z')" "$1" "${RELEASE_ERRORS:-ok}"
        case "$1" in game|camera) printf 'action=reuse ' ;; *) printf 'action=release ' ;; esac
        printf 'interval_ms=300 required=3 samples(online/type)={%s} ' "$CHARGE_TRACE"
        printf '%s/usb/online=%s %s/usb/usb_type="%s"' "$POWER_DIR" "$USB_ONLINE" "$POWER_DIR" "$USB_RAW"
        for node in usb/voltage_now usb/current_now usb/current_max usb/input_current_limit \
                    battery/status battery/charge_type battery/capacity battery/temp battery/current_now; do
            readv "$POWER_DIR/$node"
            printf ' %s="%s"' "$node" "${RV:-?}"
        done
        for node in "$P0_DIR/scaling_max_freq" "$P6_DIR/scaling_max_freq" \
                    "$GPU_DIR/max_gpuclk" "$GPU_DIR/max_pwrlevel" "$GPU_DIR/gmu/dcvs/aggregated_max_gpuclk"; do
            readv "$node"
            printf ' %s=%s' "$node" "${RV:-?}"
        done
        printf '\n'
    } >> "$tmp" && mv -f "$tmp" "$file" || exit 1
    trap - EXIT
)
