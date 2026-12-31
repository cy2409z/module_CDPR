/* ============================================================
   晨夕敛光 · WebUI 界面脚本
   - 通过 KernelSU execShell 读取 sysfs / 模块文件，写入配置与包名列表
   - 无 KSU 时主页显示异常状态，不回退 mock 数据
   - 包含主题、页面切换、刷新动效、仪表盘动画、自动刷新、设置交互
   ============================================================ */

(() => {
    "use strict";

    /* ==================== 常量与工具 ==================== */
    const THEME_KEY = "chenxi.theme";
    const PAGE_STATE_KEY = "chenxi.page";
    const SETTINGS_KEY = "chenxi.settings.v1";
    const PACKAGES_KEY = "chenxi.packages.v1";
    const PACKAGE_DRAFT_KEY = "chenxi.packages.draft.v1";
    const PACKAGE_RESTART_KEY = "chenxi.packages.restart.v2";
    const RESTART_TIMEOUT = 45000;
    const RING_CIRCUMFERENCE = 2 * Math.PI * 52;
    const REDUCED_MOTION = window.matchMedia("(prefers-reduced-motion: reduce)");
    const DARK_QUERY = window.matchMedia("(prefers-color-scheme: dark)");

    const $ = (selector, root = document) => root.querySelector(selector);
    const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

    const wait = (ms) => new Promise((resolve) => window.setTimeout(resolve, ms));

    const safeStorage = {
        get(key) {
            try {
                return window.localStorage.getItem(key);
            } catch (error) {
                return null;
            }
        },
        set(key, value) {
            try {
                if (value === null) {
                    window.localStorage.removeItem(key);
                } else {
                    window.localStorage.setItem(key, value);
                }
                return true;
            } catch (error) {
                return false;
            }
        }
    };

    function clamp(value, min, max) {
        return Math.min(max, Math.max(min, value));
    }

    /* ==================== 后端接口 ====================
       通过 KernelSU 注入的 kernelsu.exec / ksu.exec 执行 shell。
       兼容两种 API：新版 Promise 式与旧版回调式。
       ==================================================== */
    const MODULE_DIR = "/data/adb/modules/module_CDPR";
    const STATE_FILE = MODULE_DIR + "/current_state";
    const GAMES_FILE = MODULE_DIR + "/res/packages.txt";
    const CONFIG_FILE = MODULE_DIR + "/res/config.conf";
    const PID_FILE = MODULE_DIR + "/res/module.pid";
    const CONFIG_HELPER = MODULE_DIR + "/scripts/config_helper.sh";
    const PACKAGE_HELPER = MODULE_DIR + "/scripts/packages.sh";
    const READ_PACKAGES = `sh '${PACKAGE_HELPER}' read`;

    const SYSFS = {
        midMax: "/sys/devices/system/cpu/cpufreq/policy0/scaling_max_freq",
        midCur: "/sys/devices/system/cpu/cpufreq/policy0/scaling_cur_freq",
        bigMax: "/sys/devices/system/cpu/cpufreq/policy6/scaling_max_freq",
        bigCur: "/sys/devices/system/cpu/cpufreq/policy6/scaling_cur_freq",
        gpuMax: "/sys/class/kgsl/kgsl-3d0/gmu/dcvs/aggregated_max_gpuclk",
        gpuCur: "/sys/class/kgsl/kgsl-3d0/gpuclk"
    };
    // 先连续采三路当前值，再读上限。读失败时清空变量，避免沿用上一轮的值。
    const SAMPLE_KEYS = ["midCur", "bigCur", "gpuCur", "midMax", "bigMax", "gpuMax"];
    const SAMPLE_READS = SAMPLE_KEYS.map(key => `${key}=; read -r ${key} < '${SYSFS[key]}' || :`).join("\n");

    function hasRoot() {
        return (
            (typeof kernelsu !== "undefined" && typeof kernelsu.exec === "function") ||
            (typeof ksu !== "undefined" && typeof ksu.exec === "function")
        );
    }

    // 仅用于排查：区分宿主是 SukiSU 的 ksuEngine 还是 WebUI X。
    function detectEngine() {
        try {
            if (typeof ksu !== "undefined" && typeof ksu.mmrl === "function" && ksu.mmrl()) {
                return "WebUI X";
            }
        } catch (error) {
            /* 探测失败按原生引擎处理 */
        }
        if (typeof kernelsu !== "undefined") {
            return "kernelsu";
        }
        if (typeof ksu !== "undefined") {
            return "ksuEngine";
        }
        return "无 root 接口";
    }

    let callbackSeq = 0;

    // timeoutMs <= 0 表示不设超时。包名保存超时只读回核对，不重发写入。
    // 宿主可能完全不回调：SukiSU 新版把 exec 改成协程，页面未就绪或协程被取消时静默丢弃命令，
    // 因此读操作必须能超时返回，否则调用方的 refreshing 锁永远不会释放。
    function execShell(cmd, timeoutMs = 0) {
        return new Promise((resolve) => {
            let settled = false;
            let timer = 0;
            let cbName = "";

            const finish = (result) => {
                if (settled) {
                    return;
                }
                settled = true;
                if (timer) {
                    window.clearTimeout(timer);
                }
                if (cbName) {
                    delete window[cbName];
                    cbName = "";
                }
                resolve(result);
            };

            if (timeoutMs > 0) {
                timer = window.setTimeout(
                    () => finish({ code: 1, out: "", err: "timeout" }),
                    timeoutMs
                );
            }

            try {
                if (typeof kernelsu !== "undefined" && typeof kernelsu.exec === "function") {
                    kernelsu
                        .exec(cmd)
                        .then((r) =>
                            finish({
                                code: r?.errno || 0,
                                out: r?.stdout || "",
                                err: r?.stderr || ""
                            })
                        )
                        .catch((error) =>
                            finish({ code: 1, out: "", err: error?.message || "exec_failed" })
                        );
                    return;
                }
                if (typeof ksu !== "undefined" && typeof ksu.exec === "function") {
                    callbackSeq += 1;
                    cbName = "_cb_" + Date.now() + "_" + callbackSeq;
                    window[cbName] = (errno, stdout, stderr) =>
                        finish({ code: errno || 0, out: stdout || "", err: stderr || "" });
                    ksu.exec(cmd, "{}", cbName);
                    return;
                }
                finish({ code: 1, out: "", err: "No root interface" });
            } catch (error) {
                finish({ code: 1, out: "", err: error.message });
            }
        });
    }

    // 与 main.sh 的 readv 一样用内建 read。采样前不启动外部命令。
    async function readSnapshotFiles({ initial = false, includeSettings = false } = {}) {
        const marker = "__cx" + Math.random().toString(36).slice(2, 10) + "__";
        const values = SAMPLE_KEYS.map(key => `echo '${marker}${SYSFS[key]}'; printf '%s\\n' "$${key}"`).join("\n");
        // 首屏只读一次完整包名文件，沿用编辑器的 Base64 校验。普通刷新只需计数。
        const extras = includeSettings ? `echo '${marker}${CONFIG_FILE}'
if cat '${CONFIG_FILE}' 2>/dev/null; then echo ''; echo '${marker}config_ok'; fi
echo ''; echo '${marker}${GAMES_FILE}'
${READ_PACKAGES}` : `echo '${marker}${GAMES_FILE}'; cat '${GAMES_FILE}' 2>/dev/null`;
        const cmd = `{
${SAMPLE_READS}
} 2>/dev/null
${values}
d='${MODULE_DIR}'; p=''; status=unknown
if [ -r '${PID_FILE}' ]; then
    read -r p < '${PID_FILE}'
    case "$p" in ''|*[!0-9]*|0|1) ;;
        *) if [ ! -d "/proc/$p" ]; then status=stopped
           elif args=$(tr '\\000' '\\n' < "/proc/$p/cmdline" 2>/dev/null); then
               if printf '%s\\n' "$args" | grep -Fxq -- "$d/main.sh"; then status=running; else status=stopped; fi
           fi ;;
    esac
elif [ -x "$d/res" ] && [ ! -e '${PID_FILE}' ]; then status=stopped; fi
echo '${marker}${PID_FILE}'; printf '%s %s\\n' "$status" "$p"
echo '${marker}${STATE_FILE}'
{
    while IFS= read -r state || [ -n "$state" ]; do printf '%s\\n' "$state"; done < '${STATE_FILE}'
} 2>/dev/null || :
${extras}`;
        const result = await execShell(cmd, initial ? 8000 : 5000);

        const sections = {};
        let current = null;
        (result.out || "").split("\n").forEach((line) => {
            if (line.startsWith(marker)) {
                current = line.slice(marker.length).trim();
                sections[current] = [];
                return;
            }
            if (current !== null) {
                sections[current].push(line);
            }
        });

        const files = {};
        [PID_FILE, STATE_FILE, GAMES_FILE, CONFIG_FILE, ...Object.values(SYSFS)].forEach((path) => {
            files[path] = (sections[path] || []).join("\n").trim();
        });
        if (includeSettings) {
            if (!sections.config_ok) files[CONFIG_FILE] = null;
            try {
                files[GAMES_FILE] = decodePackageText({ ...result, out: files[GAMES_FILE] });
            } catch (error) {
                // 读取失败不能当成可编辑的空白名单，也不影响服务和频率展示。
                files[GAMES_FILE] = null;
            }
        }

        return { files, code: result.code, err: result.err };
    }

    function toCpuMhz(khzValue) {
        const n = Number.parseInt(khzValue, 10);
        if (!Number.isFinite(n)) {
            return null;
        }
        return Math.round(n / 1000); // kHz -> MHz
    }

    function toGpuMhz(hzValue) {
        const n = Number.parseInt(hzValue, 10);
        if (!Number.isFinite(n)) {
            return null;
        }
        return Math.round(n / 1000000); // Hz -> MHz
    }

    function calcPercent(cur, max) {
        if (cur === null || max === null || max <= 0) {
            return 0;
        }
        return clamp(Math.round((cur / max) * 100), 0, 100);
    }

    function buildFreq(curMhz, maxMhz, unit) {
        return {
            percent: calcPercent(curMhz, maxMhz),
            cur: curMhz,
            max: maxMhz,
            unit
        };
    }

    function errorSnapshot() {
        // 无 root 或读取失败的统一降级快照。
        return {
            service: { running: null, pid: "—" },
            games: { count: 0 },
            mode: { ...MODE_PRESETS.error },
            cpu: {
                mid: { percent: 0, cur: null, max: null, unit: "GHz" },
                big: { percent: 0, cur: null, max: null, unit: "GHz" }
            },
            gpu: { percent: 0, cur: null, max: null, unit: "MHz" }
        };
    }

    function parseConfig(content) {
        const config = {};
        String(content || "")
            .split("\n")
            .forEach((line) => {
                const trimmed = line.trim();
                if (!trimmed || trimmed.startsWith("#")) {
                    return;
                }
                const eq = trimmed.indexOf("=");
                if (eq > 0) {
                    config[trimmed.slice(0, eq).trim()] = trimmed
                        .slice(eq + 1)
                        .trim();
                }
            });
        return config;
    }

    function utf8ToBase64(str) {
        // TextEncoder 处理多字节字符（注释可能含中文），分块拼接避免栈溢出。
        const bytes = new TextEncoder().encode(str);
        let binary = "";
        const CHUNK = 0x8000;
        for (let i = 0; i < bytes.length; i += CHUNK) {
            binary += String.fromCharCode.apply(
                null,
                bytes.subarray(i, i + CHUNK)
            );
        }
        return btoa(binary);
    }

    /* ==================== 快照数据结构 ====================
       fetchSnapshot 返回结构固定如下：
       {
         service: { running, pid },
         games:   { count },
         mode:    { id: "daily" | "game" | "charging" | "error", name, desc, badge },
         cpu:     { mid: { percent, cur, max, unit }, big: { ... } },
         gpu:     { percent, cur, max, unit }
       }
       cur / max 使用 MHz，由界面格式化为 GHz / MHz。
       ==================================================== */
    const MODE_PRESETS = {
        daily: {
            id: "daily",
            name: "日常模式",
            desc: "限频生效",
            badge: "生效中"
        },
        game: {
            id: "game",
            name: "游戏模式",
            desc: "限频已解除",
            badge: "系统接管"
        },
        charging: {
            id: "charging",
            name: "充电模式（实验性功能）",
            desc: "已经过实测，但不保证稳定性",
            badge: "系统接管"
        },
        error: {
            id: "error",
            name: "读取失败",
            desc: "未检测到运行状态",
            badge: "异常"
        }
    };

    function resolveMode(running, state) {
        if (running === false) return { id: "error", name: "服务未运行", desc: "当前模式不可用", badge: "已停止" };
        if (!running) return MODE_PRESETS.error;
        switch (state) {
            case "normal": return MODE_PRESETS.daily;
            case "game": return MODE_PRESETS.game;
            case "charging": return MODE_PRESETS.charging;
            case "game_unconfirmed":
            case "charging_unconfirmed":
                return { id: "error", name: state.startsWith("charging") ? "充电模式（实验性功能）" : "游戏模式",
                    desc: "部分频率节点操作失败", badge: "解除未确认" };
            default: return { id: "error", name: "模式未知", desc: "等待有效的模式记录", badge: "未确认" };
        }
    }

    const dataSource = {
        async fetchSnapshot(options = {}) {
            // 无 root 视为异常状态，不回退 mock，清晰提示未挂载。
            if (!hasRoot()) {
                return errorSnapshot();
            }

            try {
                const { files, code, err } = await (options.startup ?? readSnapshotFiles(options));

                // 宿主丢回调不会抛异常，只能靠返回的 code/err 判断。
                const timedOut = code !== 0 && err === "timeout";

                const status = timedOut ? "" : files[PID_FILE];
                const pid = /^running ([1-9]\d*)$/.exec(status)?.[1];
                const service = { running: pid ? true : /^stopped( |$)/.test(status) ? false : null, pid: pid || "—" };
                const mode = resolveMode(service.running, files[STATE_FILE]);

                return {
                    service,
                    games: { count: countPackages(files[GAMES_FILE]) },
                    mode,
                    timedOut,
                    cpu: {
                        mid: buildFreq(
                            toCpuMhz(files[SYSFS.midCur]),
                            toCpuMhz(files[SYSFS.midMax]),
                            "GHz"
                        ),
                        big: buildFreq(
                            toCpuMhz(files[SYSFS.bigCur]),
                            toCpuMhz(files[SYSFS.bigMax]),
                            "GHz"
                        )
                    },
                    gpu: buildFreq(
                        toGpuMhz(files[SYSFS.gpuCur]),
                        toGpuMhz(files[SYSFS.gpuMax]),
                        "MHz"
                    )
                };
            } catch (error) {
                console.error("fetchSnapshot 失败", error);
                return errorSnapshot();
            }
        }
    };

    /* ==================== 包名列表数据源 ====================
       与主界面一致，先用本地模拟数据
       文本格式：每行一个包名，# 开头为注释。
       ==================================================== */
    function buildMockPackageText() {
        const prefixes = [
            "com.tencent.tmgp",
            "com.tencent",
            "com.netease",
            "com.miHoYo",
            "com.HoYoverse",
            "com.hermes",
            "com.genuine",
            "com.ztgame"
        ];
        const slugs = [
            "dwrg", "qqspeed", "bh3", "my", "jkccz",
            "xinlong", "na", "sgame", "hkrpg", "ys",
            "wzry", "cbjl", "al", "hykd", "mrfz",
            "ssjj", "qjnn", "xyls", "gzlj", "dqmc"
        ];

        const names = [];
        outer: for (let step = 0; step < slugs.length; step += 1) {
            for (let p = 0; p < prefixes.length; p += 1) {
                names.push(`${prefixes[p]}.${slugs[(p + step) % slugs.length]}`);
                if (names.length >= 153) {
                    break outer;
                }
            }
        }
        return names.join("\n");
    }

    function countPackages(text) {
        return String(text || "")
            .split("\n")
            .filter((line) => {
                const trimmed = line.trim();
                return trimmed.length > 0 && !trimmed.startsWith("#");
            }).length;
    }

    function decodePackageText(result) {
        const match = /^([A-Za-z0-9+/=\s]*)\.$/.exec(result.out.trim());
        if (result.code !== 0 || !match) {
            throw new Error(result.err || "read_failed");
        }
        // Base64 保留空列表、结尾换行及中文注释。缺少结束标记时禁止覆盖文件。
        const encoded = match[1].replace(/\s/g, "");
        const bytes = Uint8Array.from(atob(encoded), ch => ch.charCodeAt(0));
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    }

    const RESTART_TOKEN_RE = /^(none|[0-9]+:[0-9]*)$/;
    const packageStore = {
        async fetchPackages() {
            if (!hasRoot()) {
                return { text: safeStorage.get(PACKAGES_KEY) ?? buildMockPackageText() };
            }
            return { text: decodePackageText(await execShell(READ_PACKAGES, 5000)) };
        },
        async save(text) {
            if (!hasRoot()) {
                if (safeStorage.set(PACKAGES_KEY, text)) {
                    return { state: "preview" };
                }
                throw new Error("preview_storage_failed");
            }
            const r = await execShell(
                `sh '${PACKAGE_HELPER}' save '${utf8ToBase64(text)}'`,
                10000
            );
            if (r.code === 0 && r.out.trim() === "saved") {
                return { state: "saved" };
            }
            // 超时或回调丢失时命令可能已写完；只读回核对，绝不盲目重写或重启。
            try {
                const stored = await this.fetchPackages();
                if (stored.text === text) {
                    return { state: "saved", recovered: true };
                }
            } catch (error) {
                /* 下面按原始保存错误反馈 */
            }
            if (r.out.trim() === "verify_failed") {
                throw new Error("verify_failed");
            }
            if (r.out.trim() === "stopping") {
                throw new Error("stopping");
            }
            throw new Error(r.err || "save_failed");
        },
        async prepareRestart() {
            if (!hasRoot()) {
                throw new Error("no_service");
            }
            // 只读操作：绝不终止主进程，因此先拿到确定基线再进入真正的停止步骤。
            const r = await execShell(`sh '${PACKAGE_HELPER}' restart-prepare`, 6000);
            const parts = r.out.trim().split(/\s+/);
            if (r.code !== 0) {
                throw new Error(r.err || "prepare_failed");
            }
            if (parts.length === 2 && parts[1] && RESTART_TOKEN_RE.test(parts[1])) {
                if (parts[0] === "ready") {
                    return { state: "pending", baseline: parts[1] };
                }
                if (parts[0] === "service_inactive") {
                    return { state: "service_inactive", baseline: parts[1] };
                }
            }
            throw new Error(parts[0] || "prepare_failed");
        },
        async restart(baseline) {
            if (!hasRoot()) {
                throw new Error("no_service");
            }
            if (!RESTART_TOKEN_RE.test(baseline)) {
                throw new Error("invalid_restart_state");
            }
            const r = await execShell(`sh '${PACKAGE_HELPER}' restart '${baseline}'`, 20000);
            const out = r.out.trim();
            if (r.code !== 0) {
                throw new Error(r.err || "restart_failed");
            }
            if (out === "ok" || out === "busy") {
                return { state: "pending", baseline };
            }
            if (out === "service_inactive") {
                return { state: "service_inactive", baseline };
            }
            throw new Error(out || "restart_failed");
        },
        async status(baseline) {
            if (!hasRoot()) {
                throw new Error("no_service");
            }
            if (!RESTART_TOKEN_RE.test(baseline)) {
                throw new Error("invalid_restart_state");
            }
            const r = await execShell(`sh '${PACKAGE_HELPER}' status '${baseline}'`, 5000);
            const parts = r.out.trim().split(/\s+/);
            if (r.code === 0 && parts.length === 2 && parts[0] === "running" &&
                /^[0-9]+:[0-9]*$/.test(parts[1])) {
                return { state: "running", token: parts[1] };
            }
            if (r.code === 0 && parts.length === 1 &&
                (parts[0] === "old" || parts[0] === "stopped")) {
                return { state: parts[0] };
            }
            throw new Error(r.err || "status_failed");
        }
    };

    /* ==================== 数字与频率格式化 ==================== */
    const numberFrames = new WeakMap();

    function animateNumber(element, target, { from = null, duration = 780 } = {}) {
        if (!element) {
            return;
        }

        const previous = Number.parseInt(element.textContent.replace(/[^\d-]/g, ""), 10);
        const startValue = from !== null ? from : Number.isFinite(previous) ? previous : 0;
        const endValue = Math.round(target);

        if (numberFrames.has(element)) {
            cancelAnimationFrame(numberFrames.get(element));
            numberFrames.delete(element);
        }
        // 先取消未结束的动画，避免它在下一帧覆盖已经相同的值。
        if (element.textContent === String(endValue)) {
            return;
        }

        if (REDUCED_MOTION.matches || duration <= 0) {
            element.textContent = String(endValue);
            return;
        }

        const startedAt = performance.now();

        function frame(now) {
            const progress = Math.min(1, (now - startedAt) / duration);
            const eased = 1 - Math.pow(1 - progress, 3);
            element.textContent = String(Math.round(startValue + (endValue - startValue) * eased));

            if (progress < 1) {
                numberFrames.set(element, requestAnimationFrame(frame));
            } else {
                numberFrames.delete(element);
                element.textContent = String(endValue);
            }
        }

        numberFrames.set(element, requestAnimationFrame(frame));
    }

    function formatFrequency(value, unit) {
        const numeric = Number(value);
        if (!Number.isFinite(numeric)) {
            return "—";
        }
        if (unit === "GHz") {
            return (numeric / 1000).toFixed(2);
        }
        return String(Math.round(numeric));
    }

    function renderFrequencyLine(element, data) {
        if (!element) {
            return;
        }

        const unit = data.unit || "MHz";
        const current = formatFrequency(data.cur, unit);
        const maximum = formatFrequency(data.max, unit);

        $(".freq-cur", element).textContent = current;
        $(".freq-max", element).textContent = maximum;
        $(".freq-unit", element).textContent = unit;
        element.setAttribute(
            "aria-label",
            `当前频率 ${current} ${unit}，最大频率 ${maximum} ${unit}`
        );
    }

    const gaugeValues = new WeakMap();
    function setGauge(ring, percent, { animate = true } = {}) {
        if (!ring) {
            return;
        }

        const safePercent = clamp(Number(percent) || 0, 0, 100);
        if (gaugeValues.get(ring) === safePercent) return;
        gaugeValues.set(ring, safePercent);
        const offset = RING_CIRCUMFERENCE * (1 - safePercent / 100);

        ring.style.strokeDasharray = String(RING_CIRCUMFERENCE);

        if (!animate) {
            ring.style.transition = "none";
            ring.style.strokeDashoffset = String(offset);
            window.requestAnimationFrame(() => {
                ring.style.transition = "";
            });
            return;
        }

        ring.style.strokeDashoffset = String(offset);
    }

    /* ==================== 渲染快照 ==================== */
    function renderSnapshot(snapshot, { initial = false, silent = false } = {}) {
        const pidValue = $("#pidValue");
        const gameCount = $("#gameCount");
        const settingsGameCount = $("#settingsGameCount");

        pidValue.textContent = snapshot.service?.pid ?? "—";

        // 服务身份未确认时不采信残留的模式文件。
        const serviceCard = $("#serviceCard");
        const serviceTitle = $("#serviceStatusTitle");
        const serviceRunning = snapshot.service?.running;
        const statusText = serviceRunning ? "服务运行中" : serviceRunning === false ? "服务未运行" : "状态未确认";
        if (serviceTitle) {
            serviceTitle.textContent = statusText;
        }
        if (serviceCard) {
            serviceCard.classList.toggle("is-stopped", !serviceRunning);
            serviceCard.classList.toggle("is-unknown", serviceRunning == null);
            serviceCard.setAttribute(
                "aria-label",
                `${statusText}，PID ${
                    snapshot.service?.pid ?? "—"
                }`
            );
        }
        if (settingsGameCount) {
            settingsGameCount.textContent = String(snapshot.games?.count ?? "—");
        }
        // silent 时缩短数字动画，减少 5 秒一刷的视觉抖动。
        const countDuration = initial ? 900 : silent ? 300 : 600;
        animateNumber(gameCount, snapshot.games?.count ?? 0, {
            from: initial ? 0 : null,
            duration: countDuration
        });

        const mode = snapshot.mode || MODE_PRESETS.error;
        const modeBanner = $("#modeBanner");
        const modeName = $("#modeName");
        const modeDesc = $("#modeDesc");
        const modeBadgeText = $("#modeBadgeText");

        modeBanner.dataset.mode = mode.id;
        modeBanner.setAttribute(
            "aria-label",
            `当前模式：${mode.name}，${mode.desc}`
        );
        modeName.textContent = mode.name;
        modeDesc.textContent = mode.desc;
        modeBadgeText.textContent = mode.badge;

        const cpu = snapshot.cpu || {};
        const gpu = snapshot.gpu || {};
        const channels = [
            {
                key: "mid",
                data: cpu.mid,
                ring: $("#midRing"),
                percent: $("#midPercent"),
                freq: $("#midFreq"),
                title: $("#midGaugeLabel"),
                label: "中核"
            },
            {
                key: "big",
                data: cpu.big,
                ring: $("#bigRing"),
                percent: $("#bigPercent"),
                freq: $("#bigFreq"),
                title: $("#bigGaugeLabel"),
                label: "大核"
            },
            {
                key: "gpu",
                data: gpu,
                ring: $("#gpuRing"),
                percent: $("#gpuPercent"),
                freq: $("#gpuFreq"),
                title: $("#gpuGaugeLabel"),
                label: "GPU"
            }
        ];

        channels.forEach((channel) => {
            const data = channel.data || {};
            const percent = clamp(Number(data.percent) || 0, 0, 100);

            const percentDuration = initial ? 900 : silent ? 320 : 620;
            setGauge(channel.ring, percent, { animate: !REDUCED_MOTION.matches });
            animateNumber(channel.percent, percent, {
                from: initial ? 0 : null,
                duration: percentDuration
            });

            if (channel.title) {
                channel.title.textContent = `${channel.label}占用 ${percent}%`;
            }

            renderFrequencyLine(channel.freq, data);
        });

        const lastUpdate = $("#lastUpdate");
        const now = new Date();
        const timeText = now.toLocaleTimeString("zh-CN", {
            hour12: false,
            hour: "2-digit",
            minute: "2-digit",
            second: "2-digit"
        });
        // 超时是宿主静默丢回调的唯一可见迹象，顺带打出当前 WebUI 引擎便于排查。
        lastUpdate.textContent = snapshot.timedOut
            ? `读取超时 ${timeText} · ${detectEngine()}`
            : `更新于 ${timeText}`;
    }

    /* ==================== 刷新流程 ==================== */
    let refreshing = false;

    async function refreshData({ initial = false, silent = false, startup = null } = {}) {
        if (refreshing) {
            return;
        }

        const button = $("#refreshBtn");
        const label = $("#refreshLabel");

        refreshing = true;

        if (!initial && !silent) {
            button.disabled = true;
            button.classList.add("is-refreshing");
            button.setAttribute("aria-busy", "true");
            label.textContent = "刷新中";
            haptic(8);
            await wait(560);
        }

        try {
            const snapshot = await dataSource.fetchSnapshot({ initial, startup });
            renderSnapshot(snapshot, { initial, silent });

            if (!initial && !silent) {
                showToast("数据已刷新");
            }
        } catch (error) {
            console.error("读取频率数据失败", error);
            renderSnapshot(errorSnapshot(), { initial: false, silent });
            if (!silent) {
                showToast("读取失败，请稍后再试");
            }
        } finally {
            refreshing = false;

            if (!initial && !silent) {
                button.disabled = false;
                button.classList.remove("is-refreshing");
                button.removeAttribute("aria-busy");
                label.textContent = "刷新数据";
            }
            // 手动刷新或首屏慢回调后，留足一个周期。隐藏和静态预览时不启动计时器。
            if (!silent && autoTimer) {
                stopAutoRefresh();
                startAutoRefresh();
            }
        }
    }

    /* ==================== 自动刷新 ==================== */
    const AUTO_INTERVAL = 5000;
    let autoTimer = 0;

    function isHomeActive() {
        return $("#page-home")?.classList.contains("is-active") === true;
    }

    function startAutoRefresh() {
        if (autoTimer) {
            return;
        }
        autoTimer = window.setInterval(() => {
            // 隐藏或非主页跳过本轮，避免无谓 shell 调用。
            if (document.hidden || !isHomeActive()) {
                return;
            }
            refreshData({ silent: true });
        }, AUTO_INTERVAL);
    }

    function stopAutoRefresh() {
        if (autoTimer) {
            window.clearInterval(autoTimer);
            autoTimer = 0;
        }
    }

    /* ==================== 主题 ==================== */
    let themePreference = "auto";
    const themeMeta = document.querySelector('meta[name="theme-color"]');
    const themeToggle = $("#themeToggle");
    const themeFollowToggle = $("#themeFollowToggle");

    function resolveTheme(preference) {
        if (preference === "auto") {
            return DARK_QUERY.matches ? "dark" : "light";
        }
        return preference;
    }

    // 同步标题栏图标、无障碍标签与设置页“跟随系统”开关。
    function syncThemeControls() {
        const resolved = resolveTheme(themePreference);
        const next = resolved === "dark" ? "light" : "dark";
        const label = `切换到${next === "dark" ? "暗色" : "亮色"}模式`;

        if (themeFollowToggle) {
            themeFollowToggle.checked = themePreference === "auto";
        }
        if (themeToggle) {
            themeToggle.setAttribute("aria-label", label);
            themeToggle.setAttribute("title", label);
        }
    }

    function paintTheme(preference, { persist = false } = {}) {
        themePreference = preference;

        if (preference === "auto") {
            document.documentElement.removeAttribute("data-theme");
        } else {
            document.documentElement.setAttribute("data-theme", preference);
        }

        const resolved = resolveTheme(preference);
        document.documentElement.setAttribute("data-resolved-theme", resolved);
        syncThemeControls();

        if (themeMeta) {
            themeMeta.setAttribute("content", resolved === "dark" ? "#0f172a" : "#f5f7fa");
        }

        if (persist) {
            safeStorage.set(THEME_KEY, preference);
        }
    }

    // 按钮局部动画：图标旋转/缩放，按钮轻微回弹；页面颜色由原有 CSS 过渡完成。
    let themeToggleTimer = 0;
    function playThemeToggleAnimation(button) {
        if (!button || REDUCED_MOTION.matches
            || document.documentElement.classList.contains("no-motion")) {
            return;
        }
        button.classList.remove("is-switching");
        void button.offsetWidth;
        button.classList.add("is-switching");
        window.clearTimeout(themeToggleTimer);
        themeToggleTimer = window.setTimeout(() => {
            button.classList.remove("is-switching");
        }, 360);
    }

    function initTheme() {
        const stored = safeStorage.get(THEME_KEY);
        const preference = stored === "light" || stored === "dark" ? stored : "auto";
        paintTheme(preference);

        if (themeToggle) {
            themeToggle.addEventListener("click", (event) => {
                const resolved = resolveTheme(themePreference);
                paintTheme(resolved === "dark" ? "light" : "dark", { persist: true });
                playThemeToggleAnimation(themeToggle);

                const rect = themeToggle.getBoundingClientRect();
                spawnRipple(themeToggle, {
                    clientX: event.clientX || rect.left + rect.width / 2,
                    clientY: event.clientY || rect.top + rect.height / 2
                });
                haptic(6);
            });
        }

        if (themeFollowToggle) {
            themeFollowToggle.addEventListener("change", () => {
                // 开启跟随系统；关闭则停留在当前系统主题并转为自定义。
                paintTheme(themeFollowToggle.checked ? "auto" : resolveTheme("auto"), { persist: true });
                haptic(6);
            });
        }

        const onSystemThemeChange = () => {
            if (themePreference === "auto") {
                paintTheme("auto");
            }
        };

        if (typeof DARK_QUERY.addEventListener === "function") {
            DARK_QUERY.addEventListener("change", onSystemThemeChange);
        } else if (typeof DARK_QUERY.addListener === "function") {
            DARK_QUERY.addListener(onSystemThemeChange);
        }
    }

    /* ==================== 页面切换 ==================== */
    // 写入一条页面历史记录，让 WebView 的返回键 / 侧滑返回可以回到上一页。
    function pushPageHistory(pageName) {
        if (typeof window.history?.pushState !== "function") {
            return;
        }
        try {
            window.history.pushState({ [PAGE_STATE_KEY]: pageName }, "", `#${pageName}`);
        } catch (error) {
            /* 历史记录不可用时退化为普通页面切换 */
        }
    }

    function switchPage(pageName, { feedback = true, recordHistory = false, scroll = true } = {}) {
        const target = $(`#page-${pageName}`);
        if (!target) {
            return;
        }

        closeRestartDialog({ restoreFocus: false });

        $$(".page").forEach((page) => {
            page.classList.toggle("is-active", page === target);
        });

        // 子页面（如包名列表）隐藏底部导航，返回时恢复。
        document.body.classList.toggle("subpage-active", target.classList.contains("page-sub"));

        $$(".tab").forEach((tab) => {
            const active = tab.dataset.page === pageName;
            tab.classList.toggle("is-active", active);
            if (active) {
                tab.setAttribute("aria-current", "page");
            } else {
                tab.removeAttribute("aria-current");
            }
        });

        if (feedback) {
            haptic(5);
        }
        if (scroll) {
            window.scrollTo({
                top: 0,
                behavior: REDUCED_MOTION.matches ? "auto" : "smooth"
            });
        }

        if (recordHistory) {
            pushPageHistory(pageName);
        }
    }

    function initNavigation() {
        $$(".tab").forEach((tab) => {
            tab.addEventListener("click", () => switchPage(tab.dataset.page));
        });
    }

    /* ==================== 按钮波纹 ==================== */
    function spawnRipple(element, event) {
        const rect = element.getBoundingClientRect();
        const size = Math.max(rect.width, rect.height) * 2.2;
        const ripple = document.createElement("span");

        ripple.className = "ripple";
        ripple.style.width = `${size}px`;
        ripple.style.height = `${size}px`;
        ripple.style.left = `${event.clientX - rect.left - size / 2}px`;
        ripple.style.top = `${event.clientY - rect.top - size / 2}px`;

        element.appendChild(ripple);
        window.setTimeout(() => ripple.remove(), 680);
    }

    function initRipples() {
        document.addEventListener("pointerdown", (event) => {
            const button = event.target.closest(".btn");
            if (!button || button.disabled) {
                return;
            }
            spawnRipple(button, event);
        });
    }

    /* ==================== 提示与触感 ==================== */
    let toastTimer = 0;
    let reloadDialogReturnFocus = null;

    function showToast(message) {
        // 设置中的 MESSAGE 开关只对应模式切换通知；界面操作结果反馈必须始终可见。
        const toast = $("#toast");
        if (!toast) {
            return;
        }

        toast.textContent = message;
        toast.classList.add("is-visible");

        window.clearTimeout(toastTimer);
        toastTimer = window.setTimeout(() => {
            toast.classList.remove("is-visible");
        }, 1900);
    }

    function haptic(duration = 6) {
        const vibrateToggle = $("#vibrateToggle");
        if (vibrateToggle && !vibrateToggle.checked) {
            return;
        }
        if (typeof navigator.vibrate === "function") {
            navigator.vibrate(duration);
        }
    }

    // 反馈只在主动点击时读取，预览和附件使用相同快照，不在网页中持久化。
    function initFeedback() {
        const card = $("#feedbackCard");
        const dialog = $("#feedbackDialog");
        const button = $("#feedbackCompose");
        const status = $("#feedbackStatus");
        const details = $("#feedbackDetails");
        const preview = $("#feedbackPreview");
        const include = $("#includeChargeLog");
        const client = $("#mailClient");
        const helper = `sh '${MODULE_DIR}/scripts/feedback.sh'`;
        const version = $("#moduleVersion").textContent;
        const subject = `晨夕敛光 ${version} 充电反馈`;
        let session = 0;
        let header = "";
        let log = "";

        function updatePreview() {
            client.hidden = !include.checked || !client.options.length;
            preview.textContent = header + (include.checked ? "\n\n充电日志（节点原始值，? 表示未读取到）\n" + log : "");
        }
        include.addEventListener("change", () => {
            updatePreview();
            status.textContent = include.checked
                ? client.options.length ? "发送前请确认邮件中已带上附件。" : "将导出文件供手动添加。"
                : "仅在正文中填写版本信息，不导出日志。";
        });
        $("#feedbackClose").addEventListener("click", () => dialog.close());
        dialog.addEventListener("close", () => {
            session++;
            header = log = preview.textContent = "";
            client.replaceChildren();
        });
        card.addEventListener("click", async (event) => {
            if (!dialog.showModal) return; // 旧版 WebView 仍可使用原生 mailto 链接。
            event.preventDefault();
            if (dialog.open) return;
            const token = ++session;
            button.disabled = true;
            include.disabled = client.disabled = false;
            include.checked = details.open = false;
            details.hidden = $("#attachmentOptions").hidden = true;
            status.textContent = "正在准备预览…";
            dialog.showModal();
            const data = await execShell(`${helper} preview`, 8000);
            if (token !== session || !dialog.open) return;
            const parts = data.out.replace(/\r/g, "").trim().split(/^---(?:MAIL|CHARGE|END)---$/m);
            const ready = data.code === 0 && parts.length === 4 && parts[3] === "";
            header = `晨夕敛光  ${version}  ${$("#buildTime").textContent}\n` +
                (ready ? parts[0].trim() : "KernelSU 与系统版本未读取到");
            log = ready ? parts[2].trim() : "";
            if (log) {
                for (const pkg of parts[1].trim().split("\n")) {
                    if (/^[A-Za-z][A-Za-z0-9_.]+$/.test(pkg)) client.add(new Option(pkg, pkg));
                }
                if (client.options.length > 1) {
                    client.add(new Option("选择邮件应用", "", true, true), 0);
                }
                include.checked = true;
                $("#attachmentOptions").hidden = false;
                status.textContent = client.options.length ? "发送前请确认邮件中已带上附件。" : "未找到支持附件的邮件应用，将导出文件供手动添加。";
            } else {
                status.textContent = ready ? "暂无充电日志，可直接反馈。" : "诊断读取失败，仍可打开邮件。";
            }
            updatePreview();
            details.hidden = button.disabled = false;
        });

        button.addEventListener("click", async () => {
            const token = session;
            if (include.checked && client.options.length && !client.value) {
                status.textContent = "请选择要接收附件的邮件应用。";
                client.focus();
                return;
            }
            const body = "问题描述及复现步骤\n\n\n" + header;
            button.disabled = include.disabled = client.disabled = true;
            status.textContent = "正在打开邮件…";
            try {
                let note = "";
                if (include.checked && log) {
                    const pkg = client.value || "manual";
                    if (!/^[A-Za-z][A-Za-z0-9_.]+$/.test(pkg)) return;
                    const result = await execShell(
                        `${helper} compose '${pkg}' '${utf8ToBase64(body)}' '${utf8ToBase64(preview.textContent)}'`, 15000);
                    if (session !== token || !dialog.open) return;
                    const file = /^exported=(CDPR-charging-[0-9-]+\.txt)$/m.exec(result.out)?.[1];
                    if (result.err === "timeout") {
                        status.textContent = "打开结果未确认，请先检查邮件草稿和下载目录。";
                        return;
                    }
                    if (file && result.code === 0 && /^opened$/m.test(result.out)) {
                        status.textContent = `请核对收件人和附件。如有缺失，可手动添加 Download/${file}。`;
                        return;
                    }
                    note = file ? `请手动添加附件 Download/${file}。` : "未能导出附件，可从预览复制诊断内容。";
                }
                // SENDTO 只打开邮件草稿。URI 中的内容独立编码，不把原始设备输出拼入命令。
                const encode = value => encodeURIComponent(value).replace(/'/g, "%27");
                status.textContent = note || "正在打开邮件…";
                const link = `mailto:feedback@322409.xyz?subject=${encode(subject)}&body=${encode(body)}`;
                if (!hasRoot()) {
                    status.textContent = "请在邮件应用中确认发送。";
                    window.location.href = link;
                    return;
                }
                const result = await execShell(`am start --user current -a android.intent.action.SENDTO -d '${link}'`, 6000);
                if (token !== session) return;
                const ok = !result.code && !/Error|Exception|unable to resolve/i.test(result.out + result.err);
                status.textContent = note + (ok ? "请在邮件应用中确认发送。" : "未能确认邮件应用已打开，可复制地址与预览内容。");
            } catch {
                status.textContent = "准备失败，请复制地址与预览内容手动反馈。";
            } finally {
                if (token === session) button.disabled = include.disabled = client.disabled = false;
            }
        });
    }

    /* ==================== 设置页交互 ==================== */
    const DEFAULT_SETTINGS = {
        charge: false,
        vibrate: true,
        message: true,
        log: true,
        autoClean: true,
        cleanSize: 10240
    };

    let settingsBaseline = null;
    let settingsSaving = false;
    let settingsSucceeded = false;
    let settingsSaveError = "";
    let saveHighlightTimer = 0;

    function readSettingsForm() {
        return {
            charge: $("#chargeToggle").checked,
            vibrate: $("#vibrateToggle").checked,
            message: $("#messageToggle").checked,
            log: $("#logToggle").checked,
            autoClean: $("#autoCleanToggle").checked,
            cleanSize: $("#cleanSize").value
        };
    }

    function updateBannerStack() {
        $("#bannerStack").hidden = $("#settingsBanner").hidden && $("#pkgBanner").hidden;
    }

    function updateSettingsBanner() {
        const dirty = settingsBaseline !== null && JSON.stringify(readSettingsForm()) !== JSON.stringify(settingsBaseline);
        const state = settingsSaving ? "saving" : settingsSaveError ? "failed"
            : dirty ? "unsaved" : settingsSucceeded ? "success" : "hidden";
        const banner = $("#settingsBanner");
        const messages = {
            unsaved: "设置有未保存的修改",
            saving: "正在保存设置…",
            success: "设置保存成功",
            failed: settingsSaveError
        };
        banner.dataset.state = state;
        $("#settingsBannerLine").textContent = messages[state] || "";
        $("#settingsSaveLink").hidden = state !== "unsaved" && state !== "failed";
        banner.hidden = state === "hidden";
        $("#saveSettings").disabled = settingsBaseline === null || settingsSaving;
        updateBannerStack();
    }

    function clearSaveHighlight() {
        window.clearTimeout(saveHighlightTimer);
        $("#saveSettings").classList.remove("is-highlighted");
    }

    function goToSettingsSave() {
        switchPage("settings", { scroll: false });
        requestAnimationFrame(() => {
            const button = $("#saveSettings");
            clearSaveHighlight();
            button.classList.add("is-highlighted");
            button.focus({ preventScroll: true });
            button.scrollIntoView({ behavior: REDUCED_MOTION.matches ? "auto" : "smooth", block: "center" });
            saveHighlightTimer = window.setTimeout(clearSaveHighlight, 3000);
        });
    }

    async function readStoredSettings(startup = null) {
        if (!hasRoot()) {
            // 无 root 保留原 localStorage 行为，便于开发预览。
            const raw = safeStorage.get(SETTINGS_KEY);
            if (!raw) {
                return { ...DEFAULT_SETTINGS };
            }
            try {
                const parsed = JSON.parse(raw) || {};
                return {
                    ...DEFAULT_SETTINGS,
                    ...parsed,
                    cleanSize: Number.isFinite(Number(parsed.cleanSize))
                        ? Number(parsed.cleanSize)
                        : DEFAULT_SETTINGS.cleanSize
                };
            } catch (error) {
                return { ...DEFAULT_SETTINGS };
            }
        }

        try {
            let content;
            if (startup) {
                content = (await startup).files[CONFIG_FILE];
            } else {
                const r = await execShell(`cat '${CONFIG_FILE}' 2>/dev/null`, 5000);
                if (r.code !== 0) return null;
                content = r.out;
            }
            const cfg = parseConfig(content);
            if (![cfg.WRITE_LOG, cfg.MESSAGE, cfg.VIBRATE, cfg.CHARGE_UNLOCK ?? "0"].every(v => /^[01]$/.test(v))
                || !/^\d{1,10}$/.test(cfg.MAX_SIZE) || Number(cfg.MAX_SIZE) > 2147483647) return null;
            const maxSize = Number.parseInt(cfg.MAX_SIZE || "0", 10) || 0;
            return {
                charge: cfg.CHARGE_UNLOCK === "1",
                vibrate: cfg.VIBRATE !== "0",
                message: cfg.MESSAGE !== "0",
                log: cfg.WRITE_LOG !== "0",
                autoClean: maxSize > 0,
                cleanSize: maxSize
            };
        } catch (error) {
            return null;
        }
    }

    function updateDependentFields() {
        const logToggle = $("#logToggle");
        const autoCleanToggle = $("#autoCleanToggle");
        const autoCleanRow = autoCleanToggle?.closest(".setting-row");
        const cleanSizeRow = $("#cleanSizeRow");
        const cleanSize = $("#cleanSize");

        const logEnabled = Boolean(logToggle?.checked);
        const autoCleanEnabled = logEnabled && Boolean(autoCleanToggle?.checked);

        if (autoCleanToggle) {
            autoCleanToggle.disabled = !logEnabled;
        }
        if (autoCleanRow) {
            autoCleanRow.classList.toggle("is-disabled", !logEnabled);
        }

        if (cleanSizeRow) {
            cleanSizeRow.classList.toggle("is-disabled", !autoCleanEnabled);
        }
        if (cleanSize) {
            cleanSize.disabled = !autoCleanEnabled;
        }
    }

    function applySettings(settings) {
        $("#chargeToggle").checked = settings.charge === true;
        const vibrateToggle = $("#vibrateToggle");
        const messageToggle = $("#messageToggle");
        const logToggle = $("#logToggle");
        const autoCleanToggle = $("#autoCleanToggle");
        const cleanSize = $("#cleanSize");

        if (vibrateToggle) vibrateToggle.checked = settings.vibrate !== false;
        if (messageToggle) messageToggle.checked = settings.message !== false;
        if (logToggle) logToggle.checked = settings.log !== false;
        if (autoCleanToggle) autoCleanToggle.checked = settings.autoClean !== false;
        if (cleanSize) cleanSize.value = String(settings.cleanSize ?? DEFAULT_SETTINGS.cleanSize);

        updateDependentFields();
    }

    async function saveSettings() {
        if (settingsSaving || settingsBaseline === null) return;
        const submitted = readSettingsForm();
        const settings = { ...submitted, cleanSize: Number(submitted.cleanSize) };
        const charge = settings.charge ? "1" : "0";
        const writeLog = settings.log ? "1" : "0";
        const vibrate = settings.vibrate ? "1" : "0";
        const message = settings.message ? "1" : "0";
        const maxSize =
            settings.log && settings.autoClean
                ? submitted.cleanSize
                : "0";

        settingsSaving = true;
        settingsSaveError = "";
        clearSaveHighlight();
        updateSettingsBanner();

        try {
            if (!/^\d{1,10}$/.test(maxSize) || Number(maxSize) > 2147483647) {
                settingsSaveError = "日志阈值无效，请检查后保存";
                return;
            }
            if (!hasRoot()) {
                if (!safeStorage.set(SETTINGS_KEY, JSON.stringify(settings))) {
                    settingsSaveError = "设置保存失败，请重试";
                    return;
                }
                settingsBaseline = submitted;
                settingsSucceeded = true;
                haptic(10);
                showToast("设置已保存（本地预览）");
                return;
            }

            const r = await execShell(`sh '${CONFIG_HELPER}' save ${writeLog} ${maxSize} ${vibrate} ${message} ${charge}`, 5000);
            if (r.code !== 0) {
                const saved = r.err === "timeout" && await readStoredSettings();
                if (!saved || saved.charge !== settings.charge || saved.log !== settings.log ||
                    saved.vibrate !== settings.vibrate || saved.message !== settings.message || saved.cleanSize !== Number(maxSize)) {
                    settingsSaveError = "设置保存未确认，请重试";
                    return;
                }
            }
            // 只把本次提交作为已保存基线。等待期间的新修改继续显示未保存提示。
            settingsBaseline = submitted;
            settingsSucceeded = true;
            haptic(10);
            showToast("设置已保存");
        } catch (error) {
            console.error("保存设置失败", error);
            settingsSaveError = "设置保存失败，请重试";
        } finally {
            settingsSaving = false;
            updateSettingsBanner();
        }
    }

    async function initSettings(startup) {
        // 先绑定事件（不依赖远程数据），避免 await 期间用户操作无响应。
        ["chargeToggle", "vibrateToggle", "messageToggle", "logToggle", "autoCleanToggle", "cleanSize"].forEach(id => {
            const onEdit = () => {
                updateDependentFields();
                settingsSaveError = "";
                updateSettingsBanner();
            };
            $("#" + id).addEventListener("input", onEdit);
            $("#" + id).addEventListener("change", onEdit);
        });
        $("#settingsSaveLink").addEventListener("click", goToSettingsSave);

        $$(".row-link").forEach((row) => {
            row.addEventListener("click", () => {
                const action = row.dataset.action;
                haptic(6);

                // 包名列表：进入子页面，其余保持占位提示。
                if (action === "packages") {
                    switchPage("packages", { recordHistory: true });
                    return;
                }
                showToast("配置文件编辑将在后端接入后开放");
            });
        });

        const saveButton = $("#saveSettings");
        if (saveButton) {
            saveButton.addEventListener("click", saveSettings);
        }

        // 首次读取失败时不允许用默认值覆盖已安装的配置。
        const settings = await readStoredSettings(startup);
        if (!settings) {
            $("#settingsHint").textContent = "无法读取有效配置，已暂停保存。请重新打开 WebUI。";
            return;
        }
        applySettings(settings);
        settingsBaseline = readSettingsForm();
        updateSettingsBanner();
    }

    /* ==================== 包名列表子页面 ==================== */
    // 合法包名：字母 / 数字 / 下划线，用点分段，不得以点开头结尾或连续出现。
    const PACKAGE_NAME_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/;

    function syncGameCounts(count) {
        // 同步主页大数字与设置页行数量，保证各页面计数一致。
        const settingsGameCount = $("#settingsGameCount");
        if (settingsGameCount) {
            settingsGameCount.textContent = String(count);
        }
        animateNumber($("#gameCount"), count, { duration: 480 });
    }

    function updatePkgCount(text, { animate = true } = {}) {
        const count = countPackages(text);
        const counter = $("#pkgCount");

        if (counter) {
            if (animate && !REDUCED_MOTION.matches) {
                animateNumber(counter, count, { duration: 420 });
            } else {
                counter.textContent = String(count);
            }
        }
        return count;
    }

    let restartDialogClosing = false;
    let restartDialogCloseTimer = 0;

    const bannerMessages = {
        unsaved: "包名列表有未保存的修改",
        write_failed: "包名写入失败或未确认，未重启服务，草稿已保留",
        saving: "正在写入包名列表…",
        pending: "包名已写入，正在重启服务…",
        success: "服务已重启，新包名已生效",
        failed: "包名已写入，但服务重启未确认",
        service_inactive: "包名已写入，服务尚未确认重启生效"
    };

    function setPkgBanner(state) {
        const banner = $("#pkgBanner");
        if (banner.dataset.state === state) {
            return;
        }
        banner.dataset.state = state;
        $("#pkgBannerLine").textContent = bannerMessages[state] || "";
        $("#pkgDraftLink").hidden = state !== "unsaved";
        $("#pkgRetryLink").hidden = state !== "failed" && state !== "service_inactive";
        banner.hidden = state === "hidden";
        updateBannerStack();
    }

    function openRestartDialog() {
        const dialog = $("#reloadDialog");
        if (!dialog || !dialog.hidden || restartDialogClosing) {
            return;
        }
        reloadDialogReturnFocus = document.activeElement;
        pushPageHistory("restart-dialog");
        dialog.hidden = false;
        document.body.classList.add("dialog-open");
        const cancelButton = $("#reloadCancelBtn");
        if (cancelButton) {
            window.setTimeout(() => cancelButton.focus(), 0);
        }
    }

    function closeRestartDialog({ restoreFocus = true } = {}) {
        const dialog = $("#reloadDialog");
        if (!dialog || dialog.hidden) {
            return;
        }
        dialog.hidden = true;
        if (window.history.state?.[PAGE_STATE_KEY] === "restart-dialog") {
            // 在对应 popstate 到达前拦截重复打开或二次处理；800ms 兜底防宿主不发 popstate。
            window.clearTimeout(restartDialogCloseTimer);
            restartDialogClosing = true;
            restartDialogCloseTimer = window.setTimeout(() => {
                restartDialogClosing = false;
                restartDialogCloseTimer = 0;
            }, 800);
            window.history.back();
        }
        document.body.classList.remove("dialog-open");
        if (restoreFocus && reloadDialogReturnFocus && typeof reloadDialogReturnFocus.focus === "function") {
            reloadDialogReturnFocus.focus();
        }
        reloadDialogReturnFocus = null;
    }

    function initPackages(startup) {
        const editor = $("#pkgEditor");
        if (!editor) {
            return;
        }

        const saveButton = $("#pkgSaveBtn");
        const reloadButton = $("#pkgReloadBtn");
        const addButton = $("#pkgAddBtn");
        let savedText = null;
        let draft = safeStorage.get(PACKAGE_DRAFT_KEY);
        let savingText = null;
        let writeFailed = false;
        let restartState = "hidden";
        let restartTrack = null;
        let restartTimer = 0;
        let restartRestored = false;

        function updateActionState() {
            const busy = savingText !== null || restartState === "pending";
            saveButton.disabled = busy || savedText === null;
            reloadButton.disabled = busy;
        }

        const updateBanner = () => {
            // 写入失败与进行中的服务状态优先反馈；其余情况及时露出未保存草稿。
            if (savingText !== null) {
                setPkgBanner("saving");
            } else if (writeFailed) {
                setPkgBanner("write_failed");
            } else if (restartState === "pending" || restartState === "failed" ||
                restartState === "service_inactive") {
                setPkgBanner(restartState);
            } else if (draft !== null) {
                setPkgBanner("unsaved");
            } else {
                setPkgBanner(restartState);
            }
        };

        const syncDraft = () => {
            const next = editor.value === savedText ? null : editor.value;
            if (next !== draft) {
                draft = next;
                if (!safeStorage.set(PACKAGE_DRAFT_KEY, draft)) {
                    showToast("无法保存草稿，退出前请先保存包名列表");
                }
            }
            updateBanner();
        };

        const onListChange = () => {
            // 用户开始修改草稿后收起上一次写入失败提示，避免遮挡当前编辑状态。
            writeFailed = false;
            updatePkgCount(editor.value);
            syncDraft();
        };

        // 追踪重启准备阶段取得的明确基线实例，只凭真实守护 + 主进程 PID/starttime 确认成功。
        function trackRestart(state, track = {}) {
            window.clearTimeout(restartTimer);
            restartTimer = 0;
            restartState = state;
            if (state === "pending" || state === "failed" || state === "service_inactive") {
                restartTrack = {
                    baseline: track.baseline ?? null,
                    deadline: state === "pending" ? (track.deadline || 0) : 0,
                    checking: false
                };
                safeStorage.set(PACKAGE_RESTART_KEY, JSON.stringify({
                    state,
                    baseline: restartTrack.baseline,
                    deadline: restartTrack.deadline
                }));
            } else {
                restartTrack = null;
                safeStorage.set(PACKAGE_RESTART_KEY, null);
            }

            if (state === "success" || state === "failed") {
                closeRestartDialog({ restoreFocus: false });
            }
            updateActionState();
            updateBanner();
        }

        async function checkRestart() {
            const current = restartTrack;
            if (!current || current.checking || document.hidden) {
                return;
            }
            if (restartState !== "pending" && restartState !== "failed" &&
                restartState !== "service_inactive") {
                return;
            }
            if (typeof current.baseline !== "string" || !RESTART_TOKEN_RE.test(current.baseline)) {
                return;
            }

            window.clearTimeout(restartTimer);
            restartTimer = 0;
            current.checking = true;
            let result = null;
            try {
                result = await packageStore.status(current.baseline);
            } catch (error) {
                console.warn("查询主进程重启状态失败", error);
            }
            if (current !== restartTrack) {
                return;
            }
            current.checking = false;

            if (result?.state === "running" &&
                (current.baseline === "none" || result.token !== current.baseline)) {
                trackRestart("success");
                showToast(draft !== null
                    ? "服务已重启；当前仍有未保存修改"
                    : "服务已重启，新包名已生效");
                return;
            }

            if (restartState === "pending") {
                if (Date.now() < current.deadline) {
                    if (!document.hidden) {
                        restartTimer = window.setTimeout(checkRestart, 1000);
                    }
                } else {
                    trackRestart("failed", current);
                    showToast("包名已写入，但服务重启未确认");
                }
            } else if (!document.hidden) {
                // 失败或守护未运行状态低速复核：守护与新实例稍后恢复时自动清掉过期提示。
                restartTimer = window.setTimeout(checkRestart, 5000);
            }
        }

        async function runRestart() {
            window.clearTimeout(restartTimer);
            restartState = "pending";
            restartTrack = null;
            updateActionState();
            updateBanner();

            // 第一步只读获取基线；准备失败时主进程未被主动终止，进入可手动重试的失败提示。
            let prepared;
            try {
                prepared = await packageStore.prepareRestart();
            } catch (error) {
                console.warn("读取重启基线失败", error);
                trackRestart("failed", { baseline: null });
                showToast("包名已写入，但重启请求未发出或未确认");
                return "failed";
            }

            if (prepared.state === "service_inactive") {
                trackRestart("service_inactive", { baseline: prepared.baseline });
                showToast("包名已写入；守护服务未运行，重启服务或手机后生效");
                return "service_inactive";
            }

            // 拿到明确基线后先持久化，即使随后的停止 RPC 超时或 WebUI 退出，也能精确复核。
            const baseline = prepared.baseline;
            trackRestart("pending", {
                baseline,
                deadline: Date.now() + RESTART_TIMEOUT
            });
            try {
                const result = await packageStore.restart(baseline);
                if (result.state === "service_inactive") {
                    trackRestart("service_inactive", { baseline });
                    showToast("包名已写入；守护服务未运行，重启服务或手机后生效");
                    return "service_inactive";
                }
            } catch (error) {
                console.warn("请求停止主进程失败", error);
                trackRestart("failed", { baseline });
                showToast("包名已写入，但服务重启未确认");
            }
            void checkRestart();
            return restartState;
        }

        function restoreRestartRecord() {
            if (restartRestored) {
                return;
            }
            restartRestored = true;
            const raw = safeStorage.get(PACKAGE_RESTART_KEY);
            if (raw === null) {
                return;
            }
            let record = null;
            try {
                record = JSON.parse(raw);
            } catch (error) {
                record = null;
            }
            const validPending = record?.state === "pending" &&
                typeof record.baseline === "string" && RESTART_TOKEN_RE.test(record.baseline) &&
                typeof record.deadline === "number" && Number.isFinite(record.deadline);
            const validBaselineOrNull = record.baseline === null ||
                (typeof record.baseline === "string" && RESTART_TOKEN_RE.test(record.baseline));
            const validFailed = record?.state === "failed" && validBaselineOrNull;
            const validInactive = record?.state === "service_inactive" && validBaselineOrNull;
            if (!validPending && !validFailed && !validInactive) {
                // 同时清理旧版纯时间戳键值，避免误判。
                safeStorage.set(PACKAGE_RESTART_KEY, null);
                return;
            }
            trackRestart(record.state, {
                baseline: record.baseline,
                deadline: record.deadline
            });
            void checkRestart();
        }

        const quickAdd = () => {
            const input = $("#pkgQuickInput");
            if (!input) {
                return;
            }

            const name = input.value.trim();
            if (!name) {
                showToast("请输入包名");
                input.focus();
                return;
            }
            if (!PACKAGE_NAME_RE.test(name)) {
                showToast("包名格式不正确，例如 com.xxx.game");
                input.focus();
                return;
            }

            const exists = editor.value.split("\n").some((line) => line.trim() === name);
            if (exists) {
                showToast("该包名已在列表中");
                return;
            }

            const trimmedValue = editor.value.replace(/\s+$/, "");
            editor.value = trimmedValue ? `${trimmedValue}\n${name}` : name;
            input.value = "";
            onListChange();
            haptic(6);
            showToast(`已添加 ${name}`);
            editor.scrollTop = editor.scrollHeight;
        };

        const savePackages = async () => {
            if (savingText !== null || restartState === "pending" || editor.readOnly) {
                return;
            }
            if (editor.value === savedText) {
                showToast("未发生改动");
                return;
            }

            const text = editor.value;
            savingText = text;
            writeFailed = false;
            updateActionState();
            updateBanner();
            try {
                const result = await packageStore.save(text);
                savedText = text;
                savingText = null;
                writeFailed = false;
                syncDraft();
                syncGameCounts(countPackages(text));
                haptic(10);
                if (result.state === "preview") {
                    showToast("已保存（本地预览）");
                } else {
                    await runRestart();
                }
            } catch (error) {
                console.error("保存包名列表失败", error);
                writeFailed = true;
                if (error.message === "stopping") {
                    showToast("模块正在停止或卸载，未重启服务，草稿已保留");
                } else if (error.message === "verify_failed") {
                    showToast("文件被其他修改覆盖，未重启服务；草稿已保留，请核对");
                } else {
                    showToast("保存失败或未确认，未重启服务，草稿已保留");
                }
            } finally {
                savingText = null;
                updateActionState();
                syncDraft();
            }
        };

        // 首次打开恢复草稿，手动重新读取成功才放弃草稿。手动重新读取不会替代服务重启。
        const loadPackages = async (initial = false, firstRead = null) => {
            if (!initial && (savingText !== null || restartState === "pending")) {
                return;
            }
            saveButton.disabled = reloadButton.disabled = true;
            editor.readOnly = addButton.disabled = true;
            try {
                const text = firstRead
                    ? (await firstRead).files[GAMES_FILE]
                    : (await packageStore.fetchPackages()).text;
                if (text == null) throw new Error("read_failed");
                writeFailed = false;
                const restoreDraft = savedText === null && draft !== null;
                savedText = text.replace(/\r\n?/g, "\n");
                editor.value = restoreDraft ? draft : savedText;
                syncDraft();
                updatePkgCount(editor.value, { animate: !initial });
                if (!firstRead) syncGameCounts(countPackages(savedText));
                if (!restartRestored) {
                    restoreRestartRecord();
                }
                if (!initial) {
                    haptic(6);
                    showToast(restoreDraft ? "已恢复未保存的草稿" : "已重新读取文件（未重启服务）");
                }
            } catch (error) {
                console.error("读取包名列表失败", error);
                showToast("包名列表读取失败，请重新读取");
            } finally {
                editor.readOnly = addButton.disabled = savedText === null;
                updateActionState();
            }
        };

        const retryRestart = async () => {
            if ((restartState !== "failed" && restartState !== "service_inactive") ||
                savingText !== null) {
                return;
            }
            closeRestartDialog({ restoreFocus: false });
            // 只终止当前主进程并等待守护重启，不重写 packages.txt。
            await runRestart();
        };

        addButton.addEventListener("click", quickAdd);
        $("#pkgQuickInput")?.addEventListener("keydown", (event) => {
            if (event.key === "Enter" && !editor.readOnly) {
                event.preventDefault();
                quickAdd();
            }
        });
        saveButton.addEventListener("click", savePackages);
        reloadButton.addEventListener("click", () => loadPackages());

        $("#pkgDraftLink").addEventListener("click", () => {
            switchPage("packages", { recordHistory: true });
        });

        $("#pkgRetryLink")?.addEventListener("click", () => {
            if (restartState !== "failed" && restartState !== "service_inactive") {
                return;
            }
            haptic(6);
            openRestartDialog();
        });
        $("#reloadCancelBtn")?.addEventListener("click", () => closeRestartDialog());
        $("#reloadConfirmBtn")?.addEventListener("click", retryRestart);
        $("#reloadDialog")?.addEventListener("click", (event) => {
            if (event.target === event.currentTarget) {
                closeRestartDialog();
            }
        });
        document.addEventListener("keydown", (event) => {
            const dialog = $("#reloadDialog");
            if (!dialog || dialog.hidden) {
                return;
            }
            if (event.key === "Escape") {
                event.preventDefault();
                closeRestartDialog();
                return;
            }
            if (event.key !== "Tab") {
                return;
            }
            const focusable = $$("button:not(:disabled)", dialog);
            if (!focusable.length) {
                return;
            }
            const first = focusable[0];
            const last = focusable[focusable.length - 1];
            if (event.shiftKey && document.activeElement === first) {
                event.preventDefault();
                last.focus();
            } else if (!event.shiftKey && document.activeElement === last) {
                event.preventDefault();
                first.focus();
            }
        });

        editor.addEventListener("input", onListChange);

        // 草稿随编辑保存，侧滑和页内返回都可直接回到设置页。
        const backToSettings = () => {
            haptic(5);
            const state = window.history.state;
            if (state && state[PAGE_STATE_KEY] === "packages") {
                window.history.back();
            } else {
                switchPage("settings");
            }
        };

        $("#pkgBackBtn")?.addEventListener("click", backToSettings);

        window.addEventListener("popstate", (event) => {
            if (restartDialogClosing) {
                // 消费主动回退对应的 popstate，但仍继续执行底部页面/历史一致性校正。
                restartDialogClosing = false;
                window.clearTimeout(restartDialogCloseTimer);
                restartDialogCloseTimer = 0;
            } else if (!$("#reloadDialog").hidden) {
                closeRestartDialog();
                return;
            }
            if ($("#page-packages").classList.contains("is-active") && event.state?.[PAGE_STATE_KEY] !== "packages") {
                switchPage("settings", { feedback: false });
            }
        });

        if (draft !== null) {
            editor.value = draft;
            updatePkgCount(draft, { animate: false });
        }
        updateBanner();
        loadPackages(true, startup);
        document.addEventListener("visibilitychange", checkRestart);
    }

    /* ==================== 初始化 ==================== */
    function init() {
        const params = new URLSearchParams(window.location.search);

        const staticMode = document.documentElement.classList.contains("no-motion")
            || params.has("static");

        initTheme();
        // 支持 ?theme=light / dark / auto 直接预览主题，不写入本地偏好。
        const themeOverride = params.get("theme");
        if (themeOverride === "light" || themeOverride === "dark" || themeOverride === "auto") {
            paintTheme(themeOverride);
        }

        initNavigation();
        initRipples();
        // 三处共用首屏请求，后续刷新、手动重读及保存后的核对始终读取新数据。
        const startup = hasRoot() ? readSnapshotFiles({ initial: true, includeSettings: true }) : null;
        initSettings(startup);
        initFeedback();
        initPackages(startup);

        const refreshButton = $("#refreshBtn");
        if (refreshButton) {
            refreshButton.addEventListener("click", () => refreshData({ initial: false }));
        }

        // 首屏立即渲染，随后进入自动刷新流程。
        refreshData({ initial: true, startup });

        // 自动刷新（?static=1 时关闭，与静态预览语义一致）。
        document.documentElement.classList.toggle("page-hidden", document.hidden);
        if (!staticMode) {
            startAutoRefresh();
            document.addEventListener("visibilitychange", () => {
                document.documentElement.classList.toggle("page-hidden", document.hidden);
                if (document.hidden) {
                    stopAutoRefresh();
                } else {
                    startAutoRefresh();
                }
            });
        }

        // 支持 ?page=settings / ?page=about / ?page=packages 直接打开指定页面。
        const requestedPage = params.get("page");
        if (requestedPage && $(`#page-${requestedPage}`)) {
            switchPage(requestedPage, {
                feedback: false,
                recordHistory: requestedPage === "packages"
            });
        }

        // 便于后续接入后端时复用。
        window.ChenxiUI = {
            refresh: () => refreshData({ initial: false }),
            switchPage,
            setMode(modeId) {
                const preset = MODE_PRESETS[modeId];
                if (!preset) {
                    return;
                }
                const snapshot = errorSnapshot();
                snapshot.mode = { ...preset };
                renderSnapshot(snapshot);
            },
            dataSource
        };
    }

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", init, { once: true });
    } else {
        init();
    }
})();
