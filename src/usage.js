/* ===========================================================================
   Aurora usage dashboard — 30-day history chart, threshold alerts, per-server
   breakdown and a depletion forecast, fed by Rebecca's `usage_url` endpoint.

   Resilient by design: accepts JSON or an HTML page embedding JSON, caches the
   last good payload for offline visits (flagged stale), and auto-refreshes
   every 5 minutes while the tab is visible.
   =========================================================================== */

import { num, fmtBytes, fmtBytesStr, escapeHtml, escapeAttr } from "./format.js";
import { locNum, locPct, fmtDayMonth, fmtClock, fmtDaysUnit, fmtHoursUnit } from "./i18n.js";
import { $, $$, setHidden } from "./ui.js";
import { storeGet, storeSet } from "./store.js";
import {
    DAY_MS,
    HOUR_MS,
    dateOf,
    usageValOf,
    trimPreCreationZeros,
    trimCycleZeros,
    computeEffectiveDays,
    computeServiceForecast,
    calendarDaysBetween,
} from "./lifecycle.js";

export { dateOf, usageValOf, trimPreCreationZeros };

/** Classify a usage percentage & account state into the alert banner tier (pure, unit-tested). */
export function resolveUsageAlert(usedTraffic, dataLimit, state = "active") {
    const limit = num(dataLimit);
    if (!(limit > 0)) return null;
    const used = Math.max(0, num(usedTraffic));
    const usedPct = used >= limit ? 100 : Math.min(99, Math.round((used / limit) * 100));
    if (usedPct >= 100 || used >= limit || state === "limited") {
        return { key: "usage_alert_100", pct: 100, tone: "error", icon: "ph-warning" };
    }
    if (usedPct >= 90) {
        return { key: "usage_alert_90", pct: usedPct, tone: "error", icon: "ph-warning-circle" };
    }
    if (usedPct >= 80) {
        return { key: "usage_alert_80", pct: usedPct, tone: "warning", icon: "ph-gauge" };
    }
    if (usedPct > 50) {
        return { key: "usage_alert_50_over", pct: usedPct, tone: "info", icon: "ph-info" };
    }
    if (usedPct === 50) {
        return { key: "usage_alert_50", pct: 50, tone: "info", icon: "ph-info" };
    }
    return null;
}

const CACHE_KEY = "aurora_usage";
const REFRESH_MS = 5 * 60 * 1000;

/* ------------------------------------------------------------- parsing */

function pickUsageArray(data) {
    if (Array.isArray(data)) return data;
    if (data && typeof data === "object") return data.usages || data.history || data.data || null;
    return null;
}

/** Hourly rows out of Rebecca's `hourly_usages[]`; null when absent. */
function pickHourlyUsage(data) {
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    const arr = data.hourly_usages || data.hourly || null;
    return Array.isArray(arr) && arr.length ? arr : null;
}

/** Per-server rows out of Rebecca's `node_usages[]`; null when absent. */
function pickNodeUsage(data) {
    if (!data || typeof data !== "object" || Array.isArray(data)) return null;
    const arr = data.node_usages || data.nodes || null;
    if (!Array.isArray(arr) || !arr.length) return null;
    const rows = arr
        .map((n) => ({
            name: String((n && (n.node_name || n.name)) || "").trim() || "—",
            value: num(n && n.uplink) + num(n && n.downlink) || num(n && n.used_traffic) || num(n && n.value),
        }))
        .filter((n) => n.value > 0);
    return rows.length ? rows : null;
}

/**
 * The usage endpoint may answer with an HTML panel page instead of JSON —
 * scrape an embedded <script type="application/json"> block (or a
 * `window.__USAGE__ = {…}` assignment) before giving up.
 */
function parseUsageFromHtml(html) {
    const re = /<script[^>]*type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/gi;
    let m;
    while ((m = re.exec(html))) {
        try {
            const parsed = JSON.parse(m[1].trim());
            const arr = pickUsageArray(parsed);
            if (arr && arr.length) return { arr, parsed };
        } catch (_) { /* keep scanning */ }
    }
    const assign = html.match(/(?:__USAGE__|usageHistory|usage)\s*=\s*(\[[\s\S]*?\]|\{[\s\S]*?\})\s*[;\n]/i);
    if (assign) {
        try {
            const parsed = JSON.parse(assign[1]);
            const arr = pickUsageArray(parsed);
            if (arr && arr.length) return { arr, parsed };
        } catch (_) { /* fall through */ }
    }
    return null;
}

