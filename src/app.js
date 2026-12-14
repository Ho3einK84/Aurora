/* ===========================================================================
   Aurora — subscription page logic for the Rebecca panel.
   Vanilla JS (no framework): reads the pongo2 data island, drives i18n + RTL,
   theming, the dual rings, live quota-reset countdown, configs, apps, the
   usage dashboard and the QR modal. Bundled + minified by scripts/build.mjs
   and base64-injected at runtime so pongo2 never parses this source.
   =========================================================================== */

import { I18N, locNum, locPct, fmtDate, fmtDayMonth, fmtRelative, fmtDaysUnit, fmtHoursUnit, fmtDevicesUnit } from "./i18n.js";
import { num, hasValue, clamp, fmtBytes, fmtBytesStr, escapeHtml, escapeAttr, b64ToUtf8 } from "./format.js";
import { parsePanelDate, computeNextReset } from "./lifecycle.js";
import { storeGet, storeSet } from "./store.js";
import {
    $, $$, setHidden, isDialogOpen, openDialog, closeDialog, copyText, toast, flashCopied, flashCopyIcon,
    animateCount, isAnimatingCount, revealAll, hideSplash, showErrorBanner,
} from "./ui.js";
import { parseLinks, mountConfigs } from "./configs.js";
import { mountApps } from "./apps.js";
import { mountUsage } from "./usage.js";
import { isOvpnLink, isWgLink, isAwgLink, mountVpn } from "./vpn.js";
import { mountPush } from "./push.js";

/* --- Optional remote apps.json override -----------------------------------
   A default apps list is inlined at build time (window.AURORA_APPS). Point
   this at a hosted apps.json raw URL to update the catalogue without a
   rebuild; the bundled list is the fallback. Leave "" to stay fully offline. */
const AURORA_APPS_REMOTE_URL = "";

const THEMES = [
    { id: "rebecca", label: "Rebecca", swatch: "linear-gradient(135deg,#111111,#242424 48%,#2563eb)", hex: "#101010" },
    { id: "auroralight", label: "Light", swatch: "linear-gradient(135deg,#e0f2fe,#0891b2,#3b82f6)", hex: "#eef3f8" },
    { id: "auroradark", label: "Midnight", swatch: "linear-gradient(135deg,#0d1522,#2ad0e6,#2de0ba)", hex: "#080f1b" },
    { id: "amoleddark", label: "AMOLED Dark", swatch: "linear-gradient(135deg,#000000,#38bdf8,#64748b)", hex: "#000000" },
];

/* ------------------------------------------------------------ data island */

function cleanBinding(raw) {
    const s = raw == null ? "" : String(raw).trim();
    if (!s || /\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}/.test(s)) return "";
    return s;
}

function safeHref(raw, { allowRelative = false, schemes = ["https:", "http:"] } = {}) {
    const s = cleanBinding(raw);
    if (!s || /[\u0000-\u001f\u007f]/.test(s)) return "";
    if (allowRelative && /^\/(?!\/)/.test(s)) return s;
    try {
        const u = new URL(s);
        return schemes.includes(u.protocol.toLowerCase()) ? s : "";
    } catch (_) {
        return "";
    }
}

/**
 * Validate support/renewal links and reject empty panel placeholders such as
 * Rebecca's bare `"https://t.me/"` when no support handle is configured, so
 * custom `window.AURORA_BRAND.supportUrl` can cleanly take over.
 */
function safeSupportHref(raw) {
    const href = safeHref(raw, { allowRelative: true, schemes: ["https:", "http:", "tg:", "mailto:"] });
    if (!href) return "";
    if (href.startsWith("/")) return href;
    try {
        const u = new URL(href);
        const proto = u.protocol.toLowerCase();
        if (proto === "mailto:") {
            return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(u.pathname) ? href : "";
        }
        if (proto === "tg:") {
            const dom = (u.searchParams.get("domain") || u.searchParams.get("to") || u.searchParams.get("invite") || "").trim();
            return dom || (u.hostname && u.pathname.length > 1) ? href : "";
        }
        const host = u.hostname.toLowerCase().replace(/^www\./, "");
        if (host === "t.me" || host === "telegram.me" || host === "telegram.dog") {
            const seg = u.pathname.replace(/^\/+|\/+$/g, "");
            if (!seg || seg === "+" || seg.toLowerCase() === "joinchat") return "";
        }
        return href;
    } catch (_) {
        return "";
    }
}

function defaultBrand() {
    // Priority: runtime override (window.AURORA_BRAND) > <meta> fallback in HTML.
    const winBrand = window.AURORA_BRAND && window.AURORA_BRAND.name;
    if (winBrand && typeof winBrand === "string" && winBrand.trim()) return winBrand.trim();
    const meta = document.querySelector('meta[name="aurora-brand"]');
    return (meta && meta.content.trim()) || "Rebecca";
}

function cleanRelativePath(raw) {
    const s = cleanBinding(raw);
    if (!s || /[\u0000-\u001f\u007f]/.test(s)) return "";
    return /^\/(?!\/)/.test(s) ? s.replace(/\/+$/, "") || "/" : "";
}

function extractPathname(raw) {
    const s = cleanBinding(raw);
    if (!s || /[\u0000-\u001f\u007f]/.test(s)) return "";
    if (/^https?:\/\//i.test(s)) {
        try {
            return new URL(s).pathname.replace(/\/+$/, "") || "/";
        } catch (_) {
            return "";
        }
    }
    return cleanRelativePath(s);
}

/**
 * Pure prefix matcher for subdirectory reverse proxies (e.g. `/subscription` in cPanel).
 */
export function detectProxyPrefixFromPaths(curPathname, candidatePaths) {
    const curPath = String(curPathname || "").replace(/\/+$/, "");
    if (!curPath) return "";
    const candidates = (candidatePaths || [])
        .map((p) => String(p || "").replace(/\/+$/, ""))
        .filter((p) => p && p !== "/" && p.startsWith("/"));

    for (const backendSub of candidates) {
        if (curPath !== backendSub && curPath.endsWith(backendSub)) {
            return curPath.slice(0, curPath.length - backendSub.length);
        }
    }
    return "";
}

/**
 * Detect subdirectory reverse-proxy prefix (e.g. `/subscription` in cPanel shared hosting)
 * when `location.pathname` wraps the panel's canonical `/sub/<token>` path.
 */
function detectProxyPrefix(d) {
    return detectProxyPrefixFromPaths(location.pathname, [
        extractPathname(d.subscriptionUrl),
        extractPathname(d.webPushBase).replace(/\/push$/, ""),
        extractPathname(d.usageUrl).replace(/\/usage(?:\?.*)?$/, ""),
    ]);
}

function withProxyPrefix(rawPath, prefix) {
    if (!rawPath) return "";
    if (!prefix) return rawPath;
    if (rawPath === prefix || rawPath.startsWith(prefix + "/")) return rawPath;
    return prefix + rawPath;
}

export function resolveWebPushConfig(d, prefix = "", curPathname = "") {
    if (typeof window !== "undefined" && window.AURORA_BRAND && window.AURORA_BRAND.alerts === false) {
        return { key: "", base: "", sw: "", manifest: "" };
    }
    const rawKey = cleanBinding(d.webPushKey);
    if (!rawKey || !/^[A-Za-z0-9_-]{40,}$/.test(rawKey)) {
        return { key: "", base: "", sw: "", manifest: "" };
    }
    const rawBase = cleanRelativePath(d.webPushBase);
    const rawSw = cleanRelativePath(d.webPushSw);
    const rawManifest = cleanRelativePath(d.webPushManifest);
    const curPath = String(curPathname || (typeof location !== "undefined" ? location.pathname : "") || "").replace(/\/+$/, "");
    const base = rawBase ? withProxyPrefix(rawBase, prefix) : ((curPath || "") + "/push");
    const sw = rawSw ? withProxyPrefix(rawSw, prefix) : (base + "/sw.js");
    const manifest = rawManifest ? withProxyPrefix(rawManifest, prefix) : (base + "/manifest.webmanifest");
    return { key: rawKey, base, sw, manifest };
}

/**
 * Safely parse subscription expiry into Unix seconds. Supports Unix seconds,
 * Unix milliseconds, and ISO-8601 strings; rejects arbitrary non-date text so
 * an ISO string like "2026-12-31T00:00:00Z" is never misread as 2026 seconds.
 */
export function parseExpireSec(raw) {
    if (!hasValue(raw)) return 0;
    if (typeof raw === "number") {
        if (!Number.isFinite(raw) || raw <= 0) return 0;
        return Math.floor(raw > 1e12 ? raw / 1000 : raw);
    }
    const s = String(raw).trim();
    if (!s) return 0;
    if (/^\d+(?:\.\d+)?$/.test(s)) {
        const n = Number(s);
        if (!Number.isFinite(n) || n <= 0) return 0;
        return Math.floor(n > 1e12 ? n / 1000 : n);
    }
    const parsed = parsePanelDate(s);
    if (!parsed) return 0;
    const sec = Math.floor(parsed.getTime() / 1000);
    return sec > 0 ? sec : 0;
}

