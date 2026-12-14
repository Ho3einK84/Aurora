/* ===========================================================================
   Aurora apps 2.0 — OS-grouped client catalogue with one-click direct binary
   downloads (4-layer resolution), architecture detection, smart XHTTP/VPN
   filtering, optional GitHub mirror support, and an all-versions modal.
   =========================================================================== */

import { utf8ToB64, escapeHtml, escapeAttr, fmtBytesStr } from "./format.js";
import { locNum } from "./i18n.js";
import { storeGet, storeSet } from "./store.js";
import { $, $$, setHidden, openDialog, closeDialog, copyText, toast, flashCopied, scrollTabIntoView } from "./ui.js";

const OS_ORDER = ["iOS", "Android", "Windows", "macOS", "Linux"];
const CACHE_PREFIX = "aurora_gh_rel:";
const CACHE_TTL_MS = 6 * 3600 * 1000;
const API_TIMEOUT_MS = 6000;

const IGNORED_ASSET_RE = /\.(?:sig|asc|sha256|sha512|blockmap|txt)$|SHA256SUMS/i;
const STORE_HOST_RE = /^(?:apps\.apple\.com|itunes\.apple\.com|play\.google\.com|f-droid\.org|apps\.microsoft\.com)$/i;
const DIRECT_BINARY_RE = /\/releases\/(?:latest\/)?download\/|\.(?:apk|exe|msi|dmg|pkg|zip|deb|rpm|appimage|run|tar\.gz|tar\.zst|ipa|msix)(?:[?#]|$)/i;

const OS_ICONS = {
    iOS: "ph-apple-logo",
    macOS: "ph-apple-logo",
    Android: "ph-android-logo",
    Windows: "ph-windows-logo",
    Linux: "ph-linux-logo",
};

const ARCH_LABELS = {
    arm64: "ARM64",
    x64: "x64 (64-bit)",
    x86_64: "x86_64",
    armv7: "ARMv7 (32-bit)",
    x86: "x86 (32-bit)",
    portable: "Portable (.zip)",
    appimage: "AppImage",
    rpm: "Fedora / RHEL (.rpm)",
    deb: "Debian / Ubuntu (.deb)",
    pkg: "Installer (.pkg)",
    default: "Universal / Default",
};

const inFlightReleases = new Map();

/* ----------------------------------------------------------- pure helpers */

function fillTpl(str, vars) {
    return String(str || "").replace(/\{(\w+)\}/g, (_, k) => (vars[k] != null ? String(vars[k]) : ""));
}

function isSafeHttpUrl(raw) {
    const s = String(raw || "").trim();
    if (!s || /[\u0000-\u001f\u007f]/.test(s)) return false;
    return /^https?:\/\//i.test(s);
}

/** True for Apple App Store, Google Play, F-Droid, or Microsoft Store URLs. */
export function isStoreUrl(url) {
    if (!isSafeHttpUrl(url)) return false;
    try {
        return STORE_HOST_RE.test(new URL(url).hostname);
    } catch (_) {
        return false;
    }
}

/** True when URL points directly at an installable binary / archive rather than a web page. */
export function isDirectBinaryUrl(url) {
    if (!isSafeHttpUrl(url)) return false;
    if (isStoreUrl(url)) return false;
    return DIRECT_BINARY_RE.test(url);
}

/**
 * Optionally rewrite GitHub release binary download URLs through an admin-configured
 * mirror (`window.AURORA_BRAND.githubProxy`). Leaves App Store, Google Play,
 * api.github.com, and non-GitHub hosts untouched.
 */
export function applyGithubProxy(url, proxyBase) {
    if (!isSafeHttpUrl(url)) return "";
    const proxy = String(proxyBase || "").trim();
    if (!proxy || !isSafeHttpUrl(proxy)) return url;
    try {
        const u = new URL(url);
        const host = u.hostname.toLowerCase();
        const isGhDownload =
            (host === "github.com" && /\/releases\/(?:latest\/)?download\//i.test(u.pathname)) ||
            host === "release-assets.githubusercontent.com" ||
            host === "objects.githubusercontent.com";
        if (!isGhDownload) return url;
        if (proxy.includes("{url_enc}")) {
            return proxy.replace(/\{url_enc\}/g, () => encodeURIComponent(url));
        }
        if (proxy.includes("{url}")) {
            return proxy.replace(/\{url\}/g, () => url);
        }
        return proxy.replace(/\/+$/, "") + "/" + url;
    } catch (_) {
        return url;
    }
}

/**
 * Expand the import URL template. Supported placeholders:
 *   {url} raw subscription URL · {url_enc} percent-encoded · {url_b64} base64
 *   {name} percent-encoded username (trailing `#{name}` omitted when empty)
 */
export function importUrl(template, subUrl, username) {
    const rawSub = String(subUrl || "");
    let b64 = "";
    try { b64 = utf8ToB64(rawSub); } catch (_) { /* leave empty */ }
    const nameStr = username == null ? "" : String(username).trim();
    const out = String(template || "").trim().replace(
        /#\{name\}$|\{(url_enc|url_b64|url|name)\}/g,
        (m, key) => {
            if (m === "#{name}") return nameStr ? `#${encodeURIComponent(nameStr)}` : "";
            if (key === "url_enc") return encodeURIComponent(rawSub);
            if (key === "url_b64") return b64;
            if (key === "url") return rawSub;
            if (key === "name") return encodeURIComponent(nameStr);
            return m;
        }
    );
    if (/^\s*(?:javascript|data|vbscript):/i.test(out)) return "";
    return out;
}

/**
 * Detect the visitor's actual OS (`iOS` | `Android` | `macOS` | `Windows` | `Linux` | `""`).
 * Returns `""` when the User-Agent does not identify a known OS so callers never falsely
 * label another OS as matching the user's current device.
 */
export function detectOsSync(uaInput, maxTouchPointsInput) {
    const ua = uaInput != null ? String(uaInput) : ((typeof navigator !== "undefined" && navigator.userAgent) || "");
    const touch = maxTouchPointsInput != null
        ? Number(maxTouchPointsInput) || 0
        : (typeof navigator !== "undefined" && typeof navigator.maxTouchPoints === "number" ? navigator.maxTouchPoints : 0);
    const isIpadDesktop = /mac/i.test(ua) && touch > 1;
    if (/iphone|ipad|ipod/i.test(ua) || isIpadDesktop) return "iOS";
    if (/android/i.test(ua)) return "Android";
    if (/mac/i.test(ua)) return "macOS";
    if (/win/i.test(ua)) return "Windows";
    if (/linux/i.test(ua)) return "Linux";
    return "";
}

/**
 * Synchronous best-effort CPU architecture guess (`arm64` | `x64` | `armv7` | `x86_64` | `x86` | `""`).
 * Accepts optional `ua` and `webglRenderer` for deterministic unit testing.
 */
export function detectArchSync(uaInput, webglRendererInput) {
    const ua = uaInput != null ? String(uaInput) : ((typeof navigator !== "undefined" && navigator.userAgent) || "");
    if (/aarch64|arm64|armv8/i.test(ua)) return "arm64";
    if (/armv7|armeabi/i.test(ua)) return "armv7";
    if (/android/i.test(ua)) {
        if (/x86_64|amd64/i.test(ua)) return "x86_64";
        return "";
    }
    if (/macintosh|mac os x/i.test(ua)) {
        // iPadOS Desktop Safari reports Macintosh UA with touch points > 1 — skip WebGL probing on iPad.
        if (uaInput == null && typeof navigator !== "undefined" && typeof navigator.maxTouchPoints === "number" && navigator.maxTouchPoints > 1) {
            return "";
        }
        let renderer = webglRendererInput != null ? String(webglRendererInput) : "";
        if (!renderer && typeof document !== "undefined") {
            try {
                const canvas = document.createElement("canvas");
                const gl = canvas.getContext("webgl") || canvas.getContext("experimental-webgl");
                if (gl) {
                    const ext = gl.getExtension("WEBGL_debug_renderer_info");
                    renderer = String(
                        (ext && gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) ||
                        gl.getParameter(gl.RENDERER) || ""
                    );
                    const lose = gl.getExtension("WEBGL_lose_context");
                    if (lose) lose.loseContext();
                }
            } catch (_) { /* WebGL unavailable */ }
        }
        if (/apple\s+(?:gpu|m\d)/i.test(renderer)) return "arm64";
        if (/intel|amd|radeon|nvidia/i.test(renderer)) return "x64";
        return "";
    }
    if (/win64|wow64|x86_64|amd64|x64/i.test(ua)) return "x64";
    if (/i[3-6]86|win32/i.test(ua)) return "x86";
    return "";
}

let resolvedArchPromise = null;

function detectArchAsync(initialGuess) {
    if (resolvedArchPromise) return resolvedArchPromise;
    resolvedArchPromise = (async () => {
        try {
            if (typeof navigator !== "undefined" && navigator.userAgentData && typeof navigator.userAgentData.getHighEntropyValues === "function") {
                const vals = await navigator.userAgentData.getHighEntropyValues(["architecture", "bitness"]);
                const arch = String(vals.architecture || "").toLowerCase();
                const bits = String(vals.bitness || "");
                const ua = navigator.userAgent || "";
                if (arch === "arm") {
                    return bits === "32" ? "armv7" : "arm64";
                }
                if (arch === "x86") {
                    if (bits === "32") return "x86";
                    return /android/i.test(ua) ? "x86_64" : "x64";
                }
            }
        } catch (_) { /* ignore */ }
        return initialGuess;
    })();
    return resolvedArchPromise;
}

/**
 * Pick the best entry from an arch-keyed map (`{ arm64, x64, armv7, x86_64, x86, default }`)
 * for the detected CPU architecture.
 */
export function pickArchEntry(map, arch) {
    if (!map || typeof map !== "object") return null;
    const order =
        arch === "arm64" ? ["arm64", "default", "x64"]
        : arch === "x64" ? ["x64", "default", "x86_64", "arm64"]
        : arch === "armv7" ? ["armv7", "default", "arm64"]
        : arch === "x86_64" ? ["x86_64", "x64", "default", "arm64"]
        : arch === "x86" ? ["x86", "default", "x64"]
        : ["default", "arm64", "x64", "armv7", "x86_64", "x86"];
    for (const key of order) {
        if (map[key]) return { key, value: map[key] };
    }
    const firstKey = Object.keys(map)[0];
    return firstKey ? { key: firstKey, value: map[firstKey] } : null;
}

/**
 * Match GitHub release assets against an OS's regex pattern map.
 * Skips signatures, checksums, and non-binary metadata files automatically.
 */
export function matchGithubAssets(assets, patterns) {
    const clean = (Array.isArray(assets) ? assets : []).filter((a) => {
        if (!a || !a.name) return false;
        const u = a.browser_download_url || a.url || "";
        return isSafeHttpUrl(u) && !IGNORED_ASSET_RE.test(a.name);
    });
    const byKey = {};
    const seenUrls = new Set();
    const list = [];
    for (const [key, pat] of Object.entries(patterns || {})) {
        if (!pat) continue;
        let re;
        try { re = new RegExp(pat); } catch (_) { continue; }
        const hit = clean.find((a) => re.test(a.name));
        if (hit) {
            const entry = {
                key,
                name: String(hit.name),
                url: String(hit.browser_download_url || hit.url),
                size: Number(hit.size) || 0,
            };
            byKey[key] = entry;
            if (!seenUrls.has(entry.url)) {
                seenUrls.add(entry.url);
                list.push(entry);
            }
        }
    }
    return { byKey, list };
}

function fileNameFromUrl(url) {
    try {
        const seg = new URL(url).pathname.split("/").pop() || "";
        return decodeURIComponent(seg);
    } catch (_) {
        return "";
    }
}

function hostFromUrl(url) {
    try {
        return new URL(url).hostname.replace(/^www\./i, "");
    } catch (_) {
        return "";
    }
}

function repoForOs(app, os) {
    if (!app || !app.github) return "";
    return (app.github.repos && app.github.repos[os]) || app.github.repo || "";
}

function githubPatternsForOs(app, os) {
    const patterns = app && app.github && app.github.assets && app.github.assets[os];
    return patterns && typeof patterns === "object" && Object.keys(patterns).length > 0 ? patterns : null;
}

function officialReleaseUrl(app, os) {
    if (app.releaseLinks && app.releaseLinks[os] && isSafeHttpUrl(app.releaseLinks[os])) {
        return app.releaseLinks[os];
    }
    const repo = repoForOs(app, os);
    if (repo) return `https://github.com/${repo}/releases/latest`;
    if (isSafeHttpUrl(app.link)) return app.link;
    return "";
}

function readCachedRelease(repo, storageGet, nowMs) {
    if (!repo) return null;
    try {
        const raw = storageGet(CACHE_PREFIX + repo);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.assets)) return null;
        if (nowMs - (Number(parsed.ts) || 0) > CACHE_TTL_MS) return null;
        return parsed;
    } catch (_) {
        return null;
    }
}

async function fetchLatestRelease(repo, opts) {
    const fetchFn = opts.fetchFn || (typeof fetch === "function" ? fetch : null);
    const storageGet = opts.storageGet || storeGet;
    const storageSet = opts.storageSet || storeSet;
    const nowMs = typeof opts.nowMs === "number" ? opts.nowMs : Date.now();
    const timeoutMs = typeof opts.timeoutMs === "number" ? opts.timeoutMs : API_TIMEOUT_MS;

    const cached = readCachedRelease(repo, storageGet, nowMs);
    if (cached) return { release: cached, fromCache: true };
    if (!fetchFn) return { release: null, fromCache: false };

    const dedupKey = opts.fetchFn ? null : repo;
    if (dedupKey && inFlightReleases.has(dedupKey)) {
        return inFlightReleases.get(dedupKey);
    }

    const p = (async () => {
        const ctrl = typeof AbortController === "function" ? new AbortController() : null;
        const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
        try {
            const res = await fetchFn(`https://api.github.com/repos/${repo}/releases/latest`, {
                headers: { Accept: "application/vnd.github+json" },
                signal: ctrl ? ctrl.signal : undefined,
            });
            if (!res || !res.ok) return { release: null, fromCache: false };
            const data = await res.json();
            if (!data || !Array.isArray(data.assets)) return { release: null, fromCache: false };
            const slim = {
                ts: nowMs,
                tag: String(data.tag_name || "").trim(),
                assets: data.assets
                    .filter((a) => a && a.name && a.browser_download_url && !IGNORED_ASSET_RE.test(a.name))
                    .map((a) => ({
                        name: String(a.name),
                        url: String(a.browser_download_url),
                        size: Number(a.size) || 0,
                    })),
            };
            storageSet(CACHE_PREFIX + repo, JSON.stringify(slim), { noCookie: true });
            return { release: slim, fromCache: false };
        } catch (_) {
            return { release: null, fromCache: false };
        } finally {
            if (timer) clearTimeout(timer);
            if (dedupKey && inFlightReleases.get(dedupKey) === p) {
                inFlightReleases.delete(dedupKey);
            }
        }
    })();

    if (dedupKey) inFlightReleases.set(dedupKey, p);
    return p;
}

function buildGithubResolved(release, patterns, arch, proxy, source) {
    if (!release) return null;
    const matched = matchGithubAssets(release.assets, patterns);
    const picked = pickArchEntry(matched.byKey, arch);
    if (picked && picked.value && isSafeHttpUrl(picked.value.url)) {
        return {
            url: applyGithubProxy(picked.value.url, proxy),
            rawUrl: picked.value.url,
            version: release.tag || "",
            size: picked.value.size || 0,
            arch: picked.key,
            fileName: picked.value.name || fileNameFromUrl(picked.value.url),
            source,
            matched,
        };
    }
    return null;
}

function resolveFallbackDownload(app, os, arch, proxy) {
    // Layer 3: Verified build-time binary fallback (rate-limit / offline resilient)
    const fb = app.fallbackDownloads && app.fallbackDownloads[os];
    if (fb && typeof fb === "object") {
        let chosen = null;
        let chosenArch = "default";
        if (fb.archUrls && typeof fb.archUrls === "object") {
            const picked = pickArchEntry(fb.archUrls, arch);
            if (picked && picked.value) {
                chosen = typeof picked.value === "string"
                    ? { url: picked.value, size: 0, name: fileNameFromUrl(picked.value) }
                    : picked.value;
                chosenArch = picked.key;
            }
        }
        if ((!chosen || !isSafeHttpUrl(chosen.url)) && isSafeHttpUrl(fb.url)) {
            chosen = { url: fb.url, size: Number(fb.size) || 0, name: fileNameFromUrl(fb.url) };
            chosenArch = "default";
        }
        if (chosen && isSafeHttpUrl(chosen.url)) {
            return {
                url: applyGithubProxy(chosen.url, proxy),
                rawUrl: chosen.url,
                version: String(fb.version || ""),
                size: Number(chosen.size) || 0,
                arch: chosenArch,
                fileName: chosen.name || fileNameFromUrl(chosen.url),
                source: "fallback",
            };
        }
    }

    // Ultimate fallback: app.link
    if (isSafeHttpUrl(app.link)) {
        const store = isStoreUrl(app.link);
        const direct = isDirectBinaryUrl(app.link);
        return {
            url: applyGithubProxy(app.link, proxy),
            rawUrl: app.link,
            version: "",
            size: 0,
            arch: "default",
            fileName: fileNameFromUrl(app.link),
            source: store ? "store" : direct ? "direct" : "page",
        };
    }
    return null;
}

/**
 * Synchronous fast-path download resolver (zero microtasks / awaits) so Layer-0
 * static/store links, Layer-1 cached GitHub releases, and non-GitHub fallbacks
 * trigger downloads strictly inside the user gesture (safe against iOS/macOS
 * Safari and WebView popup blockers). Returns `null` when an uncached Layer-2
 * GitHub API fetch is required (or when no valid URL exists).
 */
export function resolveSyncDownload(app, os, arch = "", opts = {}) {
    if (!app) return null;
    const proxy = opts.githubProxy || "";
    const storageGet = opts.storageGet || storeGet;
    const nowMs = typeof opts.nowMs === "number" ? opts.nowMs : Date.now();

    // Layer 0: Static direct URL or arch map (0ms, zero API calls)
    const staticEntry = app.downloadLinks && app.downloadLinks[os];
    if (staticEntry) {
        let rawUrl = "";
        let matchedArch = "default";
        if (typeof staticEntry === "string") {
            rawUrl = staticEntry;
        } else if (typeof staticEntry === "object") {
            const picked = pickArchEntry(staticEntry, arch);
            if (picked && typeof picked.value === "string") {
                rawUrl = picked.value;
                matchedArch = picked.key;
            }
        }
        if (isSafeHttpUrl(rawUrl)) {
            const store = isStoreUrl(rawUrl);
            const direct = isDirectBinaryUrl(rawUrl);
            return {
                url: applyGithubProxy(rawUrl, proxy),
                rawUrl,
                version: "",
                size: 0,
                arch: matchedArch,
                fileName: fileNameFromUrl(rawUrl),
                source: store ? "store" : direct ? "direct" : "page",
            };
        }
    }

    // Layer 1: 6-hour cached GitHub Latest Release
    const repo = repoForOs(app, os);
    const patterns = githubPatternsForOs(app, os);
    if (repo && patterns) {
        const cached = readCachedRelease(repo, storageGet, nowMs);
        if (!cached) return null; // Uncached → needs async Layer-2 GitHub API fetch
        const hit = buildGithubResolved(cached, patterns, arch, proxy, "cache");
        if (hit) return hit;
        // Cached release matched 0 assets for this OS → fall back synchronously
        return resolveFallbackDownload(app, os, arch, proxy);
    }

    // Non-GitHub app: Layer 3 fallback / app.link synchronously
    return resolveFallbackDownload(app, os, arch, proxy);
}

/**
 * 4-Layer Smart Download Resolver:
 *   Layer 0 — static direct binary / store link (`downloadLinks[os]`)
 *   Layer 1 — 6-hour cached GitHub Latest Release (`aurora_gh_rel:<repo>`)
 *   Layer 2 — live GitHub Latest Release API (6s timeout + in-flight dedup)
 *   Layer 3 — build-time verified binary fallback (`fallbackDownloads[os]`)
 *             or ultimate fallback (`app.link`).
 */
export async function resolveAppDownload(app, os, arch = "", opts = {}) {
    if (!app) return null;
    const syncHit = resolveSyncDownload(app, os, arch, opts);
    if (syncHit) return syncHit;

    const proxy = opts.githubProxy || "";
    const repo = repoForOs(app, os);
    const patterns = githubPatternsForOs(app, os);
    if (repo && patterns) {
        const { release, fromCache } = await fetchLatestRelease(repo, opts);
        const hit = buildGithubResolved(release, patterns, arch, proxy, fromCache ? "cache" : "github");
        if (hit) return hit;
    }

    return resolveFallbackDownload(app, os, arch, proxy);
}

function labelForVariantKey(key, fileName) {
    if (ARCH_LABELS[key]) {
        if (key === "default" && fileName) {
            if (/universal|_android_arm\.apk$/i.test(fileName)) return "Universal";
            if (/arm64|aarch64/i.test(fileName)) return "ARM64";
            if (/(?:^|[-_.])(?:x64|amd64|x86_64)(?:[-_.]|$)|(?:win|windows|linux|macos)[-_]?64(?:[-_.]|$)/i.test(fileName)) {
                return "x64 (64-bit)";
            }
        }
        return ARCH_LABELS[key];
    }
    return key;
}

function defaultLabelForUrl(url, kind, os, appName) {
    if (kind === "store") {
        if (/apple\.com/i.test(url)) return "App Store";
        if (/play\.google\.com/i.test(url)) return "Google Play";
        if (/f-droid\.org/i.test(url)) return "F-Droid";
        if (/apps\.microsoft\.com/i.test(url)) return "Microsoft Store";
        return os === "iOS" || os === "macOS" ? "App Store" : "Google Play";
    }
    const fname = fileNameFromUrl(url);
    if (fname && kind === "direct") return fname;
    const host = hostFromUrl(url);
    if (appName && host) return `${appName} (${host})`;
    return fname || host || appName || "";
}

/**
 * Build the deduplicated list of download options shown inside `#app-modal`
 * for `app` on `os`, combining live/cached GitHub assets (or verified fallbacks)
 * with any static `downloadLinks`, `variants`, and legacy `app.link`.
 */
export function collectAppVariants(app, os, arch = "", opts = {}) {
    const proxy = opts.githubProxy || "";
    const storageGet = opts.storageGet || storeGet;
    const nowMs = typeof opts.nowMs === "number" ? opts.nowMs : Date.now();
    const liveRelease = opts.release || null;
    const forCurrentDevice = opts.forCurrentDevice !== false;

    const items = [];
    const seen = new Set();
    let version = "";
    let bestUrl = "";

    const pushItem = (item) => {
        if (!item || !isSafeHttpUrl(item.rawUrl)) return;
        if (seen.has(item.rawUrl)) return;
        seen.add(item.rawUrl);
        const isPrimary = Boolean(item.best);
        items.push({
            ...item,
            best: Boolean(forCurrentDevice && isPrimary),
            _primary: isPrimary,
            url: applyGithubProxy(item.rawUrl, proxy),
        });
    };

    // 1. Live or cached GitHub release assets (fall back to verified fallbackDownloads if 0 assets match)
    const repo = repoForOs(app, os);
    const patterns = githubPatternsForOs(app, os);
    if (repo && patterns) {
        const rel = liveRelease || readCachedRelease(repo, storageGet, nowMs);
        const liveMatched = rel ? matchGithubAssets(rel.assets, patterns) : null;
        if (rel && liveMatched && liveMatched.list.length > 0) {
            version = rel.tag || "";
            const picked = pickArchEntry(liveMatched.byKey, arch);
            bestUrl = picked && picked.value ? picked.value.url : "";
            for (const entry of liveMatched.list) {
                pushItem({
                    key: entry.key,
                    label: labelForVariantKey(entry.key, entry.name),
                    fileName: entry.name,
                    rawUrl: entry.url,
                    size: entry.size || 0,
                    kind: "direct",
                    best: entry.url === bestUrl,
                });
            }
        } else {
            // Instant fallback variants from build-time verified fallbackDownloads
            const fb = app.fallbackDownloads && app.fallbackDownloads[os];
            if (fb && typeof fb === "object") {
                version = String(fb.version || "");
                if (fb.archUrls && typeof fb.archUrls === "object") {
                    const picked = pickArchEntry(fb.archUrls, arch);
                    bestUrl = picked && picked.value
                        ? (typeof picked.value === "string" ? picked.value : picked.value.url || "")
                        : "";
                    for (const [k, v] of Object.entries(fb.archUrls)) {
                        const rawUrl = typeof v === "string" ? v : (v && v.url);
                        const name = (typeof v === "object" && v && v.name) || fileNameFromUrl(rawUrl);
                        const size = (typeof v === "object" && v && Number(v.size)) || 0;
                        pushItem({
                            key: k,
                            label: labelForVariantKey(k, name),
                            fileName: name,
                            rawUrl,
                            size,
                            kind: "direct",
                            best: rawUrl === bestUrl,
                        });
                    }
                } else if (isSafeHttpUrl(fb.url)) {
                    bestUrl = fb.url;
                    pushItem({
                        key: "default",
                        label: labelForVariantKey("default", fileNameFromUrl(fb.url)),
                        fileName: fileNameFromUrl(fb.url),
                        rawUrl: fb.url,
                        size: Number(fb.size) || 0,
                        kind: "direct",
                        best: true,
                    });
                }
            }
        }
    }

    // 2. Explicit static variants (for Layer-0 apps or extra Store links on GitHub apps)
    const staticVars = app.variants && Array.isArray(app.variants[os]) ? app.variants[os] : [];
    let staticBestUrl = "";
    const staticDl = app.downloadLinks && app.downloadLinks[os];
    if (typeof staticDl === "string") {
        staticBestUrl = staticDl;
    } else if (staticDl && typeof staticDl === "object") {
        const picked = pickArchEntry(staticDl, arch);
        if (picked && typeof picked.value === "string") staticBestUrl = picked.value;
    }

    for (const v of staticVars) {
        if (!v || !isSafeHttpUrl(v.url)) continue;
        const kind = v.kind || (isStoreUrl(v.url) ? "store" : isDirectBinaryUrl(v.url) ? "direct" : "page");
        pushItem({
            key: v.arch || "",
            label: v.label || defaultLabelForUrl(v.url, kind, os, app.name),
            fileName: kind === "direct" ? fileNameFromUrl(v.url) : "",
            rawUrl: v.url,
            size: Number(v.size) || 0,
            kind,
            best: !bestUrl && staticBestUrl === v.url,
        });
    }

    // 3. Static downloadLinks fallback if not already added via variants
    if (typeof staticDl === "string" && isSafeHttpUrl(staticDl)) {
        const kind = isStoreUrl(staticDl) ? "store" : isDirectBinaryUrl(staticDl) ? "direct" : "page";
        pushItem({
            key: "default",
            label: defaultLabelForUrl(staticDl, kind, os, app.name),
            fileName: kind === "direct" ? fileNameFromUrl(staticDl) : "",
            rawUrl: staticDl,
            size: 0,
            kind,
            best: !bestUrl && items.length === 0,
        });
    } else if (staticDl && typeof staticDl === "object") {
        for (const [k, u] of Object.entries(staticDl)) {
            if (!isSafeHttpUrl(u)) continue;
            const kind = isStoreUrl(u) ? "store" : isDirectBinaryUrl(u) ? "direct" : "page";
            pushItem({
                key: k,
                label: kind === "direct" ? labelForVariantKey(k, fileNameFromUrl(u)) : defaultLabelForUrl(u, kind, os, app.name),
                fileName: kind === "direct" ? fileNameFromUrl(u) : "",
                rawUrl: u,
                size: 0,
                kind,
                best: !bestUrl && staticBestUrl === u,
            });
        }
    }

    // 4. Legacy custom `window.AURORA_APPS` fallback when only `app.link` is provided
    if (items.length === 0 && isSafeHttpUrl(app.link)) {
        const kind = isStoreUrl(app.link) ? "store" : isDirectBinaryUrl(app.link) ? "direct" : "page";
        pushItem({
            key: "default",
            label: defaultLabelForUrl(app.link, kind, os, app.name),
            fileName: kind === "direct" ? fileNameFromUrl(app.link) : "",
            rawUrl: app.link,
            size: 0,
            kind,
            best: true,
        });
    }

    // Bubble the primary/default variant to the top while preserving relative order of the rest.
    items.sort((a, b) => (a._primary === b._primary ? 0 : a._primary ? -1 : 1));
    const cleanItems = items.map(({ _primary, ...rest }) => rest);
    return { version, items: cleanItems, hasGithub: Boolean(repo && patterns) };
}

/**
 * Filter & sort apps for `os` based on XHTTP presence and active VPN protocols.
 * Traditional VPN apps (`category === "vpn"`) stay hidden unless the user's
 * subscription includes a matching VPN protocol OR `showAllVpn` is toggled on.
 */
export function filterAndSortApps(apps, os, opts = {}) {
    const hasXhttp = Boolean(opts.hasXhttp);
    const activeVpn = opts.activeVpnProtocols instanceof Set
        ? opts.activeVpnProtocols
        : new Set(Array.isArray(opts.activeVpnProtocols) ? opts.activeVpnProtocols : []);
    const showAllVpn = Boolean(opts.showAllVpn);

    const forOs = (apps || []).filter((a) => a && a.name && a.ShowInMenu !== false && (a.os || []).includes(os));
    const shown = [];
    let hiddenVpnCount = 0;
    let totalExtraVpnCount = 0;

    for (let i = 0; i < forOs.length; i++) {
        const app = forOs[i];
        const isVpn = app.category === "vpn";
        const protos = Array.isArray(app.vpnProtocols) ? app.vpnProtocols : [];
        const matchesVpn = isVpn && protos.some((p) => activeVpn.has(p));

        if (isVpn && !matchesVpn) {
            totalExtraVpnCount++;
            if (!showAllVpn) {
                hiddenVpnCount++;
                continue;
            }
        }
        shown.push({ app, idx: i, isVpn, matchesVpn });
    }

    shown.sort((a, b) => {
        const rank = (x) => {
            if (!x.isVpn) {
                if (hasXhttp && x.app.xhttp === false) return 3;
                return x.app.recommended ? 0 : 1;
            }
            return x.matchesVpn ? 2 : 4;
        };
        const ra = rank(a);
        const rb = rank(b);
        return ra !== rb ? ra - rb : a.idx - b.idx;
    });

    return {
        shown: shown.map((x) => x.app),
        hiddenVpnCount,
        totalExtraVpnCount,
    };
}

/* ------------------------------------------------------------------ mount */

/**
 * Mount the Recommended Apps section. `deps`:
 *   apps: []                 — bundled or remote catalogue
 *   subUrl, username         — for deep links
 *   hasXhttp                 — true if subscription contains XHTTP configs
 *   activeVpnProtocols       — Set/Array of active VPN protocol IDs ("ovpn", "wg", "awg", "anyconnect")
 *   githubProxy              — optional mirror base URL for GitHub binary downloads
 *   onCloseMenus             — optional callback to close open top-bar menus/modals
 *   t(key), lang()           — i18n accessors
 * Returns { rerender, setProtocols, close }.
 */
export function mountApps(deps) {
    const { t } = deps;
    const lang = typeof deps.lang === "function" ? deps.lang : () => "en";
    const apps = (deps.apps || []).filter((a) => a && a.name && a.ShowInMenu !== false);
    const card = $("#apps-card");
    if (!apps.length || !card) {
        return { rerender() {}, setProtocols() {}, close() {} };
    }

    const present = new Set();
    apps.forEach((a) => (a.os || []).forEach((o) => present.add(o)));
    const osList = OS_ORDER.filter((o) => present.has(o))
        .concat([...present].filter((o) => !OS_ORDER.includes(o)));

    const nativeOs = detectOsSync();
    let activeOs = osList.includes(nativeOs) ? nativeOs : (osList[0] || "");
    let detectedArch = !nativeOs || nativeOs === "iOS" ? "" : detectArchSync();
    let hasXhttp = Boolean(deps.hasXhttp);
    let activeVpnProtocols = new Set(deps.activeVpnProtocols || []);
    let showAllVpn = false;
    let rendered = false;
    let activeModalApp = null;
    let modalRefreshToken = 0;
    let modalRenderSig = "";

    // Only apply host CPU architecture when downloading for the host's own OS
    // (an Android ARM64 user viewing the Windows tab should get Windows x64 default, not ARM64!).
    const effectiveArch = () => (nativeOs && activeOs === nativeOs ? detectedArch : "");

    // Upgrade architecture detection asynchronously via User-Agent Client Hints
    // (zero network requests; only reads browser's local entropy values; skipped on iOS).
    if (nativeOs && nativeOs !== "iOS") {
        detectArchAsync(detectedArch).then((nextArch) => {
            if (nextArch && nextArch !== detectedArch) {
                detectedArch = nextArch;
                if (activeModalApp && modal && modal.open && !modal.hasAttribute("data-closing") && activeOs === nativeOs) {
                    renderAppModal(activeModalApp);
                }
            }
        });
    }

    setHidden(card, false);
    const tabsEl = $("#os-tabs");
    const listEl = $("#apps-list");
    const vpnToggleWrap = $("#apps-vpn-toggle");
    const modal = $("#app-modal");
    const modalClose = $("#app-modal-close");
    const modalIcon = $("#app-modal-icon");
    const modalTitle = $("#app-modal-title");
    const modalBadges = $("#app-modal-badges");
    const modalMeta = $("#app-modal-meta");
    const modalBody = $("#app-modal-body");

    if (modalClose && modal) {
        modalClose.addEventListener("click", () => closeDialog(modal));
    }

    function getGithubProxy() {
        if (deps.githubProxy != null) return String(deps.githubProxy || "").trim();
        const brand = typeof window !== "undefined" && window.AURORA_BRAND;
        return brand && typeof brand.githubProxy === "string" ? brand.githubProxy.trim() : "";
    }

    function triggerDownload(resolved, appName) {
        if (!resolved || !isSafeHttpUrl(resolved.url)) {
            toast(t("download_failed"), "error");
            return;
        }
        const isBinary = resolved.source !== "store" && resolved.source !== "page" &&
            isDirectBinaryUrl(resolved.rawUrl || resolved.url);
        const a = document.createElement("a");
        a.href = resolved.url;
        a.rel = "noopener noreferrer";
        if (!isBinary) {
            a.target = "_blank";
        }
        a.style.display = "none";
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);

        if (isBinary) {
            const ver = resolved.version ? resolved.version.replace(/^v/i, "") : "";
            const msg = ver
                ? fillTpl(t("app_downloading_ver"), { name: appName, ver: locNum(ver, lang()) })
                : fillTpl(t("app_downloading"), { name: appName });
            toast(msg, "info");
        }
    }

    function handleQuickDownload(app, btn) {
        if (!app || (btn && btn.dataset.busy === "1")) return;
        if (typeof deps.onCloseMenus === "function") deps.onCloseMenus();
        const targetOs = activeOs;
        const targetArch = effectiveArch();
        const proxy = getGithubProxy();

        // Fast synchronous path (Layer 0 static/store, Layer 1 cached GitHub, or non-GitHub fallback):
        // calls a.click() strictly inside the user gesture (safe against iOS/macOS Safari popup blockers).
        const syncResolved = resolveSyncDownload(app, targetOs, targetArch, { githubProxy: proxy });
        if (syncResolved) {
            triggerDownload(syncResolved, app.name);
            return;
        }

        const repo = repoForOs(app, targetOs);
        const hasGhAssets = Boolean(repo && githubPatternsForOs(app, targetOs));
        if (!hasGhAssets) {
            toast(t("download_failed"), "error");
            return;
        }

        let origHtml = "";
        let origLabel = "";
        let origTitle = "";
        if (btn) {
            btn.dataset.busy = "1";
            btn.disabled = true;
            btn.setAttribute("aria-busy", "true");
            origHtml = btn.innerHTML;
            origLabel = btn.getAttribute("aria-label") || "";
            origTitle = btn.getAttribute("title") || "";
            const resolvingText = t("app_resolving");
            btn.setAttribute("aria-label", resolvingText);
            btn.setAttribute("title", resolvingText);
            const hasLabelSpan = Boolean(btn.querySelector("span"));
            btn.innerHTML = hasLabelSpan
                ? `<span class="alerts-spinner"></span><span>${escapeHtml(resolvingText)}</span>`
                : `<span class="alerts-spinner"></span>`;
        }

        resolveAppDownload(app, targetOs, targetArch, { githubProxy: proxy })
            .then((resolved) => {
                triggerDownload(resolved, app.name);
            })
            .catch(() => {
                toast(t("download_failed"), "error");
            })
            .finally(() => {
                if (btn) {
                    delete btn.dataset.busy;
                    btn.disabled = false;
                    btn.removeAttribute("aria-busy");
                    btn.setAttribute("aria-label", origLabel);
                    btn.setAttribute("title", origTitle);
                    btn.innerHTML = origHtml;
                }
            });
    }

    function renderTabs(smooth = false) {
        tabsEl.innerHTML = osList.map((os) =>
            `<button type="button" role="tab" class="os-tab${os === activeOs ? " active" : ""}" ` +
            `aria-selected="${os === activeOs}" data-os="${escapeAttr(os)}">` +
            `<i class="ph ${OS_ICONS[os] || "ph-device-mobile"} text-base"></i>` +
            `<span>${escapeHtml(os)}</span></button>`
        ).join("");
        $$("[data-os]", tabsEl).forEach((btn) => {
            btn.addEventListener("click", () => {
                activeOs = btn.getAttribute("data-os");
                renderTabs(true);
                renderList();
                listEl.scrollTop = 0;
            });
        });
        const activeBtn = tabsEl.querySelector(".os-tab.active");
        if (activeBtn) scrollTabIntoView(tabsEl, activeBtn, smooth);
    }

    function appTile(app) {
        const letter = escapeHtml(String(app.name).trim().charAt(0).toUpperCase() || "?");
        const tile = `<div class="app-tile grid h-9 w-9 shrink-0 place-items-center rounded-lg border border-base-content/10 ` +
            `bg-base-content/[0.06] text-sm font-semibold text-base-content/85">${letter}</div>`;
        const imgUrl = typeof app.image === "string" ? app.image.trim() : "";
        if (!imgUrl || !/^(?:https?:\/\/|data:image\/|\/(?!\/))/i.test(imgUrl)) return tile;
        return `<div class="relative h-9 w-9 shrink-0" data-app-tile>` +
            `<img src="${escapeAttr(imgUrl)}" alt="" width="36" height="36" loading="lazy" decoding="async" ` +
            `class="h-9 w-9 rounded-lg bg-base-100/50 object-contain p-1" />` +
            `${tile}</div>`;
    }

    function wireTiles(root) {
        $$("[data-app-tile]", root).forEach((wrap) => {
            const img = wrap.querySelector("img");
            const fallback = wrap.querySelector(".app-tile");
            if (!img || !fallback) return;
            const showFallback = () => {
                img.style.display = "none";
                fallback.style.display = "";
            };
            fallback.style.display = "none";
            fallback.style.position = "absolute";
            fallback.style.inset = "0";
            if (img.complete && img.naturalWidth === 0) {
                showFallback();
            } else {
                img.addEventListener("error", showFallback, { once: true });
            }
        });
    }

    function renderAppModal(app, liveRelease = null) {
        if (!modal || !modalBody || !app) return;
        const token = ++modalRefreshToken;
        const osAtRender = activeOs;
        const lg = lang();
        const proxy = getGithubProxy();
        const scheme = app.urlScheme ? importUrl(app.urlScheme, deps.subUrl, deps.username) : "";
        const isCurrentDevice = Boolean(nativeOs) && osAtRender === nativeOs;
        const { version, items, hasGithub } = collectAppVariants(app, osAtRender, effectiveArch(), {
            githubProxy: proxy,
            release: liveRelease,
            forCurrentDevice: isCurrentDevice,
        });
        const releasePage = officialReleaseUrl(app, osAtRender);

        // Skip redundant DOM rebuild when a background GitHub refresh matches the
        // already-rendered fallback list (prevents focus loss & modal flicker).
        const nextSig = JSON.stringify([
            lg, osAtRender, isCurrentDevice, app.id || app.name, version, scheme, releasePage,
            items.map((it) => [it.rawUrl, it.size, it.best]),
        ]);
        if (liveRelease && nextSig === modalRenderSig) return;
        modalRenderSig = nextSig;

        if (modalIcon) {
            modalIcon.textContent = String(app.name).trim().charAt(0).toUpperCase() || "?";
        }
        if (modalTitle) {
            const titleSpan = modalTitle.querySelector("span");
            if (titleSpan) titleSpan.textContent = app.name;
            else modalTitle.textContent = app.name;
        }
        if (modalBadges) {
            const badgeItems = [];
            if (app.recommended && !(app.xhttp === false && hasXhttp)) {
                badgeItems.push(`<span class="app-badge app-badge-rec">${escapeHtml(t("app_recommended"))}</span>`);
            }
            if (app.paid) {
                badgeItems.push(`<span class="app-badge app-badge-paid">${escapeHtml(t("app_paid"))}</span>`);
            }
            modalBadges.innerHTML = badgeItems.join("");
            setHidden(modalBadges, badgeItems.length === 0);
        }
        if (modalMeta) {
            const osPart = `<span class="inline-flex items-center gap-1">` +
                `<i class="ph ${OS_ICONS[osAtRender] || "ph-device-mobile"} text-xs opacity-80"></i>` +
                `<span dir="ltr">${escapeHtml(osAtRender)}</span></span>`;
            const verText = version ? (version.startsWith("v") ? version : `v${version}`) : "";
            const verPart = verText
                ? `<span aria-hidden="true" class="opacity-45">·</span>` +
                  `<span class="tabular-nums" dir="ltr">${escapeHtml(verText)}</span>`
                : "";
            modalMeta.innerHTML = osPart + verPart;
        }

        const warnHtml = app.xhttp === false && hasXhttp
            ? `<div class="flex items-start gap-2 rounded-xl border border-warning/25 bg-warning/10 px-3 py-2 text-xs text-warning">` +
                  `<i class="ph ph-warning-circle mt-0.5 shrink-0 text-base"></i>` +
                  `<span>${escapeHtml(t("app_xhttp_warn"))}</span>` +
              `</div>`
            : "";

        const actionBarHtml = scheme
            ? `<div class="flex items-center gap-2">` +
                  `<a class="btn btn-primary btn-aurora-cta h-10 flex-1 gap-1.5 rounded-xl text-xs font-semibold sm:text-sm" href="${escapeAttr(scheme)}">` +
                      `<i class="ph ph-link-simple text-base"></i>` +
                      `<span>${escapeHtml(t("add"))}</span>` +
                  `</a>` +
                  `<button id="app-modal-copy" type="button" class="btn btn-ghost glass h-10 flex-1 gap-1.5 rounded-xl text-xs font-medium sm:text-sm">` +
                      `<i class="ph ph-copy text-base"></i>` +
                      `<span data-i18n-dyn="copy_sub">${escapeHtml(t("copy_sub"))}</span>` +
                  `</button>` +
              `</div>`
            : app.category !== "vpn"
                ? `<div class="sub-tile flex items-center justify-between gap-2.5 rounded-xl px-3 py-2.5">` +
                      `<span class="flex min-w-0 items-center gap-2 text-xs text-base-content/75">` +
                          `<i class="ph ph-info shrink-0 text-base text-primary"></i>` +
                          `<span class="leading-snug">${escapeHtml(t("app_copy_paste_hint"))}</span>` +
                      `</span>` +
                      `<button id="app-modal-copy" type="button" class="btn btn-primary btn-sm h-8 min-h-0 shrink-0 gap-1.5 rounded-lg px-2.5 text-xs font-medium">` +
                          `<i class="ph ph-copy text-sm"></i>` +
                          `<span data-i18n-dyn="copy_sub">${escapeHtml(t("copy_sub"))}</span>` +
                      `</button>` +
                  `</div>`
                : "";

        const variantsHtml = items.length
            ? `<div class="space-y-2">` +
                  `<div class="flex items-center justify-between px-0.5">` +
                      `<p class="text-[11px] font-semibold uppercase tracking-wide text-base-content/50">${escapeHtml(t("app_all_downloads"))}</p>` +
                      (version
                          ? `<span class="inline-flex items-center gap-1 text-[11px] font-medium text-base-content/60 tabular-nums" dir="ltr" ` +
                                `title="${escapeAttr(t("app_latest_ver"))}" aria-label="${escapeAttr(t("app_latest_ver") + " " + version)}">` +
                                `<i class="ph ph-tag text-xs text-primary"></i>${escapeHtml(version)}</span>`
                          : "") +
                  `</div>` +
                  `<div class="space-y-1.5">` +
                  items.map((item, idx) => {
                      const isStore = item.kind === "store";
                      const isPage = item.kind === "page";
                      const isExternal = isStore || isPage;
                      const iconCls = isStore
                          ? (/apple\.com/i.test(item.rawUrl) ? "ph-app-store-logo" : "ph-google-play-logo")
                          : isPage
                              ? "ph-globe"
                              : "ph-package";
                      const sizeStr = item.size > 0 ? fmtBytesStr(item.size, lg) : "";
                      const subHtml = item.fileName
                          ? `<p class="mt-0.5 flex items-center gap-1.5 text-[11px] text-base-content/50">` +
                                `<span class="min-w-0 truncate font-mono" dir="ltr">${escapeHtml(item.fileName)}</span>` +
                                (sizeStr ? `<span class="shrink-0 opacity-50">·</span><span class="shrink-0 font-medium tabular-nums">${escapeHtml(sizeStr)}</span>` : "") +
                            `</p>`
                          : `<p class="mt-0.5 text-[11px] text-base-content/50">${escapeHtml(isStore ? t("app_store_dl") : isPage ? t("app_official_releases") : t("app_direct_dl"))}</p>`;
                      return `<button type="button" data-variant-idx="${idx}" ` +
                          `class="app-dl-item sub-tile row-hover flex w-full cursor-pointer items-center gap-2.5 rounded-xl px-3 py-2.5 text-start${item.best ? " is-best" : ""}">` +
                          `<span class="grid h-8 w-8 shrink-0 place-items-center rounded-lg ${item.best ? "bg-primary/15 text-primary" : "bg-base-content/[0.06] text-base-content/65"}">` +
                              `<i class="ph ${iconCls} text-base"></i>` +
                          `</span>` +
                          `<div class="min-w-0 flex-1">` +
                              `<div class="flex flex-wrap items-center gap-1.5">` +
                                  `<span class="truncate text-xs font-semibold text-base-content sm:text-[13px]" dir="auto">${escapeHtml(item.label)}</span>` +
                                  (item.best
                                      ? `<span class="app-badge app-badge-rec">${escapeHtml(t("app_for_device"))}</span>`
                                      : "") +
                              `</div>` +
                              subHtml +
                          `</div>` +
                          `<span class="grid h-8 w-8 shrink-0 place-items-center rounded-lg ${item.best ? "bg-primary text-primary-content" : "bg-base-content/[0.07] text-base-content/75"}">` +
                              `<i class="ph ${isExternal ? "ph-arrow-square-out" : "ph-download-simple"} text-base"></i>` +
                          `</span>` +
                      `</button>`;
                  }).join("") +
                  `</div>` +
              `</div>`
            : "";

        const footerLinkHtml = releasePage
            ? `<div class="pt-1 text-center">` +
                  `<a class="inline-flex items-center gap-1.5 text-xs font-medium text-base-content/55 transition-colors hover:text-primary" ` +
                      `href="${escapeAttr(releasePage)}" target="_blank" rel="noopener noreferrer">` +
                      `<i class="ph ph-arrow-square-out text-sm"></i>` +
                      `<span>${escapeHtml(t("app_official_releases"))}</span>` +
                  `</a>` +
              `</div>`
            : "";

        modalBody.innerHTML = warnHtml + actionBarHtml + variantsHtml + footerLinkHtml;

        const copyBtn = $("#app-modal-copy", modalBody);
        if (copyBtn) {
            copyBtn.addEventListener("click", async () => {
                if (await copyText(deps.subUrl)) {
                    flashCopied(copyBtn, t);
                    toast(t("copied"));
                } else {
                    toast(t("copy_failed"), "warn");
                }
            });
        }

        $$("[data-variant-idx]", modalBody).forEach((btn) => {
            btn.addEventListener("click", () => {
                const idx = parseInt(btn.getAttribute("data-variant-idx"), 10);
                const item = items[idx];
                if (!item) return;
                triggerDownload({
                    url: item.url,
                    rawUrl: item.rawUrl,
                    version,
                    size: item.size,
                    fileName: item.fileName,
                    source: item.kind === "store" ? "store" : item.kind === "direct" ? "direct" : "page",
                }, app.name);
            });
        });

        // Silently refresh latest GitHub release in background if not yet cached
        if (hasGithub && !liveRelease) {
            const repo = repoForOs(app, osAtRender);
            if (!readCachedRelease(repo, storeGet, Date.now())) {
                fetchLatestRelease(repo, {}).then(({ release }) => {
                    if (
                        release &&
                        token === modalRefreshToken &&
                        osAtRender === activeOs &&
                        modal.open &&
                        !modal.hasAttribute("data-closing") &&
                        activeModalApp === app
                    ) {
                        renderAppModal(app, release);
                    }
                });
            }
        }
    }

    function openAppModal(app) {
        if (!modal || !app) return;
        if (typeof deps.onCloseMenus === "function") deps.onCloseMenus();
        activeModalApp = app;
        modalRenderSig = "";
        renderAppModal(app);
        openDialog(modal);
    }

    function renderList() {
        const { shown, hiddenVpnCount, totalExtraVpnCount } = filterAndSortApps(apps, activeOs, {
            hasXhttp,
            activeVpnProtocols,
            showAllVpn,
        });

        listEl.innerHTML = shown.map((app, i) => {
            const scheme = app.urlScheme ? importUrl(app.urlScheme, deps.subUrl, deps.username) : "";
            const isXhttpLimited = app.xhttp === false && hasXhttp;
            const subtitle = isXhttpLimited
                ? t("app_xhttp_warn")
                : scheme
                    ? t("tap_to_add")
                    : app.category === "vpn"
                        ? t("download")
                        : t("app_copy_paste_hint");

            const badges = [];
            if (app.recommended && !isXhttpLimited) {
                badges.push(
                    `<span class="app-rec-star" title="${escapeAttr(t("app_recommended"))}" aria-label="${escapeAttr(t("app_recommended"))}">` +
                    `<i class="ph ph-star"></i></span>`
                );
            }
            if (app.paid) {
                badges.push(`<span class="app-badge app-badge-paid">${escapeHtml(t("app_paid"))}</span>`);
            }

            const hasDirectOrGh = Boolean(
                (app.downloadLinks && app.downloadLinks[activeOs]) ||
                (app.github && app.github.assets && app.github.assets[activeOs]) ||
                (app.fallbackDownloads && app.fallbackDownloads[activeOs]) ||
                isSafeHttpUrl(app.link)
            );
            const staticUrl = app.downloadLinks && app.downloadLinks[activeOs];
            const isExternalOnly = typeof staticUrl === "string" && !isDirectBinaryUrl(staticUrl) &&
                !(app.variants && app.variants[activeOs] && app.variants[activeOs].length > 1);
            const dlIcon = isExternalOnly ? "ph-arrow-square-out" : "ph-download-simple";

            return `<div class="app-row sub-tile row-hover cursor-pointer rounded-xl" tabindex="0" data-app-idx="${i}">` +
                `<div class="flex items-center gap-2.5 p-2.5 sm:gap-3 sm:p-3">` +
                appTile(app) +
                `<div class="min-w-0 flex-1 text-start">` +
                `<div class="flex items-center gap-1.5">` +
                    `<p class="truncate text-start text-sm font-medium"><span dir="auto">${escapeHtml(app.name)}</span></p>` +
                    badges.join("") +
                `</div>` +
                `<p class="truncate text-[11px] ${isXhttpLimited ? "text-warning" : "text-base-content/55"}">${escapeHtml(subtitle)}</p>` +
                `</div>` +
                `<div class="flex shrink-0 items-center gap-1">` +
                (scheme
                    ? `<a class="btn btn-primary btn-sm h-8 min-h-0 rounded-lg px-2.5 text-xs font-medium sm:px-3" data-app-add href="${escapeAttr(scheme)}">${escapeHtml(t("add"))}</a>`
                    : "") +
                (hasDirectOrGh
                    ? `<button type="button" data-app-dl="${i}" class="btn btn-ghost btn-sm glass h-8 min-h-0 gap-1.5 rounded-lg text-xs font-medium${scheme ? " w-8 px-0" : " px-2.5"}" ` +
                      `title="${escapeAttr(t("download"))}" aria-label="${escapeAttr(t("download"))}">` +
                      `<i class="ph ${dlIcon} text-base"></i>` +
                      (scheme ? "" : `<span>${escapeHtml(t("download"))}</span>`) +
                      `</button>`
                    : "") +
                `<button type="button" data-app-more="${i}" class="btn btn-ghost btn-sm h-8 w-7 min-h-0 rounded-lg px-0 text-base-content/50 hover:text-base-content" ` +
                    `title="${escapeAttr(t("app_versions"))}" aria-label="${escapeAttr(t("app_versions"))}">` +
                    `<i class="ph ph-dots-three text-base"></i>` +
                `</button>` +
                `</div></div></div>`;
        }).join("");

        wireTiles(listEl);

        $$("[data-app-idx]", listEl).forEach((row) => {
            const idx = parseInt(row.getAttribute("data-app-idx"), 10);
            const app = shown[idx];
            if (!app) return;
            row.addEventListener("click", (e) => {
                if (e.target.closest("a") || e.target.closest("button")) return;
                openAppModal(app);
            });
            row.addEventListener("keydown", (e) => {
                if (document.activeElement !== row) return;
                if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    openAppModal(app);
                }
            });
        });

        $$("[data-app-dl]", listEl).forEach((btn) => {
            btn.addEventListener("click", (e) => {
                e.stopPropagation();
                const idx = parseInt(btn.getAttribute("data-app-dl"), 10);
                handleQuickDownload(shown[idx], btn);
            });
        });

        $$("[data-app-more]", listEl).forEach((btn) => {
            btn.addEventListener("click", (e) => {
                e.stopPropagation();
                const idx = parseInt(btn.getAttribute("data-app-more"), 10);
                openAppModal(shown[idx]);
            });
        });

        // Toggle button for hidden traditional VPN apps
        if (vpnToggleWrap) {
            if (totalExtraVpnCount > 0) {
                setHidden(vpnToggleWrap, false);
                const label = showAllVpn
                    ? t("app_hide_vpn_apps")
                    : fillTpl(t("app_show_vpn_apps"), { n: locNum(hiddenVpnCount, lang()) });
                vpnToggleWrap.innerHTML =
                    `<button type="button" id="apps-vpn-toggle-btn" class="btn btn-ghost btn-xs glass h-8 min-h-0 gap-1.5 rounded-xl px-3 text-xs font-medium text-base-content/70 hover:text-base-content">` +
                    `<i class="ph ph-shield-check text-sm text-primary"></i>` +
                    `<span>${escapeHtml(label)}</span>` +
                    `</button>`;
                const toggleBtn = $("#apps-vpn-toggle-btn", vpnToggleWrap);
                if (toggleBtn) {
                    toggleBtn.addEventListener("click", () => {
                        showAllVpn = !showAllVpn;
                        renderList();
                    });
                }
            } else {
                vpnToggleWrap.innerHTML = "";
                setHidden(vpnToggleWrap, true);
            }
        }
    }

    function renderAll() {
        rendered = true;
        renderTabs();
        renderList();
        if (modal && modal.open && activeModalApp) {
            renderAppModal(activeModalApp);
        }
    }

    renderAll();

    return {
        rerender() {
            if (rendered) renderAll();
        },
        setProtocols(protocols, nextHasXhttp) {
            activeVpnProtocols = new Set(protocols || []);
            if (typeof nextHasXhttp === "boolean") hasXhttp = nextHasXhttp;
            if (rendered) renderList();
        },
        close() {
            closeDialog(modal, { immediate: true });
        },
    };
}
