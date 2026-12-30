#!/system/bin/sh
# 仅由用户打开反馈卡片时调用。预览不落盘，附件使用用户确认过的预览快照。
DIR=$(CDPATH= cd "${0%/*}/.." && pwd -P) || exit 1
MAIL=feedback@322409.xyz

mail_clients() {
    cmd package query-activities --components --user current -a android.intent.action.SENDTO \
        -d "mailto:$MAIL" 2>/dev/null | awk -F/ '{ sub(/^[ \t]+/, "") } /^[A-Za-z][A-Za-z0-9_.]*\// && !seen[$1]++ {print $1}'
}

preview() {
    local ksu kernel line log="$DIR/充电日志.log"
    ksu=$KSU_VER
    kernel=$KSU_KERNEL_VER_CODE
    if [ -x /data/adb/ksud ]; then
        line=$(timeout 2 /data/adb/ksud --version 2>/dev/null | head -n 1)
        [ -z "$line" ] || ksu="$line"
        line=$(timeout 2 /data/adb/ksud debug version 2>/dev/null | sed -n 's/^Kernel Version: \([0-9][0-9]*\)$/\1/p')
        [ -z "$line" ] || [ "$line" = 0 ] || kernel="$line"
    fi
    if [ -n "$ksu$kernel" ]; then
        printf 'KernelSU  %s / 内核版本码 %s\n' "${ksu:-未知}" "${kernel:-未知}"
    else
        line=
        [ ! -f "$DIR/res/ksu-install.txt" ] || read -r line < "$DIR/res/ksu-install.txt"
        printf 'KernelSU（安装时）  %s\n' "${line:-未知}"
    fi
    local android coloros build
    android=$(getprop ro.build.version.release)
    coloros=$(getprop ro.build.version.oplusrom)
    build=$(getprop ro.build.display.id)
    printf 'Android  %s\nColorOS  %s\n系统构建  %s\n' "${android:-未知}" "${coloros:-未知}" "${build:-未知}"
    printf '%s\n' '---MAIL---'
    if [ -s "$log" ] && [ -f "$log" ] && [ ! -L "$log" ]; then mail_clients; fi
    printf '%s\n' '---CHARGE---'
    # 只接受本模块写入的整条事件，拒绝符号链接和其他日志。
    if [ -s "$log" ] && [ -f "$log" ] && [ ! -L "$log" ]; then
        tail -n 20 "$log" | grep -E '^\[[^]]+\] from=(init|charging|normal|camera|game) mode=charging release=' | cut -c1-1600
    fi
    printf '%s\n' '---END---'
}

compose() {
    local pkg="$1" body="$2" attachment="$3" name file output
    # 只有固定格式的应用包名和 Base64 可作为参数进入降权后的命令。
    case "$pkg" in ''|*[!A-Za-z0-9_.]*) return 1 ;; esac
    case "$body$attachment" in *[!A-Za-z0-9+/=]*) return 1 ;; esac
    [ -n "$body" ] && [ -n "$attachment" ] && [ "${#attachment}" -lt 96000 ] || return 1
    [ "$(am get-current-user)" = 0 ] || return 1
    name="CDPR-charging-$(date +%Y%m%d-%H%M%S)-$$.txt"
    file="/storage/emulated/0/Download/$name"
    # 不覆盖同名文件。生成后由用户管理，避免邮件客户端稍后读取时附件消失。
    (set -C; printf '%s' "$attachment" | base64 -d > "$file") || return 1
    printf 'exported=%s\n' "$name"
    [ "$pkg" != manual ] && mail_clients | grep -Fxq -- "$pkg" || return 2

    # Android 不允许 root 直接转授 URI。只向能处理 mailto 的所选应用提供只读访问。
    # 通过 data 和 EXTRA_STREAM 同时交给 am，兼容不自动迁移 ClipData 的系统。
    output=$(su 2000 -c "set -- '$pkg' '$name' '$body'; sh -s -- \"\$@\"" <<'MAIL_SHELL'
        pkg=$1
        name=$2
        body=$(printf '%s' "$3" | base64 -d) || exit 1
        file="/storage/emulated/0/Download/$name"
        uri="content://com.android.externalstorage.documents/document/primary%3ADownload%2F$name"
        matches_file() { content read --uri "$uri" 2>/dev/null | cmp -s - "$file"; }
        if ! matches_file; then
            store=content://media/external_primary/file
            id=$(content query --uri "$store" --projection _id \
                --where "_display_name='$name' AND relative_path='Download/'" 2>/dev/null \
                | sed -n 's/^Row: 0 _id=\([0-9][0-9]*\)$/\1/p')
            case "$id" in ''|*[!0-9]*) exit 1 ;; esac
            uri="$store/$id"
            matches_file || exit 1
        fi
        am start --user current -a android.intent.action.SEND -p "$pkg" -t text/plain \
            -d "$uri" --grant-read-uri-permission --eu android.intent.extra.STREAM "$uri" \
            --esa android.intent.extra.EMAIL feedback@322409.xyz \
            --es android.intent.extra.SUBJECT '晨夕敛光 C1.5.5-Beta 充电反馈' \
            --es android.intent.extra.TEXT "$body" 2>&1
MAIL_SHELL
    ) || return 2
    case "$output" in *Error*|*Exception*|*denied*|*unable*) return 2 ;; *'Starting: '*) echo opened ;; *) return 2 ;; esac
}

case "$1" in
    preview) preview ;;
    compose) [ "$#" = 4 ] && compose "$2" "$3" "$4" ;;
    *) exit 1 ;;
esac