/** Validate brand logo URL (rejects javascript: and protocol-relative //host URLs). */
export function isSafeLogoUrl(url) {
    const s = String(url || "").trim();
    return Boolean(s) && /^(?:https?:\/\/|data:image\/|\/(?!\/))/i.test(s);
}

/** True when any config URI uses XHTTP / SplitHTTP transport (query param or VMess JSON). */
export function hasXhttpConfig(links) {
    if (!Array.isArray(links)) return false;
    return links.some((raw) => {
        const l = String(raw || "");
        if (/[?&](?:type|net)=(?:xhttp|splithttp)\b/i.test(l)) return true;
        if (/^vmess:\/\//i.test(l)) {
            try {
                const payload = l.replace(/^vmess:\/\//i, "").split("#")[0].split("?")[0];
                const j = JSON.parse(b64ToUtf8(payload));
                const net = String((j && j.net) || "").toLowerCase();
                return net === "xhttp" || net === "splithttp";
            } catch (_) { /* ignore malformed vmess */ }
        }
        return false;
    });
}

/** Collect active VPN protocol identifiers from the data island and optional `/info` payload. */
export function collectVpnProtocols(ctx, infoData = null) {
    const set = new Set();
    if (ctx) {
        if (Array.isArray(ctx.ovpnLinks) && ctx.ovpnLinks.length) set.add("ovpn");
        if (Array.isArray(ctx.wgLinks) && ctx.wgLinks.length) set.add("wg");
        if (Array.isArray(ctx.awgLinks) && ctx.awgLinks.length) set.add("awg");
    }
    if (infoData && typeof infoData === "object") {
        const ov = infoData.openvpn || infoData.ov;
        if (ov && Array.isArray(ov.downloads) && ov.downloads.length) set.add("ovpn");
        const wg = infoData.wireguard;
        if (wg && ((Array.isArray(wg.profiles) && wg.profiles.length) ||
            (Array.isArray(wg.downloads) && wg.downloads.length) ||
            (Array.isArray(wg.links) && wg.links.length))) set.add("wg");
        const awg = infoData.amneziawg;
        if (awg && ((Array.isArray(awg.profiles) && awg.profiles.length) ||
            (Array.isArray(awg.downloads) && awg.downloads.length) ||
            (Array.isArray(awg.links) && awg.links.length))) set.add("awg");
        for (const key of ["sstp", "gre", "l2tp", "pptp", "ikev2", "anyconnect"]) {
            if (Array.isArray(infoData[key]) && infoData[key].length) set.add(key);
        }
    }
    return set;
}

function readContext() {
    const d = ($("#aurora-data") || {}).dataset || {};
    const prefix = detectProxyPrefix(d);
    const rawSub = cleanBinding(d.subscriptionUrl);
    let subUrl = "";
    if (/^https?:\/\//i.test(rawSub)) {
        subUrl = rawSub.replace(/\/+$/, "");
    } else if (/^\/(?!\/)/.test(rawSub)) {
        subUrl = location.origin + withProxyPrefix(rawSub.replace(/\/+$/, ""), prefix);
    } else {
        subUrl = location.origin + (location.pathname || "").replace(/\/+$/, "");
    }

    let usageUrl = safeHref(d.usageUrl, { allowRelative: true, schemes: ["https:", "http:"] });
    if (usageUrl && prefix && usageUrl.startsWith("/") && !usageUrl.startsWith(prefix + "/")) {
        usageUrl = prefix + usageUrl;
    }

    // Rebecca (dev) appends OpenVPN `.ovpn` profile download URLs to the links
    // list — split those out of the proxy-config rows and into the VPN card.
    const allLinks = parseLinks(($("#aurora-links") || {}).textContent);
    // Brand text priority: the panel's "Subscription profile title" setting
    // (subscription_profile_title) > the legacy brand_name binding > the
    // <meta name="aurora-brand"> fallback baked into the build.
    const brandName = cleanBinding(d.profileTitle) || cleanBinding(d.brandName) || defaultBrand();
    const pushCfg = resolveWebPushConfig(d, prefix);
    const rawLimit = cleanBinding(d.limit);
    const rawExpire = cleanBinding(d.expire);
    const expireSec = parseExpireSec(rawExpire);
    return {
        username: cleanBinding(d.username),
        brandName,
        serviceName: cleanBinding(d.serviceName),
        onlineCount: num(cleanBinding(d.onlineCount)),
        onlineAt: cleanBinding(d.onlineAt),
        createdAt: cleanBinding(d.createdAt),
        status: cleanBinding(d.status).toLowerCase(),
        statusClass: cleanBinding(d.statusClass).toLowerCase(),
        usedTraffic: num(cleanBinding(d.used)),
        lifetimeUsed: num(cleanBinding(d.lifetimeUsed)),
        dataLimit: num(rawLimit),
        limitRaw: rawLimit,
        resetStrategy: cleanBinding(d.resetStrategy).toLowerCase(),
        expire: expireSec,
        expireRaw: expireSec > 0 ? rawExpire : "",
        onHoldDuration: num(cleanBinding(d.onHoldDuration)),
        ipLimit: num(cleanBinding(d.ipLimit)),
        nextPlans: [],
        remainingDays: Math.max(0, num(cleanBinding(d.remainingDays))),
        subUrl,
        usageUrl,
        supportUrl: safeSupportHref(d.supportUrl)
            || safeSupportHref(window.AURORA_BRAND && window.AURORA_BRAND.supportUrl),
        links: allLinks.filter((l) => !isOvpnLink(l) && !(/\.conf(?:[?#]|$)/i.test(l) && /^https?:\/\//i.test(l))),
        ovpnLinks: allLinks.filter(isOvpnLink),
        wgLinks: allLinks.filter(isWgLink),
        awgLinks: allLinks.filter(isAwgLink),
        webPushKey: pushCfg.key,
        webPushBase: pushCfg.base,
        webPushSw: pushCfg.sw,
        webPushManifest: pushCfg.manifest,
    };
}

/**
 * Effective account state. `status` is authoritative; `status_class` is only a
 * styling hint some panels normalize differently. When the server still says
 * "active", fall back to client-side conditions (a quota that ran out or an
 * expiry that passed after the page was rendered).
 */
export function deriveState(ctx, nowMs = Date.now()) {
    const KNOWN = ["disabled", "on_hold", "expired", "limited"];
    if (KNOWN.includes(ctx.status)) return ctx.status;
    if (KNOWN.includes(ctx.statusClass)) return ctx.statusClass;
    if (hasValue(ctx.expireRaw) && ctx.expire > 0 && ctx.expire * 1000 < nowMs) return "expired";
    if (hasValue(ctx.limitRaw) && ctx.dataLimit > 0 && ctx.usedTraffic >= ctx.dataLimit) return "limited";
    return "active";
}

/* ------------------------------------------------------------------ state */

let lang = "en";
let theme = "rebecca";
let CTX = null;
let STATE = "active";
let cardAnimated = false;
let configsView = null;
let appsView = null;
let usageView = null;
let usageSnapshot = { daily: null, hourly: null };
let vpnView = null;
let pushView = null;
let lastInfoData = null;
let lastInfoOk = false;

const t = (key) => (I18N[lang] && I18N[lang][key]) || I18N.en[key] || key;

/* ------------------------------------------------------------------- i18n */

function applyI18n() {
    const dict = I18N[lang];
    document.documentElement.lang = lang;
    document.documentElement.dir = dict.dir;
    $$("[data-i18n]").forEach((el) => {
        const key = el.getAttribute("data-i18n");
        if (dict[key] != null || I18N.en[key] != null) el.textContent = t(key);
    });
    $$("[data-i18n-ph]").forEach((el) => el.setAttribute("placeholder", t(el.getAttribute("data-i18n-ph"))));
    $$("[data-i18n-title]").forEach((el) => el.setAttribute("title", t(el.getAttribute("data-i18n-title"))));
    $$("[data-i18n-label]").forEach((el) => el.setAttribute("aria-label", t(el.getAttribute("data-i18n-label"))));
    $$("[data-i18n-dyn]").forEach((el) => { el.textContent = t(el.getAttribute("data-i18n-dyn")); });
}

/**
 * Supported languages. The popover is built from this list, the head-resolver
 * (src/index.html) reads the same IDs to apply the saved/queried language
 * before first paint, and `lang` defaults to its first entry ("en").
 *
 * Each entry uses `flag` (a Unicode emoji) for an inline glyph, except when a
 * real historical flag is required: in that case `flagClass` (a CSS class
 * driven by the build) replaces the emoji. The Persian entry opts into the
 * Lion-and-Sun data-URI injected by `scripts/build.mjs`.
 */
const LANGS = [
    { id: "en", short: "EN", label: "English", flag: "🇺🇸" },
    { id: "fa", short: "فا", label: "فارسی", flagClass: "lang-flag lang-flag-fa",
        flagTitle: "Iran historical flag (Lion and Sun)" },
    { id: "ru", short: "RU", label: "Русский", flag: "🇷🇺" },
    { id: "zh", short: "中", label: "中文", flag: "🇨🇳" },
];

function setLang(next, persist) {
    lang = I18N[next] ? next : "en";
    if (persist) storeSet("aurora_lang", lang);
    $("#lang-label").textContent = LANGS.find((l) => l.id === lang)?.short || "EN";
    applyI18n();
    renderAllDynamic();
    renderLangMenu();
    if (persist && pushView) pushView.syncLang(lang);
}

function renderLangMenu() {
    const list = $("#lang-list");
    list.innerHTML = LANGS.map((lg) => {
        // Image-based icon (Persian Lion-and-Sun) or fallback to the emoji span.
        const flagSpan = lg.flagClass
            ? `<span class="${lg.flagClass}" role="img"${lg.flagTitle ? ` aria-label="${lg.flagTitle}" title="${lg.flagTitle}"` : ` aria-hidden="true"`}></span>`
            : `<span class="text-base leading-none" aria-hidden="true">${lg.flag}</span>`;
        const active = lg.id === lang;
        return `<li role="none"><button type="button" role="menuitemradio" aria-checked="${active}" data-lang-id="${lg.id}" class="pop-item${active ? " is-active" : ""}">` +
            `<span class="flex min-w-0 items-center gap-2.5">` +
            flagSpan +
            `<span class="truncate">${lg.label}</span></span>` +
            (active ? `<i class="ph ph-check shrink-0 text-base text-primary"></i>` : "") +
            `</button></li>`;
    }).join("");
    $$("[data-lang-id]", list).forEach((btn) => {
        btn.addEventListener("click", () => {
            setLang(btn.getAttribute("data-lang-id"), true);
            closeLangMenu(true);
        });
    });
}

function openLangMenu() {
    if (!$("#theme-list").hidden) closeThemeMenu();
    closeSubFormatMenu(true);
    if (configsView) configsView.close();
    if (pushView) pushView.close();
    if (appsView) appsView.close();
    setHidden($("#lang-list"), false);
    $("#lang-toggle").setAttribute("aria-expanded", "true");
}

function closeLangMenu(restoreFocus = false) {
    const list = $("#lang-list");
    if (!list || list.hidden) return;
    setHidden(list, true);
    const toggle = $("#lang-toggle");
    toggle.setAttribute("aria-expanded", "false");
    if (restoreFocus) toggle.focus();
}

function handleMenuKeydown(e, list, closeFn) {
    if (list.hidden) return;
    const items = $$(".pop-item", list);
    if (!items.length) return;
    const idx = items.indexOf(document.activeElement);
    if (e.key === "ArrowDown") {
        e.preventDefault();
        items[(idx + 1 + items.length) % items.length].focus();
    } else if (e.key === "ArrowUp") {
        e.preventDefault();
        items[(idx - 1 + items.length) % items.length].focus();
    } else if (e.key === "Home") {
        e.preventDefault();
        items[0].focus();
    } else if (e.key === "End") {
        e.preventDefault();
        items[items.length - 1].focus();
    } else if (e.key === "Escape") {
        e.preventDefault();
        closeFn(true);
    }
}

/* ------------------------------------------------------------------ theme */

function themeHex(id) {
    const found = THEMES.find((th) => th.id === id);
    return (found && found.hex) || "#101010";
}

function setTheme(id, persist) {
    theme = THEMES.some((th) => th.id === id) ? id : "rebecca";
    document.documentElement.setAttribute("data-theme", theme);
    if (persist) storeSet("aurora_theme", theme);
    renderThemeMenu();
    // Keep browser chrome + PWA manifest colors in exact sRGB hex (iOS/Android compatible).
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", themeHex(theme));
    if (CTX) installManifest();
}

function renderThemeMenu() {
    const list = $("#theme-list");
    const brand = (CTX && CTX.brandName) || defaultBrand();
    list.innerHTML = THEMES.map((th) => {
        const label = escapeHtml(th.label.split("%brand%").join(brand));
        const active = th.id === theme;
        return `<li role="none"><button type="button" role="menuitemradio" aria-checked="${active}" data-theme-id="${th.id}" class="pop-item${active ? " is-active" : ""}">` +
            `<span class="flex min-w-0 items-center gap-2.5">` +
            `<span class="h-3.5 w-3.5 shrink-0 rounded-full border border-base-content/25 shadow-xs" style="background:${th.swatch}"></span>` +
            `<span class="truncate">${label}</span></span>` +
            (active ? `<i class="ph ph-check shrink-0 text-base text-primary"></i>` : "") +
            `</button></li>`;
    }).join("");
    $$("[data-theme-id]", list).forEach((btn) => {
        btn.addEventListener("click", () => {
            setTheme(btn.getAttribute("data-theme-id"), true);
            closeThemeMenu(true);
        });
    });
}

function openThemeMenu() {
    if (!$("#lang-list").hidden) closeLangMenu();
    closeSubFormatMenu(true);
    if (configsView) configsView.close();
    if (pushView) pushView.close();
    if (appsView) appsView.close();
    setHidden($("#theme-list"), false);
    $("#theme-toggle").setAttribute("aria-expanded", "true");
}

function closeThemeMenu(restoreFocus = false) {
    const list = $("#theme-list");
    if (!list || list.hidden) return;
    setHidden(list, true);
    const toggle = $("#theme-toggle");
    toggle.setAttribute("aria-expanded", "false");
    if (restoreFocus) toggle.focus();
}

function wireMenus() {
    const langList = $("#lang-list");
    const themeList = $("#theme-list");

    $("#lang-toggle").addEventListener("click", (e) => {
        e.stopPropagation();
        if (langList.hidden) openLangMenu();
        else closeLangMenu();
    });
    $("#theme-toggle").addEventListener("click", (e) => {
        e.stopPropagation();
        if (themeList.hidden) openThemeMenu();
        else closeThemeMenu();
    });

    $("#lang-menu").addEventListener("keydown", (e) => handleMenuKeydown(e, langList, closeLangMenu));
    $("#theme-menu").addEventListener("keydown", (e) => handleMenuKeydown(e, themeList, closeThemeMenu));

    document.addEventListener("click", (e) => {
        if (!$("#lang-menu").contains(e.target)) closeLangMenu();
        if (!$("#theme-menu").contains(e.target)) closeThemeMenu();
    });
    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
            if (!langList.hidden) closeLangMenu(true);
            if (!themeList.hidden) closeThemeMenu(true);
        }
    });
}

/* ------------------------------------------------------------------ prefs */

function resolvePrefs() {
    const params = new URLSearchParams(location.search);
    const brand = window.AURORA_BRAND || {};
    const metaLang = (document.querySelector('meta[name="aurora-default-lang"]') || {}).content;
    const metaTheme = (document.querySelector('meta[name="aurora-default-theme"]') || {}).content;
    const defLang = brand.defaultLang || brand.lang || metaLang || document.documentElement.getAttribute("lang") || "en";
    const defTheme = brand.defaultTheme || brand.theme || metaTheme || document.documentElement.getAttribute("data-theme") || "rebecca";

    const qLang = params.get("lang");
    const sLang = storeGet("aurora_lang");
    if (I18N[qLang]) lang = qLang;
    else if (I18N[sLang]) lang = sLang;
    else if (I18N[defLang] && defLang !== "en") {
        lang = defLang;
    } else {
        // Best-effort: browser locale prefix → Aurora dictionary.
        const nav = (navigator.language || "").toLowerCase();
        if (nav.startsWith("fa")) lang = "fa";
        else if (nav.startsWith("ru")) lang = "ru";
        else if (nav.startsWith("zh")) lang = "zh";
        else if (I18N[defLang]) lang = defLang;
    }

    const qTheme = params.get("theme");
    const sTheme = storeGet("aurora_theme");
    const isTheme = (v) => THEMES.some((th) => th.id === v);
    if (isTheme(qTheme)) theme = qTheme;
    else if (isTheme(sTheme)) theme = sTheme;
    else if (isTheme(defTheme)) {
        theme = defTheme;
    } else if (typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: light)").matches) {
        theme = "auroralight";
    }
}

/* ------------------------------------------------------------- brand/PWA */

let defaultLogoHtml = null;

function renderBrand() {
    $("#brand-name").textContent = CTX.brandName;
    const splash = $("#splash-brand");
    if (splash) splash.textContent = CTX.brandName;
    document.title = CTX.username ? `${CTX.username} · ${CTX.brandName}` : CTX.brandName;

    // Optional brand logo inside the header emblem circle
    const brand = window.AURORA_BRAND || {};
    const metaLogo = (document.querySelector('meta[name="aurora-brand-logo"]') || {}).content || "";
    const logoUrl = String(brand.logo || metaLogo || "").trim();
    const logoEl = $("#brand-logo");
    if (logoEl) {
        if (defaultLogoHtml === null) defaultLogoHtml = logoEl.innerHTML;
        if (isSafeLogoUrl(logoUrl)) {
            if (logoEl.dataset.logoSrc !== logoUrl) {
                logoEl.dataset.logoSrc = logoUrl;
                const img = document.createElement("img");
                img.src = logoUrl;
                img.alt = "";
                img.width = 44;
                img.height = 44;
                img.decoding = "async";
                img.className = "h-full w-full rounded-full object-cover";
                img.addEventListener("error", () => { logoEl.innerHTML = defaultLogoHtml; });
                logoEl.replaceChildren(img);
            }
        } else if (logoEl.dataset.logoSrc) {
            delete logoEl.dataset.logoSrc;
            logoEl.innerHTML = defaultLogoHtml;
        }
    }
}

function renderAnnouncement() {
    const banner = $("#announce-banner");
    if (!banner) return;
    const brand = window.AURORA_BRAND || {};
    const metaAnnounce = (document.querySelector('meta[name="aurora-brand-announcement"]') || {}).content || "";
    const text = String(brand.announcement || metaAnnounce || "").trim();
    if (!text || storeGet("aurora_announce_dismissed") === text) {
        setHidden(banner, true);
        return;
    }
    banner.dataset.announceText = text;
    $("#announce-banner-text").textContent = text;
    setHidden(banner, false);
    const closeBtn = $("#announce-banner-close");
    if (closeBtn && !closeBtn.dataset.wired) {
        closeBtn.dataset.wired = "1";
        closeBtn.addEventListener("click", () => {
            storeSet("aurora_announce_dismissed", banner.dataset.announceText || "");
            setHidden(banner, true);
        });
    }
}

let manifestUrl = null;

function upsertHeadMeta(name, content) {
    let el = document.querySelector(`meta[name="${name}"]`);
    if (!el) {
        el = document.createElement("meta");
        el.name = name;
        document.head.appendChild(el);
    }
    if (el.content !== content) el.content = content;
}

/**
 * PWA manifest so "Add to Home Screen" carries the brand + theme.
 * When Rebecca Web Push is enabled (`CTX.webPushKey`), point to the real HTTP
 * manifest endpoint (required for iOS 16.4+ standalone Web Push); otherwise
 * keep the self-contained blob: manifest with zero network requests.
 */
function installManifest() {
    try {
        let link = document.querySelector('link[rel="manifest"]');
        if (!link) {
            link = document.createElement("link");
            link.rel = "manifest";
            document.head.appendChild(link);
        }
        if (CTX && CTX.webPushKey && CTX.webPushManifest) {
            const targetHref = `${CTX.webPushManifest}?path=${encodeURIComponent(location.pathname || "/")}`;
            if (manifestUrl) {
                URL.revokeObjectURL(manifestUrl);
                manifestUrl = null;
            }
            if (link.dataset.auroraPushManifest !== targetHref) {
                link.dataset.auroraPushManifest = targetHref;
                link.href = targetHref;
            }
            upsertHeadMeta("apple-mobile-web-app-capable", "yes");
            upsertHeadMeta("apple-mobile-web-app-title", CTX.brandName);
            upsertHeadMeta("apple-mobile-web-app-status-bar-style", "black-translucent");
            return;
        }
        delete link.dataset.auroraPushManifest;
        const bg = themeHex(theme);
        const manifest = {
            name: CTX.brandName,
            short_name: CTX.brandName,
            start_url: ".",
            display: "standalone",
            background_color: bg,
            theme_color: bg,
        };
        const blob = new Blob([JSON.stringify(manifest)], { type: "application/json" });
        if (manifestUrl) URL.revokeObjectURL(manifestUrl);
        manifestUrl = URL.createObjectURL(blob);
        link.href = manifestUrl;
    } catch (_) { /* PWA extras are best-effort */ }
}

/* ----------------------------------------------------------- service card */

const STATUS_BADGES = {
    active: "bg-success/15 text-success",
    limited: "bg-error/15 text-error",
    expired: "bg-warning/15 text-warning",
    disabled: "bg-base-content/10 text-base-content/60",
    on_hold: "bg-info/15 text-info",
};

const BANNER_TONES = {
    limited: "text-error",
    expired: "text-warning",
    disabled: "text-base-content/70",
    on_hold: "text-info",
};

function setRing(fillEl, pct) {
    fillEl.style.strokeDashoffset = String(100 - clamp(pct, 0, 100));
}

function renderCard() {
    const unlimited = !hasValue(CTX.limitRaw) || CTX.dataLimit <= 0;
    const neverExpire = !hasValue(CTX.expireRaw) || !(CTX.expire > 0);
    const snap = cardAnimated;
    const hasNextPlan = Array.isArray(CTX.nextPlans) && CTX.nextPlans.length > 0;

    const userEl = $("#username");
    const userSpan = userEl && userEl.querySelector("span");
    if (userSpan) userSpan.textContent = CTX.username || "—";
    else if (userEl) userEl.textContent = CTX.username || "—";
    const svc = $("#service-name");
    svc.textContent = CTX.serviceName;
    setHidden(svc, !CTX.serviceName);

    const remainTraffic = unlimited ? Infinity : Math.max(0, CTX.dataLimit - CTX.usedTraffic);
    const isLowTraffic = !unlimited && (remainTraffic <= Math.min(1073741824, CTX.dataLimit * 0.12) || (CTX.usedTraffic / CTX.dataLimit >= 0.9));
    const remainingSec = !neverExpire && STATE !== "on_hold" ? Math.max(0, CTX.expire - Date.now() / 1000) : 0;
    const underOneDay = !neverExpire && STATE !== "on_hold" && hasValue(CTX.expireRaw) && remainingSec > 0 && remainingSec < 86400;
    const liveDays = neverExpire || STATE === "on_hold"
        ? 0
        : (hasValue(CTX.expireRaw)
            ? (remainingSec > 0 ? Math.max(1, Math.round(remainingSec / 86400)) : 0)
            : Math.round(CTX.remainingDays));
    const isLowTime = !neverExpire && STATE !== "on_hold" && (underOneDay || (liveDays > 0 && liveDays <= 3));
    const isUrgent = ((STATE !== "active" && STATE !== "on_hold") || isLowTraffic || isLowTime) && !hasNextPlan;

    // Status badge + banner
    const badge = $("#status-badge");
    badge.className = `badge badge-md shrink-0 gap-1.5 rounded-full border border-current/15 px-2.5 py-2.5 text-xs font-medium ${STATUS_BADGES[STATE] || STATUS_BADGES.disabled}`;
    $("#status-badge-text").textContent = t("status_" + STATE) === "status_" + STATE ? t("status_unknown") : t("status_" + STATE);

    const banner = $("#status-banner");
    const bannerText = $("#status-banner-text");
    const bannerAction = $("#status-banner-action");
    const bannerIcon = $("#status-banner-icon");
    if (bannerIcon) {
        bannerIcon.className = STATE === "on_hold"
            ? "ph ph-info shrink-0 text-xl"
            : "ph ph-warning-circle shrink-0 text-xl";
    }

    if (STATE !== "active" && I18N.en["banner_" + STATE]) {
        banner.className = `reveal shown aurora-banner glass mb-4 flex-wrap rounded-2xl border border-current/20 sm:mb-5 sm:flex-nowrap ${BANNER_TONES[STATE] || ""}`;
        bannerText.textContent = t("banner_" + STATE);
        if (CTX.supportUrl && STATE !== "on_hold" && !hasNextPlan) {
            const actTone = STATE === "limited" ? "btn-error" : "btn-warning";
            bannerAction.className = `btn btn-sm ${actTone} inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl font-semibold shadow-sm`;
            bannerAction.href = CTX.supportUrl;
            $("#status-banner-action-text").textContent = t("renew");
            setHidden(bannerAction, false);
        } else {
            setHidden(bannerAction, true);
        }
        setHidden(banner, false);
    } else if ((isLowTraffic || isLowTime) && !hasNextPlan) {
        banner.className = `reveal shown aurora-banner glass mb-4 flex-wrap rounded-2xl border border-warning/25 text-warning sm:mb-5 sm:flex-nowrap`;
        const alertKey = isLowTraffic && isLowTime ? "banner_low_both" : isLowTraffic ? "banner_low_traffic" : "banner_low_time";
        bannerText.textContent = t(alertKey);
        if (CTX.supportUrl) {
            bannerAction.className = `btn btn-sm btn-warning inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl font-semibold shadow-sm`;
            bannerAction.href = CTX.supportUrl;
            $("#status-banner-action-text").textContent = t("renew");
            setHidden(bannerAction, false);
        } else {
            setHidden(bannerAction, true);
        }
        setHidden(banner, false);
    } else {
        setHidden(banner, true);
    }

    // Top and footer support buttons + urgent attention glow
    const topSupport = $("#top-support-btn");
    if (topSupport) {
        if (CTX.supportUrl) {
            topSupport.href = CTX.supportUrl;
            setHidden(topSupport, false);
            topSupport.classList.toggle("alert-active", isUrgent);
        } else {
            setHidden(topSupport, true);
            topSupport.classList.remove("alert-active");
        }
    }
    const footerSupport = $("#support-link");
    if (footerSupport) {
        footerSupport.classList.toggle("alert-active", isUrgent);
    }

    // ---- usage ring + stats
    const usedPct = unlimited ? 0 : (CTX.usedTraffic >= CTX.dataLimit ? 100 : Math.min(99, Math.round((CTX.usedTraffic / CTX.dataLimit) * 100)));
    const dataFill = $("#ring-data-fill");
    const dataLabel = $("#ring-data-label");
    if (unlimited) {
        dataFill.style.stroke = "url(#aurora-ring-data)";
        setRing(dataFill, 100);
        $("#ring-data-pct").textContent = "∞";
        if (dataLabel) dataLabel.textContent = t("unlimited");
        $("#ring-data").classList.remove("is-urgent");
    } else {
        const ringUrgent = STATE === "limited" || usedPct >= 100 || (usedPct >= 90 && !hasNextPlan);
        dataFill.style.stroke = ringUrgent ? "var(--color-error)" : "url(#aurora-ring-data)";
        setRing(dataFill, usedPct);
        $("#ring-data-pct").textContent = locPct(usedPct, lang);
        if (dataLabel) dataLabel.textContent = t("used");
        $("#ring-data").classList.toggle("is-urgent", ringUrgent);
    }

    // Count-up formatter matching the decimal precision of the final value.
    const countFmt = (final) => {
        const dot = final.indexOf(".");
        const dec = dot >= 0 ? final.length - dot - 1 : 0;
        return (n) => locNum(n.toFixed(dec), lang);
    };
    const updateStatCount = (el, fmtObj) => {
        if (!el) return;
        const targetKey = `${lang}:${fmtObj.value}:${fmtObj.unit}`;
        // Let the initial boot count-up complete smoothly if /info arrives mid-tween with identical values.
        if (snap && isAnimatingCount(el) && el.dataset.countKey === targetKey) return;
        el.dataset.countKey = targetKey;
        animateCount(el, fmtObj.num, countFmt(fmtObj.value), snap);
    };
    const usedF = fmtBytes(CTX.usedTraffic, lang);
    updateStatCount($("#stat-used"), usedF);
    $("#stat-used-unit").textContent = usedF.unit;

    if (unlimited) {
        $("#stat-total").textContent = "∞";
        $("#stat-total-unit").textContent = "";
        $("#stat-remaining").textContent = "∞";
        $("#stat-remaining-unit").textContent = "";
    } else {
        const totalF = fmtBytes(CTX.dataLimit, lang);
        updateStatCount($("#stat-total"), totalF);
        $("#stat-total-unit").textContent = totalF.unit;
        const remF = fmtBytes(Math.max(0, CTX.dataLimit - CTX.usedTraffic), lang);
        updateStatCount($("#stat-remaining"), remF);
        $("#stat-remaining-unit").textContent = remF.unit;
    }

    // ---- time ring + expiry
    const timeFill = $("#ring-time-fill");
    const timeUnit = $("#ring-time-unit");
    const expireCell = $("#stat-expire");
    const expireRel = $("#stat-expire-rel");
    if (STATE === "on_hold") {
        const holdDays = CTX.onHoldDuration > 0
            ? Math.max(1, Math.round(CTX.onHoldDuration / 86400))
            : Math.round(CTX.remainingDays);
        timeFill.style.stroke = "var(--color-info)";
        setRing(timeFill, 100);
        $("#ring-time").classList.remove("is-urgent");
        if (holdDays > 0) {
            $("#ring-time-val").textContent = locNum(holdDays, lang);
            timeUnit.textContent = fmtDaysUnit(holdDays, lang);
            expireCell.textContent = `${locNum(holdDays, lang)} ${fmtDaysUnit(holdDays, lang)}`;
        } else {
            $("#ring-time-val").textContent = "—";
            timeUnit.textContent = t("status_on_hold");
            expireCell.textContent = t("status_on_hold");
        }
        expireCell.classList.remove("text-error");
        expireRel.textContent = t("starts_on_connect");
    } else if (neverExpire) {
        timeFill.style.stroke = "url(#aurora-ring-time)";
        setRing(timeFill, 100);
        $("#ring-time-val").textContent = "∞";
        timeUnit.textContent = t("unlimited");
        $("#ring-time").classList.remove("is-urgent");
        expireCell.textContent = t("never");
        expireCell.classList.remove("text-error");
        expireRel.textContent = "";
    } else {
        const days = liveDays;
        const remDaysFloat = remainingSec / 86400;
        const windowDays = remDaysFloat > 0 ? remDaysFloat : CTX.remainingDays;
        const cycleDays = windowDays <= 1 ? 1 : windowDays <= 7 ? 7 : windowDays <= 31.5 ? 31
            : windowDays <= 93.5 ? 93 : windowDays <= 366.5 ? 366 : windowDays;
        const frac = clamp(remainingSec / (cycleDays * 86400), 0, 1);
        const isExpiredOrLow = STATE === "expired" || remainingSec <= 0 || underOneDay || days <= 3;
        const tone = isExpiredOrLow ? "var(--color-error)" : days <= 7 ? "var(--color-warning)" : "url(#aurora-ring-time)";
        timeFill.style.stroke = tone;
        setRing(timeFill, Math.round(frac * 100));
        $("#ring-time").classList.toggle("is-urgent", (STATE === "expired" || frac <= 0.1) && !hasNextPlan);
        if (underOneDay) {
            const hrs = Math.max(1, Math.round(remainingSec / 3600));
            if (hrs >= 24) {
                $("#ring-time-val").textContent = locNum(1, lang);
                timeUnit.textContent = fmtDaysUnit(1, lang);
            } else {
                $("#ring-time-val").textContent = locNum(hrs, lang);
                timeUnit.textContent = fmtHoursUnit(hrs, lang);
            }
        } else {
            $("#ring-time-val").textContent = locNum(days, lang);
            timeUnit.textContent = fmtDaysUnit(days, lang);
        }
        expireCell.textContent = fmtDate(new Date(CTX.expire * 1000), lang);
        expireCell.classList.toggle("text-error", STATE === "expired" || (isExpiredOrLow && !hasNextPlan));
        expireRel.textContent = fmtRelative(new Date(CTX.expire * 1000), lang);
    }

    // ---- linear usage bar
    const bar = $("#usage-bar");
    if (unlimited) {
        setHidden(bar, true);
    } else {
        setHidden(bar, false);
        const prog = $("#usage-progress");
        prog.style.width = `${usedPct}%`;
        prog.parentElement?.setAttribute("aria-valuenow", String(usedPct));
        prog.className = `usage-fill${usedPct >= 90 ? " tone-err" : usedPct >= 75 ? " tone-warn" : ""}`;
        const totalF = fmtBytes(CTX.dataLimit, lang);
        const capUsed = fmtBytes(CTX.usedTraffic, lang);
        $("#usage-caption").textContent = capUsed.unit === totalF.unit
            ? (lang === "fa"
                ? `${locNum(capUsed.value, lang)} از ${locNum(totalF.value, lang)} ${totalF.unit}`
                : `${locNum(capUsed.value, lang)} / ${locNum(totalF.value, lang)} ${totalF.unit}`)
            : (lang === "fa"
                ? `${fmtBytesStr(CTX.usedTraffic, lang)} از ${fmtBytesStr(CTX.dataLimit, lang)}`
                : `${fmtBytesStr(CTX.usedTraffic, lang)} / ${fmtBytesStr(CTX.dataLimit, lang)}`);
        $("#usage-pct").textContent = locPct(usedPct, lang);
    }

    renderReset();
    renderNextPlan();
    cardAnimated = true;
}

function renderNextPlan() {
    const row = $("#next-plan-row");
    if (!row) return;
    if (!Array.isArray(CTX.nextPlans) || !CTX.nextPlans.length) {
        setHidden(row, true);
        return;
    }
    const np = CTX.nextPlans[0] || {};
    const parts = [];
    if (num(np.data_limit) > 0) {
        parts.push(fmtBytesStr(num(np.data_limit), lang));
    } else if (np.data_limit === 0 || np.data_limit === null) {
        parts.push(t("unlimited"));
    }
    if (num(np.expire_duration) > 0) {
        const d = Math.max(1, Math.round(num(np.expire_duration) / 86400));
        parts.push(`${locNum(d, lang)} ${fmtDaysUnit(d, lang)}`);
    }
    let label = parts.join(" · ");
    if (CTX.nextPlans.length > 1) {
        const extra = `+${locNum(CTX.nextPlans.length - 1, lang)}`;
        label += lang === "fa" ? ` (\u2066${extra}\u2069)` : ` (${extra})`;
    }
    $("#next-plan-label").textContent = label || "1";
    setHidden(row, false);
}

/* -------------------------------------------------------- reset countdown */

let resetTimer = null;

function renderReset() {
    const row = $("#reset-row");
    clearInterval(resetTimer);
    const unlimited = !hasValue(CTX.limitRaw) || CTX.dataLimit <= 0;
    const strategy = CTX.resetStrategy;
    const resolveInfo = () => computeNextReset(CTX, {
        dailyRows: usageSnapshot.daily,
        hourlyRows: usageSnapshot.hourly,
        nowMs: Date.now(),
    });
    let info = resolveInfo();
    if (unlimited || !info || !info.target || STATE === "expired" || STATE === "disabled") {
        setHidden(row, true);
        return;
    }
    setHidden(row, false);
    $("#reset-label").textContent = t("reset_" + strategy);

    const out = $("#reset-countdown");
    const dateEl = $("#reset-date");
    const tick = () => {
        try {
            let diff = info.target.getTime() - Date.now();
            if (diff <= -60_000) {
                info = resolveInfo() || info;
                diff = info.target.getTime() - Date.now();
            }
            if (info.pendingWorker || diff <= 0) {
                if (dateEl) setHidden(dateEl, true);
                out.textContent = t("soon");
                return;
            }
            if (dateEl) {
                dateEl.textContent = fmtDayMonth(info.target, lang);
                setHidden(dateEl, false);
            }
            const dd = Math.floor(diff / 86400000); diff -= dd * 86400000;
            const hh = Math.floor(diff / 3600000); diff -= hh * 3600000;
            const mm = Math.floor(diff / 60000); diff -= mm * 60000;
            const ss = Math.floor(diff / 1000);
            const pad = (n) => String(n).padStart(2, "0");
            const clock = `${pad(hh)}:${pad(mm)}:${pad(ss)}`;
            out.textContent = locNum(dd > 0 ? `${dd} ${fmtDaysUnit(dd, lang)} ${clock}` : clock, lang);
        } catch (_) {
            clearInterval(resetTimer);
        }
    };
    tick();
    resetTimer = setInterval(tick, 1000);
}

/* --------------------------------------------------------------- QR modal */

let qrSvgFn = null;
let qrSvgPromise = null;
let qrCurrentText = "";

/**
 * Decode + import the QR module embedded by the build as an inert base64 blob
 * (#aurora-qr), exactly once. Blob-URL import — no network request — so the
 * ~20KB generator costs nothing until a QR is actually opened.
 */
function loadQrSvg() {
    if (qrSvgFn) return Promise.resolve(qrSvgFn);
    if (qrSvgPromise) return qrSvgPromise;
    qrSvgPromise = (async () => {
        const el = document.getElementById("aurora-qr");
        const bytes = Uint8Array.from(atob(el.textContent.trim()), (c) => c.charCodeAt(0));
        const src = new TextDecoder("utf-8").decode(bytes);
        const url = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
        try {
            const mod = await import(/* @vite-ignore */ url);
            qrSvgFn = mod.qrSvg;
            return qrSvgFn;
        } catch (err) {
            qrSvgPromise = null;
            throw err;
        } finally {
            URL.revokeObjectURL(url);
        }
    })().catch((err) => {
        qrSvgPromise = null;
        throw err;
    });
    return qrSvgPromise;
}

async function openQr(title, text) {
    closeLangMenu();
    closeThemeMenu();
    const modal = $("#qr-modal");
    qrCurrentText = text;
    $("#qr-title").textContent = title || t("qrcode");
    $("#qr-text").textContent = text;
    const box = $("#qr-box");
    box.innerHTML = `<span class="text-xs text-base-content/50">${escapeHtml(t("qr_loading"))}</span>`;
    openDialog(modal);
    try {
        const qrSvg = await loadQrSvg();
        if (!isDialogOpen(modal) || qrCurrentText !== text) return; // closed or superseded before resolution
        box.innerHTML = qrSvg(text, { margin: 0, errorText: t("qr_too_long") });
    } catch (_) {
        if (isDialogOpen(modal) && qrCurrentText === text) {
            box.innerHTML = `<span class="text-xs text-error">${escapeHtml(t("qr_error"))}</span>`;
        }
    }
}

function wireQrModal() {
    $("#qr-close").addEventListener("click", () => closeDialog($("#qr-modal")));
    $("#qr-copy").addEventListener("click", async (e) => {
        const btn = e.currentTarget;
        if (await copyText(qrCurrentText)) flashCopied(btn, t);
        else toast(t("copy_failed"), "warn");
    });
}

/* ------------------------------------------------------------- collapses */

function wireCollapses() {
    $$("[data-collapse]").forEach((head) => {
        const id = head.getAttribute("data-collapse");
        const target = $("#" + id);
        if (!target) return;
        // Restore the persisted open/closed choice.
        const saved = storeGet("aurora_collapse_" + id);
        if (saved === "open" || saved === "closed") {
            const open = saved === "open";
            target.classList.toggle("open", open);
            head.setAttribute("aria-expanded", String(open));
        }
        head.addEventListener("click", () => {
            const open = !target.classList.contains("open");
            target.classList.toggle("open", open);
            head.setAttribute("aria-expanded", String(open));
            head.querySelector(".chev")?.classList.toggle("open", open);
            storeSet("aurora_collapse_" + id, open ? "open" : "closed");
        });
        // Sync the chevron with the (possibly restored) state.
        head.querySelector(".chev")?.classList.toggle("open", target.classList.contains("open"));
    });
}

/* ---------------------------------------------------------------- offline */

function wireOffline() {
    const sync = () => setHidden($("#offline-banner"), navigator.onLine !== false);
    window.addEventListener("online", () => {
        sync();
        if (!lastInfoOk) fetchSubInfo(true);
        if (usageView && typeof usageView.refreshIfNeeded === "function") usageView.refreshIfNeeded();
        if (vpnView && typeof vpnView.refreshIfNeeded === "function") vpnView.refreshIfNeeded();
    });
    window.addEventListener("offline", sync);
    sync();
}

/* ---- system preference watchers ---- */

/** Watch for OS color-scheme changes and follow automatically (unless URL query, user pick, or brand pinned AMOLED/Rebecca). */
function wireThemeWatcher() {
    if (typeof matchMedia !== "function") return;
    try {
        matchMedia("(prefers-color-scheme: light)").addEventListener("change", (e) => {
            const qTheme = new URLSearchParams(location.search).get("theme");
            if (THEMES.some((th) => th.id === qTheme)) return;
            if (storeGet("aurora_theme")) return;
            const brand = window.AURORA_BRAND || {};
            if (THEMES.some((th) => th.id === (brand.defaultTheme || brand.theme))) return;
            const metaTheme = (document.querySelector('meta[name="aurora-default-theme"]') || {}).content || "";
            if (metaTheme === "amoleddark" || metaTheme === "rebecca") return;
            setTheme(e.matches ? "auroralight" : "auroradark", false);
            renderAllDynamic();
        });
    } catch (_) { /* older engines */ }
}

/** Re-render relative time strings ("3 min ago", "in 2 days") every 60 s and detect live expiry crossing. */
function startRelativeTimeRefresh() {
    setInterval(() => {
        if (!CTX || document.visibilityState !== "visible") return;
        const nextState = deriveState(CTX);
        if (nextState !== STATE) {
            STATE = nextState;
            renderCard();
            if (usageView) usageView.rerender();
            if (pushView) pushView.rerender();
            return;
        }
        const neverExpire = !hasValue(CTX.expireRaw) || !(CTX.expire > 0);
        if (!neverExpire && STATE !== "on_hold") {
            const remSec = Math.max(0, CTX.expire - Date.now() / 1000);
            if (remSec < 4 * 86400) {
                renderCard();
            } else {
                const rel = $("#stat-expire-rel");
                if (rel) rel.textContent = fmtRelative(new Date(CTX.expire * 1000), lang);
            }
        }
        const online = parsePanelDate(CTX.onlineAt);
        if (online) {
            const fresh = Date.now() - online.getTime() < 30_000;
            const el = $("#last-online");
            if (el && !fresh) el.textContent = fmtRelative(online, lang);
        }
    }, 60_000);
}

/* ------------------------------------------------------------------- apps */

async function loadAppsCatalogue() {
    let data = Array.isArray(window.AURORA_APPS) ? window.AURORA_APPS : [];
    if (AURORA_APPS_REMOTE_URL) {
        try {
            const res = await fetch(AURORA_APPS_REMOTE_URL, { cache: "no-store" });
            if (res.ok) {
                const remote = await res.json();
                if (Array.isArray(remote) && remote.length) data = remote;
            }
        } catch (_) { /* bundled defaults remain */ }
    }
    return data;
}

/* --------------------------------------------------- sub format modal */

const SUB_FORMATS = [
    { id: "auto", labelKey: "fmt_auto", suffix: "" },
    { id: "v2ray", label: "V2Ray (Base64)", suffix: "/v2ray" },
    { id: "v2ray-json", label: "Xray / V2Ray JSON", suffix: "/v2ray-json" },
    { id: "clash-meta", label: "Clash Meta (Mihomo)", suffix: "/clash-meta" },
    { id: "sing-box", label: "Sing-box", suffix: "/sing-box", xhttpSensitive: true },
    { id: "passwall", label: "OpenWrt PassWall", suffix: "/passwall" },
];

function renderSubFormatMenu() {
    const list = $("#sub-format-list");
    if (!list || !CTX) return;
    const base = CTX.subUrl.replace(/\/+$/, "");
    const hasXhttp = hasXhttpConfig(CTX.links);
    const hasWg = collectVpnProtocols(CTX, lastInfoData).has("wg");
    const formats = hasWg
        ? [...SUB_FORMATS, { id: "wireguard", label: "WireGuard", suffix: "/wireguard" }]
        : SUB_FORMATS;

    list.innerHTML = formats.map((f) => {
        const label = f.labelKey ? t(f.labelKey) : f.label;
        const url = base + f.suffix;
        const warn = f.xhttpSensitive && hasXhttp ? t("fmt_xhttp_warn") : "";
        return `<div class="sub-tile row-hover flex items-center gap-2 rounded-xl px-3 py-2.5">` +
            `<div class="min-w-0 flex-1 text-start">` +
            `<p class="truncate text-sm font-medium"><span dir="auto">${escapeHtml(label)}</span></p>` +
            (warn
                ? `<p class="mt-0.5 flex items-center gap-1 truncate text-[11px] text-warning"><i class="ph ph-warning-circle shrink-0 text-xs"></i><span>${escapeHtml(warn)}</span></p>`
                : "") +
            `</div>` +
            `<button type="button" data-fmt-copy="${escapeAttr(url)}" class="btn btn-ghost btn-xs btn-square rounded-lg" aria-label="${escapeAttr(t("copy"))}" title="${escapeAttr(t("copy"))}">` +
            `<i class="ph ph-copy text-base"></i></button>` +
            `<button type="button" data-fmt-qr="${escapeAttr(url)}" data-fmt-title="${escapeAttr(label)}" ` +
            `class="btn btn-ghost btn-xs btn-square rounded-lg" aria-label="${escapeAttr(t("qrcode"))}" title="${escapeAttr(t("qrcode"))}">` +
            `<i class="ph ph-qr-code text-base text-base-content/75"></i></button>` +
            `</div>`;
    }).join("");

    $$("[data-fmt-copy]", list).forEach((btn) => {
        btn.addEventListener("click", async () => {
            if (await copyText(btn.getAttribute("data-fmt-copy"))) {
                toast(t("copied"));
                flashCopyIcon(btn);
            } else {
                toast(t("copy_failed"), "warn");
            }
        });
    });
    $$("[data-fmt-qr]", list).forEach((btn) => {
        btn.addEventListener("click", () => {
            closeSubFormatMenu(true);
            openQr(btn.getAttribute("data-fmt-title"), btn.getAttribute("data-fmt-qr"));
        });
    });
}

function closeSubFormatMenu(immediate = false) {
    closeDialog($("#fmt-modal"), { immediate });
}

function wireSubFormatMenu() {
    const btn = $("#sub-format-btn");
    const modal = $("#fmt-modal");
    const closeBtn = $("#fmt-modal-close");
    if (!btn || !modal) return;
    btn.addEventListener("click", () => {
        closeLangMenu();
        closeThemeMenu();
        if (configsView) configsView.close();
        if (pushView) pushView.close();
        if (appsView) appsView.close();
        renderSubFormatMenu();
        openDialog(modal);
    });
    if (closeBtn) closeBtn.addEventListener("click", () => closeSubFormatMenu());
}

/* ----------------------------------------------------- live /info sync */

let infoPromise = null;

function applyUserInfo(u) {
    if (!u || typeof u !== "object" || !CTX) return;
    if (u.used_traffic != null) CTX.usedTraffic = num(u.used_traffic);
    if (u.lifetime_used_traffic != null) CTX.lifetimeUsed = num(u.lifetime_used_traffic);
    if (u.data_limit !== undefined) {
        const lim = num(u.data_limit);
        CTX.limitRaw = u.data_limit != null && lim > 0 ? String(u.data_limit) : "";
        CTX.dataLimit = lim;
    }
    if (u.data_limit_reset_strategy) {
        CTX.resetStrategy = String(u.data_limit_reset_strategy).trim().toLowerCase();
    }
    if (u.status) {
        CTX.status = String(u.status).trim().toLowerCase();
        CTX.statusClass = String(u.status_class || u.status).trim().toLowerCase();
    }
    if (u.expire !== undefined) {
        const nextExpire = parseExpireSec(u.expire);
        CTX.expireRaw = nextExpire > 0 ? String(nextExpire) : "";
        CTX.expire = nextExpire;
        if (nextExpire > 0) {
            const remSec = Math.max(0, nextExpire - Date.now() / 1000);
            CTX.remainingDays = remSec > 0 ? Math.max(1, Math.round(remSec / 86400)) : 0;
        } else if (CTX.status !== "on_hold") {
            CTX.remainingDays = 0;
        }
    }
    if (u.online_count != null) CTX.onlineCount = num(u.online_count);
    if (u.online_at != null) CTX.onlineAt = String(u.online_at).trim();
    if (u.created_at != null) CTX.createdAt = String(u.created_at).trim();
    if (u.on_hold_expire_duration !== undefined) CTX.onHoldDuration = num(u.on_hold_expire_duration);
    if (u.ip_limit !== undefined) CTX.ipLimit = num(u.ip_limit);
    if (u.service_name !== undefined) CTX.serviceName = String(u.service_name || "").trim();
    if (u.next_plans !== undefined) CTX.nextPlans = Array.isArray(u.next_plans) ? u.next_plans : [];

    STATE = deriveState(CTX);
    renderOnlineBadge();
    renderCard();
    renderUserDetails();
    if (usageView) usageView.rerender();
    if (pushView) pushView.rerender();
}

function fetchSubInfo(force = false) {
    if (!CTX || !CTX.subUrl) return Promise.resolve({ data: null, networkError: false });
    if (infoPromise && !force) return infoPromise;
    const rawInfoUrl = CTX.subUrl.replace(/\/+$/, "") + "/info";
    const localInfoUrl = (location.origin + location.pathname).replace(/\/+$/, "") + "/info";
    let candidates = [rawInfoUrl];
    try {
        if (/^https?:$/i.test(location.protocol) && new URL(rawInfoUrl, location.href).origin !== location.origin) {
            candidates = [localInfoUrl, rawInfoUrl];
        }
    } catch (_) {}

    const p = (async () => {
        let sawHttpResponse = false;
        for (const infoUrl of candidates) {
            try {
                const res = await fetch(infoUrl, {
                    cache: "no-store",
                    credentials: "same-origin",
                    headers: { Accept: "application/json" },
                });
                sawHttpResponse = true;
                if (!res.ok) continue;
                const data = await res.json();
                lastInfoData = data;
                lastInfoOk = true;
                if (data && data.user) applyUserInfo(data.user);
                if (isDialogOpen($("#fmt-modal"))) renderSubFormatMenu();
                if (vpnView && typeof vpnView.applyData === "function") vpnView.applyData(data);
                if (appsView && typeof appsView.setProtocols === "function") {
                    appsView.setProtocols(collectVpnProtocols(CTX, data));
                }
                return { data, networkError: false };
            } catch (_) {}
        }
        if (infoPromise === p) infoPromise = null;
        return { data: null, networkError: !sawHttpResponse };
    })();
    infoPromise = p;
    return p;
}

function startInfoAutoRefresh() {
    let last = Date.now();
    const REFRESH_MS = 5 * 60 * 1000;
    const tick = () => {
        if (document.visibilityState !== "visible") return;
        if (Date.now() - last < REFRESH_MS) return;
        last = Date.now();
        fetchSubInfo(true);
    };
    setInterval(tick, 30 * 1000);
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") tick();
    });
}