/* --------------------------------------------------------------- module */

function buildUsageUrl(baseUrl, startIso, endIso) {
    try {
        const u = new URL(baseUrl, location.href);
        if (startIso) u.searchParams.set("start", startIso);
        if (endIso) u.searchParams.set("end", endIso);
        else u.searchParams.delete("end");
        return u.origin === location.origin ? (u.pathname + u.search) : u.toString();
    } catch (_) {
        const clean = String(baseUrl || "").split("?")[0];
        const qs = [];
        if (startIso) qs.push(`start=${encodeURIComponent(startIso)}`);
        if (endIso) qs.push(`end=${encodeURIComponent(endIso)}`);
        return qs.length ? `${clean}?${qs.join("&")}` : clean;
    }
}

function utcDayBounds(dateObj) {
    const y = dateObj.getUTCFullYear();
    const m = String(dateObj.getUTCMonth() + 1).padStart(2, "0");
    const d = String(dateObj.getUTCDate()).padStart(2, "0");
    return {
        start: `${y}-${m}-${d}T00:00:00Z`,
        end: `${y}-${m}-${d}T23:59:59Z`,
    };
}

function fillTemplate(tpl, vars) {
    return String(tpl || "").replace(/\{(\w+)\}/g, (_, k) => (vars[k] != null ? vars[k] : ""));
}

/**
 * Mount the usage dashboard. `deps`:
 *   ctx    — parsed data island (usageUrl, dataLimit*, usedTraffic, expire*)
 *   state  — derived account state
 *   t(key), lang() — i18n accessors
 * Returns { start, rerender }.
 */
