#!/system/bin/sh
MODDIR=$(CDPATH= cd "${0%/*}/.." && pwd -P) || exit 1
CONFIG_FILE="$MODDIR/res/config.conf"

# 读取配置
# 用法: sh config_helper.sh get <KEY>
get_config() {
    grep "^$1=" "$CONFIG_FILE" | head -1 | cut -d '=' -f 2-
}

# 一次校验并替换，避免后台在保存过程中读取到部分新设置。
save_config() {
    [ -f "$CONFIG_FILE" ] && [ ! -L "$CONFIG_FILE" ] || return 1
    [ ! -f "$MODDIR/res/stopping" ] || return 1
    local tmp
    tmp=$(mktemp "$MODDIR/res/.config.XXXXXX") || return 1
    trap 'rm -f "$tmp"' EXIT
    awk -v updates="$*" '
        BEGIN {
            n=split(updates, pairs, " ")
            for (i=1; i<=n; i++) {
                if (split(pairs[i], kv, "=")!=2) exit 1
                k=kv[1]; v=kv[2]
                if (k=="MAX_SIZE") {
                    if (v !~ /^[0-9]+$/ || length(v)>10 || v+0>2147483647) exit 1
                } else if (k !~ /^(VIBRATE|MESSAGE|CHARGE_UNLOCK|WRITE_LOG)$/ || v !~ /^[01]$/) exit 1
                values[k]=v
            }
        }
        {
            k=$0; sub(/=.*/, "", k)
            if (!(k in values)) { print; next }
            if (!seen[k]++) print k "=" values[k]
        }
        END { for (k in values) if (!seen[k]) print k "=" values[k] }
    ' "$CONFIG_FILE" > "$tmp" && chmod 0644 "$tmp" && mv -f "$tmp" "$CONFIG_FILE" || {
        rm -f "$tmp"; trap - EXIT; return 1
    }
    trap - EXIT
}

# 入口
case "$1" in
    get)
        get_config "$2"
        ;;
    set)
        [ "$#" = 3 ] && save_config "$2=$3"
        ;;
    save)
        [ "$#" = 6 ] && save_config "WRITE_LOG=$2" "MAX_SIZE=$3" "VIBRATE=$4" "MESSAGE=$5" "CHARGE_UNLOCK=$6"
        ;;
    *)
        echo "Usage: $0 get key | set key value | save log size vibrate message charge"
        exit 1
        ;;
esac