/* ------------------------------------------------------------- re-render */

function renderAllDynamic() {
    if (!CTX) return;
    renderBrand();
    renderAnnouncement();
    renderOnlineBadge();
    renderCard();
    renderUserDetails();
    renderSubFormatMenu();
    if (configsView) configsView.rerender();
    if (appsView) appsView.rerender();
    if (usageView) usageView.rerender();
    if (vpnView) vpnView.rerender();
    if (pushView) pushView.rerender();
}

function renderOnlineBadge() {
    const badge = $("#online-badge");
    if (CTX.onlineCount > 0) {
        $("#online-count").textContent = locNum(CTX.onlineCount, lang);
        setHidden(badge, false);
    } else {
        setHidden(badge, true);
    }
}

/* --------------------------------------------------------- user details */

/** "Last online" / "Member since" / "Device limit" / "Lifetime used" grid. */
function renderUserDetails() {
    const row = $("#user-details");
    const online = parsePanelDate(CTX.onlineAt);
    const member = parsePanelDate(CTX.createdAt);
    const hasDeviceLimit = CTX.ipLimit > 0;
    const hasLifetime = CTX.lifetimeUsed > 0 && CTX.lifetimeUsed > CTX.usedTraffic;

    if (!online && !member && !hasDeviceLimit && !hasLifetime) {
        setHidden(row, true);
        return;
    }
    setHidden(row, false);

    const liveCell = $("#cell-last-online") || row.firstElementChild;
    const memberCell = $("#cell-member-since") || (liveCell && liveCell.nextElementSibling);
    const devCell = $("#cell-device-limit");
    const lifeCell = $("#cell-lifetime-used");
    const lastEl = $("#last-online");
    const memberEl = $("#member-since");

    if (online) {
        const fresh = Date.now() - online.getTime() < 30_000;
        lastEl.textContent = fresh
            ? t("online_just_now")
            : fmtRelative(online, lang);
    } else {
        lastEl.textContent = t("online_never");
    }
    if (member) {
        memberEl.textContent = fmtDate(member, lang);
    }
    if (liveCell) setHidden(liveCell, !online);
    if (memberCell) setHidden(memberCell, !member);

    if (devCell) {
        if (hasDeviceLimit) {
            const unit = fmtDevicesUnit(CTX.ipLimit, lang);
            const val = CTX.onlineCount > 0
                ? (lang === "fa"
                    ? `${locNum(CTX.onlineCount, lang)} از ${locNum(CTX.ipLimit, lang)} ${unit}`
                    : `${locNum(CTX.onlineCount, lang)} / ${locNum(CTX.ipLimit, lang)} ${unit}`)
                : `${locNum(CTX.ipLimit, lang)} ${unit}`;
            $("#device-limit-val").textContent = val;
            setHidden(devCell, false);
        } else {
            setHidden(devCell, true);
        }
    }

    if (lifeCell) {
        if (hasLifetime) {
            $("#lifetime-used-val").textContent = fmtBytesStr(CTX.lifetimeUsed, lang);
            setHidden(lifeCell, false);
        } else {
            setHidden(lifeCell, true);
        }
    }

    const visibleCells = [liveCell, memberCell, devCell, lifeCell].filter((el) => el && !el.hidden);
    visibleCells.forEach((el) => el.classList.remove("col-span-2"));
    if (visibleCells.length % 2 === 1) {
        visibleCells[visibleCells.length - 1].classList.add("col-span-2");
    }
}