export function mountUsage(deps) {
    const { ctx, t, lang } = deps;
    const getState = () => (typeof deps.state === "function" ? deps.state() : (deps.state || "active"));
    // Scope the offline cache per user — several accounts can share one origin.
    const cacheKey = `${CACHE_KEY}:${ctx.username || ""}`;

    let history = null;     // array of daily rows, or null = nothing to show
    let hourly = null;      // array of hourly rows (last 24h), or null
    let nodes = null;       // per-server rows, or null
    let updatedAt = 0;      // epoch ms of the data shown
    let stale = false;      // true when showing a cached copy
    let rangeDays = 30;     // 1 (24H) / 7 / 30 / 90 — the user-toggleable chart window
    let chartHideTimer = 0;
    let lastChartWidth = 0;

    async function fetchRollingHourly(baseUrl) {
        try {
            const nowMs = Date.now();
            const now = new Date(nowMs);
            const days = [utcDayBounds(now)];
            if (now.getUTCHours() < 23) {
                days.unshift(utcDayBounds(new Date(nowMs - DAY_MS)));
            }
            const results = await Promise.allSettled(
                days.map(async (b) => {
                    const r = await fetch(buildUsageUrl(baseUrl, b.start, b.end), {
                        cache: "no-store",
                        credentials: "same-origin",
                        headers: { Accept: "application/json" },
                    });
                    if (!r.ok) return null;
                    return r.json();
                })
            );
            const byTs = new Map();
            for (const res of results) {
                if (res.status !== "fulfilled" || !res.value) continue;
                const rows = pickHourlyUsage(res.value);
                if (!rows) continue;
                for (const row of rows) {
                    const ts = dateOf(row).getTime();
                    if (isNaN(ts) || ts > nowMs) continue;
                    byTs.set(ts, row);
                }
            }
            if (!byTs.size) return null;
            return [...byTs.entries()]
                .sort((a, b) => a[0] - b[0])
                .map((e) => e[1])
                .slice(-24);
        } catch (_) {
            return null;
        }
    }

    function notifyData() {
        if (typeof deps.onData === "function") {
            try {
                deps.onData({ daily: history, hourly });
            } catch (_) {}
        }
    }

    async function load() {
        if (!ctx.usageUrl) return;
        try {
            // Request 90 days of history so the 90D range tab is populated (Rebecca defaults to 30 days).
            const startIso = new Date(Date.now() - 90 * 86400 * 1000).toISOString();
            const withStart = (baseUrl) => {
                const sep = baseUrl.includes("?") ? "&" : "?";
                return /[?&]start=/i.test(baseUrl)
                    ? baseUrl
                    : `${baseUrl}${sep}start=${encodeURIComponent(startIso)}`;
            };
            const primaryBase = ctx.usageUrl;
            const primaryUrl = withStart(primaryBase);
            let candidates = [{ base: primaryBase, url: primaryUrl }];
            try {
                if (/^https?:$/i.test(location.protocol) && new URL(primaryUrl, location.href).origin !== location.origin) {
                    const localUsage = (location.origin + location.pathname).replace(/\/+$/, "") + "/usage";
                    candidates = [
                        { base: localUsage, url: withStart(localUsage) },
                        { base: primaryBase, url: primaryUrl },
                    ];
                }
            } catch (_) {}

            let res = null;
            let workingBase = primaryBase;
            for (const cand of candidates) {
                try {
                    const attempt = await fetch(cand.url, {
                        cache: "no-store",
                        credentials: "same-origin",
                        headers: { Accept: "application/json" },
                    });
                    if (attempt.ok) {
                        res = attempt;
                        workingBase = cand.base;
                        break;
                    }
                } catch (_) {}
            }
            if (!res) throw new Error("usage fetch failed");
            if (typeof deps.onWorkingUrl === "function") {
                try { deps.onWorkingUrl(workingBase); } catch (_) {}
            }
            const ctype = (res.headers.get("content-type") || "").toLowerCase();
            const body = await res.text();
            let arr = null;
            let parsed = null;
            let isJsonResponse = false;
            if (ctype.includes("application/json") || /^\s*[[{]/.test(body)) {
                try {
                    parsed = JSON.parse(body);
                    arr = pickUsageArray(parsed);
                    isJsonResponse = parsed != null;
                } catch (_) {
                    const scraped = parseUsageFromHtml(body);
                    if (scraped) ({ arr, parsed } = scraped);
                }
            } else {
                const scraped = parseUsageFromHtml(body);
                if (scraped) ({ arr, parsed } = scraped);
            }
            if (arr) {
                history = arr;
                let hRows = pickHourlyUsage(parsed);
                // Rebecca 1.8.0 only emits `hourly_usages` when `start` & `end` share the same UTC date.
                if (!hRows && isJsonResponse) {
                    hRows = await fetchRollingHourly(workingBase);
                }
                hourly = hRows;
                nodes = pickNodeUsage(parsed);
                updatedAt = Date.now();
                stale = false;
                storeSet(cacheKey, JSON.stringify({ ts: updatedAt, data: arr, hourly, nodes }), { noCookie: true });
                notifyData();
                return;
            }
            history = [];
            notifyData();
        } catch (_) {
            // Network/parse failure → fall back to the last cached payload.
            try {
                const cached = JSON.parse(storeGet(cacheKey));
                if (cached && Array.isArray(cached.data)) {
                    history = cached.data;
                    hourly = Array.isArray(cached.hourly) ? cached.hourly : null;
                    nodes = cached.nodes || null;
                    updatedAt = cached.ts || 0;
                    stale = true;
                    notifyData();
                }
            } catch (_) { /* no cache — stay hidden */ }
        }
    }

    function render() {
        const card = $("#usage-card");
        if (history == null) {
            setHidden(card, true);
            return;
        }
        setHidden(card, false);

        renderRangePills();
        renderChart();
        renderForecast();
        renderAlert();
        renderNodes();
        renderUpdated();
    }

    function renderRangePills() {
        const has24h = Boolean(hourly && hourly.length > 0);
        const btn24h = $("#usage-range-24h");
        if (btn24h) setHidden(btn24h, !has24h);
        if (rangeDays === 1 && !has24h) rangeDays = 30;

        $$("#usage-range .range-pill").forEach((btn) => {
            const days = num(btn.getAttribute("data-range"));
            const active = days === rangeDays;
            btn.classList.toggle("active", active);
            btn.setAttribute("aria-selected", String(active));
        });
    }

    function wireRangePills() {
        $$("#usage-range .range-pill").forEach((btn) => {
            btn.addEventListener("click", () => {
                const next = num(btn.getAttribute("data-range")) || 30;
                if (next === rangeDays) return;
                rangeDays = next;
                render();
            });
        });
    }

    function renderSummary(rows, isHourly) {
        const box = $("#usage-summary");
        if (!box) return;
        const totalBytes = rows.reduce((s, r) => s + usageValOf(r), 0);
        if (totalBytes <= 0 || !rows.length) {
            setHidden(box, true);
            return;
        }
        const activeRows = isHourly ? rows : trimCycleZeros(rows, ctx);
        const avgDenom = isHourly ? Math.max(1, activeRows.length) : computeEffectiveDays(rows, ctx);
        const avgBytes = totalBytes / Math.max(1, avgDenom);
        const peakBytes = Math.max(0, ...rows.map(usageValOf));
        const items = [
            [t("total"), fmtBytesStr(totalBytes, lang())],
        ];
        if (!isHourly && activeRows.length > 1) {
            items.push([t("usage_avg_day"), fmtBytesStr(avgBytes, lang())]);
        }
        if (peakBytes > 0 && activeRows.length > 1) {
            items.push([t("usage_peak_day"), fmtBytesStr(peakBytes, lang())]);
        }
        box.className = `sub-tile grid divide-x divide-base-content/10 rtl:divide-x-reverse rounded-xl py-2.5 text-center sm:py-3 ${
            items.length === 1 ? "grid-cols-1" : items.length === 2 ? "grid-cols-2" : "grid-cols-3"
        }`;
        box.innerHTML = items.map(([label, val]) =>
            `<div class="min-w-0 px-2">` +
            `<p class="truncate text-[11px] font-medium text-base-content/55">${escapeHtml(label)}</p>` +
            `<p class="mt-0.5 truncate text-xs font-semibold tabular-nums text-base-content/90 sm:text-sm">${escapeHtml(val)}</p>` +
            `</div>`
        ).join("");
        setHidden(box, false);
    }

    function topRoundedBarPath(x, y, w, h, bottom) {
        const r = Math.min(3.5, w / 2, h);
        const x2 = x + w;
        return `M${x.toFixed(2)} ${bottom.toFixed(2)}V${(y + r).toFixed(2)}` +
            `Q${x.toFixed(2)} ${y.toFixed(2)} ${(x + r).toFixed(2)} ${y.toFixed(2)}` +
            `H${(x2 - r).toFixed(2)}` +
            `Q${x2.toFixed(2)} ${y.toFixed(2)} ${x2.toFixed(2)} ${(y + r).toFixed(2)}` +
            `V${bottom.toFixed(2)}Z`;
    }

    function renderChart() {
        clearTimeout(chartHideTimer);
        const chart = $("#usage-chart");
        const period = $("#usage-period");
        const isHourly = rangeDays === 1 && hourly && hourly.length > 0;
        const source = isHourly ? hourly : history;
        const hasAnyUsage =
            (Array.isArray(history) && history.some((r) => usageValOf(r) > 0)) ||
            (Array.isArray(hourly) && hourly.some((r) => usageValOf(r) > 0));
        if (!source || !source.length || !hasAnyUsage) {
            chart.innerHTML = `<p class="py-5 text-center text-sm text-base-content/55">${escapeHtml(t("usage_empty"))}</p>`;
            chart.setAttribute("aria-label", t("usage_empty"));
            period.textContent = "";
            setHidden($("#usage-summary"), true);
            return;
        }
        const limitCount = isHourly ? 24 : rangeDays;
        const rows = source.slice().sort((a, b) => {
            const ta = dateOf(a).getTime();
            const tb = dateOf(b).getTime();
            return (isNaN(ta) ? 0 : ta) - (isNaN(tb) ? 0 : tb);
        }).slice(-limitCount);
        const vals = rows.map(usageValOf);
        const peakVal = Math.max(0, ...vals);
        const max = Math.max(1, peakVal);

        const measuredW = chart.clientWidth || 0;
        const W = Math.max(280, Math.round(measuredW || 560));
        lastChartWidth = W;
        const H = 124;
        const topPad = 18;
        const bottomPad = 18;
        const plotBottom = H - bottomPad;
        const plotH = plotBottom - topPad;
        const sidePad = 2;

        const step = (W - sidePad * 2) / rows.length;
        const gap = rows.length > 45 ? 1.5 : rows.length > 20 ? 3 : 6;
        const barW = Math.min(28, Math.max(2.5, Math.min(step * 0.72, step - gap)));

        const guides = [0.25, 0.5, 0.75]
            .map((frac) => {
                const gy = (plotBottom - plotH * frac).toFixed(1);
                return `<line class="usage-gridline" x1="${sidePad}" y1="${gy}" x2="${W - sidePad}" y2="${gy}" />`;
            })
            .join("") +
            `<line class="usage-baseline" x1="${sidePad}" y1="${plotBottom}" x2="${W - sidePad}" y2="${plotBottom}" />`;

        const isRtl = document.documentElement.dir === "rtl";
        let bars = "";
        rows.forEach((r, i) => {
            const v = vals[i];
            const h = Math.max(v > 0 ? 4 : 2, (v / max) * (plotH - 4));
            const slotX = sidePad + i * step;
            const x = slotX + (step - barW) / 2;
            const y = plotBottom - h;
            const cx = slotX + step / 2;
            const d = dateOf(r);
            const f = fmtBytes(v, lang());
            const isPeak = peakVal > 0 && v === peakVal;
            const whenStr = isNaN(d)
                ? ""
                : isHourly
                    ? ` · ${fmtClock(d, lang())}`
                    : ` ${t("usage_on")} ${fmtDayMonth(d, lang())}`;
            const tip = `${locNum(f.value, lang())} ${f.unit}${whenStr}`;
            bars += `<g class="usage-bar-group" tabindex="0" role="graphics-symbol" aria-label="${escapeAttr(tip)}" data-tip="${escapeAttr(tip)}" data-cx="${cx.toFixed(1)}">` +
                `<rect class="usage-bar-hit" x="${slotX.toFixed(2)}" y="${topPad}" width="${step.toFixed(2)}" height="${plotH}" rx="3" />` +
                `<path class="usage-bar-rect${isPeak ? " is-peak" : ""}${v <= 0 ? " is-zero" : ""}" d="${topRoundedBarPath(x, y, barW, h, plotBottom)}" />` +
                `</g>`;
        });

        const first = dateOf(rows[0]);
        const last = dateOf(rows[rows.length - 1]);
        const fmtTick = (d) => (isNaN(d) ? "" : isHourly ? fmtClock(d, lang()) : fmtDayMonth(d, lang()));
        const firstLbl = fmtTick(first);
        const lastLbl = fmtTick(last);
        const peakLbl = peakVal > 0 ? fmtBytesStr(peakVal, lang()) : "";

        const leftAnchor = isRtl ? "end" : "start";
        const rightAnchor = isRtl ? "start" : "end";
        let labels = "";
        if (peakLbl) {
            const px = isRtl ? sidePad + 2 : W - sidePad - 2;
            const anchor = isRtl ? leftAnchor : rightAnchor;
            labels += `<text class="usage-axis-label usage-axis-peak" x="${px}" y="10" text-anchor="${anchor}">${escapeHtml(peakLbl)}</text>`;
        }
        if (firstLbl && lastLbl) {
            labels += `<text class="usage-axis-label" x="${sidePad + 2}" y="${H - 4}" text-anchor="${leftAnchor}">${escapeHtml(firstLbl)}</text>`;
            if (rows.length > 1) {
                labels += `<text class="usage-axis-label" x="${W - sidePad - 2}" y="${H - 4}" text-anchor="${rightAnchor}">${escapeHtml(lastLbl)}</text>`;
            }
        }

        chart.innerHTML =
            `<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet" focusable="false" class="usage-svg">${guides}${bars}${labels}</svg>`;

        const total = fmtBytes(rows.reduce((s, r) => s + usageValOf(r), 0), lang());
        const spanUnit = isHourly ? fmtHoursUnit(rows.length, lang()) : fmtDaysUnit(rows.length, lang());
        chart.setAttribute("aria-label",
            `${t("usage_history")} — ${locNum(rows.length, lang())} ${spanUnit}, ${t("total")} ${locNum(total.value, lang())} ${total.unit}`);

        period.textContent = (firstLbl && lastLbl) ? `${firstLbl} – ${lastLbl}` : "";

        renderSummary(rows, isHourly);
        wireChartInteract(chart, W);
    }

    /**
     * Unified glass readout tooltip for usage bars — instant hover on desktop,
     * tap-to-reveal on touch, and keyboard focus support.
     */
    function wireChartInteract(chart, viewW) {
        const svg = chart.querySelector("svg.usage-svg");
        if (!svg) return;
        let bubble = null;
        let activeGroup = null;
        let lastPointerTs = 0;

        const ensureBubble = () => {
            if (bubble) return bubble;
            bubble = document.createElement("div");
            bubble.className = "usage-readout";
            bubble.setAttribute("role", "status");
            bubble.setAttribute("aria-live", "polite");
            bubble.hidden = true;
            chart.appendChild(bubble);
            return bubble;
        };

        const hide = () => {
            if (activeGroup) {
                activeGroup.classList.remove("is-active");
                activeGroup = null;
            }
            svg.classList.remove("is-reading");
            if (bubble) bubble.hidden = true;
        };

        const showFor = (group, autoHideMs = 0) => {
            const tip = group && group.getAttribute("data-tip");
            if (!tip) return;
            if (activeGroup && activeGroup !== group) activeGroup.classList.remove("is-active");
            activeGroup = group;
            group.classList.add("is-active");
            svg.classList.add("is-reading");

            const b = ensureBubble();
            b.textContent = tip;
            b.hidden = false;
            const cw = chart.clientWidth || viewW || 1;
            const bw = b.offsetWidth || 0;
            const cxSvg = parseFloat(group.getAttribute("data-cx") || "0");
            const cxPx = (cxSvg / (viewW || 1)) * cw;
            const left = Math.max(0, Math.min(cw - bw, cxPx - bw / 2));
            b.style.left = `${left}px`;
            b.style.top = "-6px";

            clearTimeout(chartHideTimer);
            if (autoHideMs > 0) {
                chartHideTimer = setTimeout(hide, autoHideMs);
            }
        };

        svg.addEventListener("pointermove", (e) => {
            if (e.pointerType !== "mouse") return;
            const g = e.target.closest(".usage-bar-group");
            if (g) showFor(g, 0);
            else hide();
        });
        svg.addEventListener("pointerleave", () => {
            clearTimeout(chartHideTimer);
            hide();
        });
        svg.addEventListener("pointerdown", (e) => {
            lastPointerTs = Date.now();
            if (e.pointerType === "mouse") return;
            const g = e.target.closest(".usage-bar-group");
            if (g) {
                if (g === activeGroup && bubble && !bubble.hidden) {
                    clearTimeout(chartHideTimer);
                    hide();
                    return;
                }
                showFor(g, 2800);
            } else {
                clearTimeout(chartHideTimer);
                hide();
            }
        });
        svg.addEventListener("focusin", (e) => {
            if (Date.now() - lastPointerTs < 400) return;
            const g = e.target.closest(".usage-bar-group");
            if (g) showFor(g, 0);
        });
        svg.addEventListener("focusout", (e) => {
            if (!svg.contains(e.relatedTarget)) hide();
        });
    }

    function fmtRateStr(bytesPerDay, lg) {
        const s = fmtBytesStr(bytesPerDay, lg);
        return lg === "fa" ? `${s} ${t("per_day")}` : `${s}${t("per_day")}`;
    }

    function fmtTargetDateSpan(targetDate, nowMs, lg) {
        const diffMs = Math.max(0, targetDate.getTime() - nowMs);
        if (diffMs < HOUR_MS) {
            return {
                date: `${t("today")} ${fmtClock(targetDate, lg)}`,
                span: t("under_hour"),
            };
        }
        if (diffMs < DAY_MS) {
            const hrs = Math.max(1, Math.round(diffMs / HOUR_MS));
            if (hrs < 24) {
                const cal = calendarDaysBetween(nowMs, targetDate);
                const dayPart = cal === 0 ? t("today") : cal === 1 ? t("tomorrow") : fmtDayMonth(targetDate, lg);
                return {
                    date: `${dayPart} ${fmtClock(targetDate, lg)}`,
                    span: `${locNum(hrs, lg)} ${fmtHoursUnit(hrs, lg)}`,
                };
            }
        }
        const calDays = Math.max(1, calendarDaysBetween(nowMs, targetDate));
        return {
            date: fmtDayMonth(targetDate, lg),
            span: `${locNum(calDays, lg)} ${fmtDaysUnit(calDays, lg)}`,
        };
    }

    /** Multi-factor service & quota forecast (burn rate + reset cycle + expiry + next plan). */
    function renderForecast() {
        const box = $("#usage-forecast");
        if (!box) return;
        const nowMs = Date.now();
        const fc = computeServiceForecast(ctx, {
            state: getState(),
            dailyRows: history,
            hourlyRows: hourly,
            nowMs,
        });
        if (!fc) {
            setHidden(box, true);
            return;
        }

        const lg = lang();
        const rateStr = fmtRateStr(fc.rateBytesPerDay, lg);
        let icon = "ph-hourglass-medium";
        let toneCls = "";
        let titleHtml = "";
        const subParts = [];

        if (fc.kind === "reset_imminent") {
            icon = "ph-arrows-clockwise";
            toneCls = "is-safe";
            titleHtml = escapeHtml(t("forecast_reset_imminent"));
            subParts.push(fillTemplate(t("forecast_sub_rate_only"), { rate: rateStr }));
        } else if (fc.kind === "safe_until_reset") {
            icon = "ph-check-circle";
            toneCls = "is-safe";
            const resetDateStr = fmtDayMonth(fc.resetAt, lg);
            titleHtml = fillTemplate(escapeHtml(t("forecast_safe_reset")), {
                date: `<strong class="font-semibold text-base-content">${escapeHtml(resetDateStr)}</strong>`,
            });
            subParts.push(fillTemplate(t("forecast_sub_spare_reset"), {
                rate: rateStr,
                spare: fmtBytesStr(fc.spareBytes, lg),
            }));
            if (fc.expireAt) {
                subParts.push(fillTemplate(t("forecast_sub_expire_note"), {
                    date: fmtDayMonth(fc.expireAt, lg),
                }));
            }
        } else if (fc.kind === "deplete_before_reset") {
            icon = "ph-warning-circle";
            toneCls = fc.tone === "error" ? "is-err" : "is-warn";
            const ds = fmtTargetDateSpan(fc.depleteAt, nowMs, lg);
            titleHtml = fillTemplate(escapeHtml(t("forecast_deplete_before_reset")), {
                date: `<strong class="font-semibold text-base-content">${escapeHtml(ds.date)}</strong>`,
                span: escapeHtml(ds.span),
            });
            subParts.push(fillTemplate(t("forecast_sub_budget_reset"), {
                rate: rateStr,
                budget: fmtRateStr(fc.safeDailyBudget, lg),
                resetDate: fmtDayMonth(fc.resetAt, lg),
            }));
        } else if (fc.kind === "expire_before_deplete") {
            icon = "ph-calendar-blank";
            toneCls = fc.tone === "warning" ? "is-warn" : "is-info";
            const ds = fmtTargetDateSpan(fc.expireAt, nowMs, lg);
            titleHtml = fillTemplate(escapeHtml(t("forecast_expire_date")), {
                date: `<strong class="font-semibold text-base-content">${escapeHtml(ds.date)}</strong>`,
                span: escapeHtml(ds.span),
            });
            subParts.push(fillTemplate(t("forecast_sub_spare_expire"), {
                rate: rateStr,
                spare: fmtBytesStr(fc.spareBytes, lg),
            }));
            if (fc.hasNextPlan) subParts.push(t("forecast_sub_next_plan"));
        } else if (fc.kind === "deplete_at") {
            icon = fc.tone === "error" || fc.tone === "warning" ? "ph-warning-circle" : "ph-hourglass-medium";
            toneCls = fc.tone === "error" ? "is-err" : fc.tone === "warning" ? "is-warn" : "";
            const ds = fmtTargetDateSpan(fc.depleteAt, nowMs, lg);
            titleHtml = fillTemplate(escapeHtml(t("forecast_deplete_date")), {
                date: `<strong class="font-semibold text-base-content">${escapeHtml(ds.date)}</strong>`,
                span: escapeHtml(ds.span),
            });
            if (fc.safeDailyBudget != null) {
                subParts.push(fillTemplate(t("forecast_sub_budget_expire"), {
                    rate: rateStr,
                    budget: fmtRateStr(fc.safeDailyBudget, lg),
                }));
            } else {
                subParts.push(fillTemplate(t("forecast_sub_rate_only"), { rate: rateStr }));
            }
            if (fc.hasNextPlan) subParts.push(t("forecast_sub_next_plan"));
        }

        box.className = `forecast-box sub-tile flex items-start gap-2.5 rounded-xl px-3 py-2.5 text-[12px] ${toneCls}`.trim();
        const iconEl = $("#usage-forecast-icon");
        if (iconEl) iconEl.className = `ph ${icon} forecast-icon mt-0.5 shrink-0 text-base`;
        const textEl = $("#usage-forecast-text");
        if (textEl) textEl.innerHTML = titleHtml;
        const subEl = $("#usage-forecast-sub");
        if (subEl) {
            const subText = subParts.filter(Boolean).join(" · ");
            subEl.textContent = subText;
            setHidden(subEl, !subText);
        }
        setHidden(box, false);
    }

    function renderAlert() {
        const el = $("#usage-alert");
        const alert = resolveUsageAlert(ctx.usedTraffic, ctx.dataLimit, getState());
        if (!alert) {
            setHidden(el, true);
            return;
        }
        const cls = alert.tone === "error"
            ? "border-error/25 bg-error/10 text-error"
            : alert.tone === "warning"
                ? "border-warning/25 bg-warning/10 text-warning"
                : "border-info/25 bg-info/10 text-info";
        const msg = fillTemplate(t(alert.key), { pct: locPct(alert.pct, lang()) });
        el.className = `flex items-center gap-2 rounded-xl border px-3 py-2 text-[12px] font-semibold ${cls}`;
        el.innerHTML = `<i class="ph ${alert.icon} shrink-0 text-base"></i><span class="min-w-0 leading-snug">${escapeHtml(msg)}</span>`;
        setHidden(el, false);
    }

    function isServerBreakdownEnabled() {
        const brand = window.AURORA_BRAND || {};
        if (typeof brand.serverBreakdown === "boolean") return brand.serverBreakdown;
        if (typeof brand.showServerUsage === "boolean") return brand.showServerUsage;
        if (typeof brand.showNodes === "boolean") return brand.showNodes;
        const meta = document.querySelector('meta[name="aurora-server-breakdown"]');
        if (meta && meta.content) {
            const val = meta.content.trim().toLowerCase();
            if (val === "false" || val === "0" || val === "no" || val === "off" || val === "disabled") return false;
        }
        return true;
    }

    /** Horizontal per-server bars (top 6 by traffic) with share of total. */
    function renderNodes() {
        const box = $("#usage-nodes");
        if (!box) return;
        if (!isServerBreakdownEnabled() || !nodes || !nodes.length) {
            setHidden(box, true);
            box.innerHTML = "";
            return;
        }
        const rows = nodes.slice().sort((a, b) => b.value - a.value).slice(0, 6);
        const max = Math.max(1, ...rows.map((r) => r.value));
        const total = nodes.reduce((s, r) => s + r.value, 0);
        box.innerHTML =
            `<p class="text-xs font-medium text-base-content/55">${escapeHtml(t("usage_by_server"))}</p>` +
            rows.map((r) => {
                const f = fmtBytes(r.value, lang());
                const pct = total > 0 ? Math.round((r.value / total) * 100) : 0;
                const w = Math.max(3, Math.round((r.value / max) * 100));
                return `<div>` +
                    `<div class="flex items-baseline justify-between gap-2 text-[12px]">` +
                    `<span class="truncate font-medium" dir="auto" title="${escapeAttr(r.name)}">${escapeHtml(r.name)}</span>` +
                    `<span class="shrink-0 tabular-nums text-base-content/55">${locNum(f.value, lang())} ${f.unit} · ${locPct(pct, lang())}</span>` +
                    `</div>` +
                    `<div class="node-bar mt-1"><span style="width:${w}%"></span></div>` +
                    `</div>`;
            }).join("");
        setHidden(box, false);
    }

    function renderUpdated() {
        const el = $("#usage-updated");
        if (!updatedAt) {
            setHidden(el, true);
            return;
        }
        const d = new Date(updatedAt);
        el.textContent = `${t("usage_updated")} ${fmtDayMonth(d, lang())} ${fmtClock(d, lang())}` +
            (stale ? ` · ${t("usage_stale")}` : "");
        el.classList.toggle("text-warning", stale);
        el.classList.toggle("text-base-content/50", !stale);
        setHidden(el, false);
    }

    function wireChartResize() {
        const chart = $("#usage-chart");
        if (!chart || typeof ResizeObserver !== "function") return;
        let timer = 0;
        const ro = new ResizeObserver(() => {
            const w = Math.round(chart.clientWidth || 0);
            if (!w || Math.abs(w - lastChartWidth) < 16) return;
            clearTimeout(timer);
            timer = setTimeout(() => {
                if (history != null) renderChart();
            }, 140);
        });
        ro.observe(chart);
    }

    /** Refresh every 5 minutes, but only while the tab is visible. */
    function startAutoRefresh() {
        if (!ctx.usageUrl) return;
        let last = Date.now();
        const tick = async () => {
            if (document.visibilityState !== "visible") return;
            if (Date.now() - last < REFRESH_MS) return;
            last = Date.now();
            await load();
            render();
        };
        setInterval(tick, 30 * 1000);
        document.addEventListener("visibilitychange", () => {
            if (document.visibilityState === "visible") tick();
        });
    }

    return {
        async start() {
            await load();
            render();
            wireRangePills();
            wireChartResize();
            startAutoRefresh();
        },
        async refreshIfNeeded() {
            if (history !== null && !stale) return;
            await load();
            render();
        },
        rerender: render,
    };
}