/* -------------------------------------------------------------- bootstrap */

async function init() {
    try {
        CTX = readContext();
        STATE = deriveState(CTX);

        resolvePrefs();
        setTheme(theme, false);
        setLang(lang, false); // applies i18n and the first dynamic render

        wireMenus();
        wireSubFormatMenu();
        wireQrModal();
        wireCollapses();
        wireOffline();
        wireThemeWatcher();
        startRelativeTimeRefresh();

        try {
            pushView = mountPush({
                ctx: CTX,
                state: () => STATE,
                t,
                lang: () => lang,
                onCloseMenus: () => {
                    closeLangMenu();
                    closeThemeMenu();
                    closeSubFormatMenu(true);
                    if (configsView) configsView.close();
                    if (appsView) appsView.close();
                },
            });
        } catch (err) { console.error("[rebecca-sub] push failed:", err); }

        // Kick off non-blocking /info fetch to hydrate on_hold duration, ip_limit,
        // next_plans, lifetime usage, and live traffic/expiry state.
        fetchSubInfo(false);
        startInfoAutoRefresh();

        // Header copy-sub + sub-QR act on the subscription URL.
        $("#copy-sub").addEventListener("click", async (e) => {
            const btn = e.currentTarget;
            if (await copyText(CTX.subUrl)) flashCopied(btn, t);
            else toast(t("copy_failed"), "warn");
        });
        $("#sub-qr").addEventListener("click", () => openQr(t("subscription"), CTX.subUrl));

        const support = $("#support-link");
        if (CTX.supportUrl) {
            support.href = CTX.supportUrl;
            setHidden(support, false);
        }
        // External raw usage link — same endpoint `mountUsage` already polls
        // for the chart; expose it as a "View raw data" footer button.
        const usageLink = $("#usage-link");
        if (usageLink && CTX.usageUrl) {
            usageLink.href = CTX.usageUrl;
            setHidden(usageLink, false);
        }

        // Sections. Configs mounts synchronously; usage and VPN lazy-load via
        // IntersectionObserver (like apps). Each section is wrapped in its own
        // try/catch so a failure in one never blocks the others.
        try {
            configsView = mountConfigs({
                links: CTX.links,
                username: CTX.username,
                t,
                lang: () => lang,
                openQr,
                onCloseMenus: () => {
                    closeLangMenu();
                    closeThemeMenu();
                },
            });
        } catch (err) { console.error("[rebecca-sub] configs failed:", err); }

        // Lazy-mount usage dashboard when it scrolls near the viewport.
        const usageCard = $("#usage-card");
        const mountUsageOnce = () => {
            if (usageView) return;
            try {
                usageView = mountUsage({
                    ctx: CTX,
                    state: () => STATE,
                    t,
                    lang: () => lang,
                    onData: (snap) => {
                        usageSnapshot = snap || { daily: null, hourly: null };
                        renderReset();
                    },
                    onWorkingUrl: (workingUrl) => {
                        const link = $("#usage-link");
                        if (link && workingUrl) {
                            link.href = workingUrl;
                            setHidden(link, false);
                        }
                    },
                });
                usageView.start();
            } catch (err) { console.error("[rebecca-sub] usage failed:", err); }
        };
        const observeMount = (sentinel, mountFn) => {
            let done = false;
            let io = null;
            const trigger = () => {
                if (done) return;
                done = true;
                if (io) io.disconnect();
                window.removeEventListener("scroll", onScroll);
                mountFn();
            };
            const onScroll = () => {
                if (sentinel && sentinel.getBoundingClientRect().top <= (window.innerHeight || 900) + 250) {
                    trigger();
                }
            };
            if ("IntersectionObserver" in window && sentinel) {
                io = new IntersectionObserver((entries) => {
                    if (entries.some((e) => e.isIntersecting || e.boundingClientRect.top <= (window.innerHeight || 900) + 250)) {
                        trigger();
                    }
                }, { rootMargin: "250px" });
                io.observe(sentinel);
                window.addEventListener("scroll", onScroll, { passive: true });
            } else {
                trigger();
            }
        };
        observeMount($("#usage-sentinel"), mountUsageOnce);

        // Lazy-mount VPN card when it scrolls near (or past) the viewport.
        const mountVpnOnce = () => {
            if (vpnView) return;
            try {
                vpnView = mountVpn({
                    ctx: CTX,
                    ovpnLinks: CTX.ovpnLinks,
                    wgLinks: CTX.wgLinks,
                    awgLinks: CTX.awgLinks,
                    initialData: lastInfoData,
                    fetchInfo: () => fetchSubInfo(false),
                    onProtocols: (protos) => {
                        if (appsView && typeof appsView.setProtocols === "function") {
                            appsView.setProtocols(protos);
                        }
                    },
                    t,
                    lang: () => lang,
                });
                vpnView.start();
            } catch (err) { console.error("[rebecca-sub] vpn failed:", err); }
        };
        observeMount($("#vpn-sentinel"), mountVpnOnce);

        const hasXhttp = hasXhttpConfig(CTX.links);
        loadAppsCatalogue().then((apps) => {
            try {
                const initialVpn = vpnView && typeof vpnView.getActiveProtocols === "function"
                    ? vpnView.getActiveProtocols()
                    : collectVpnProtocols(CTX, lastInfoData);
                appsView = mountApps({
                    apps,
                    subUrl: CTX.subUrl,
                    username: CTX.username || CTX.brandName,
                    hasXhttp,
                    activeVpnProtocols: initialVpn,
                    lang: () => lang,
                    t,
                    onCloseMenus: () => {
                        closeLangMenu();
                        closeThemeMenu();
                        closeSubFormatMenu(true);
                        if (configsView) configsView.close();
                        if (pushView) pushView.close();
                    },
                });
            } catch (err) { console.error("[rebecca-sub] apps failed:", err); }
        });

        requestAnimationFrame(() => {
            revealAll();
            hideSplash();
        });
    } catch (err) {
        try { console.error("[rebecca-sub] init failed:", err); } catch (_) { /* ignore */ }
        showErrorBanner();
        hideSplash();
    }
}

if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", init);
    } else {
        init();
    }
}
