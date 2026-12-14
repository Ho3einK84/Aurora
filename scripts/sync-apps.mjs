#!/usr/bin/env node
/* ===========================================================================
   Aurora apps catalogue sync & live link verifier.

   Usage:
     node scripts/sync-apps.mjs           sync fallbackDownloads from GitHub + verify all links
     node scripts/sync-apps.mjs --check   verify all links, App Store IDs & GitHub regexes (no write)
   =========================================================================== */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const APPS_PATH = resolve(ROOT, "src/apps.json");
const CHECK_ONLY = process.argv.includes("--check");
const TIMEOUT_MS = 15000;

const IGNORED_ASSET_RE = /\.(?:sig|asc|sha256|sha512|blockmap|txt)$|SHA256SUMS/i;

function ghHeaders() {
    const h = {
        "User-Agent": "Aurora-Sync-Apps/4.4",
        Accept: "application/vnd.github+json",
    };
    const tok = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
    if (tok) {
        h.Authorization = `Bearer ${tok}`;
    }
    return h;
}

async function fetchWithTimeout(url, opts = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
    try {
        return await fetch(url, { ...opts, signal: ctrl.signal });
    } finally {
        clearTimeout(timer);
    }
}

async function checkUrlHead(url) {
    try {
        let res = await fetchWithTimeout(url, {
            method: "HEAD",
            redirect: "follow",
            headers: { "User-Agent": "Mozilla/5.0 (compatible; AuroraLinkCheck/4.4)" },
        });
        if (res.status === 405 || res.status === 501) {
            res = await fetchWithTimeout(url, {
                method: "GET",
                redirect: "follow",
                headers: {
                    "User-Agent": "Mozilla/5.0 (compatible; AuroraLinkCheck/4.4)",
                    Range: "bytes=0-0",
                },
            });
        }
        return { ok: res.ok, status: res.status, finalUrl: res.url };
    } catch (err) {
        return { ok: false, status: 0, error: err && err.message ? err.message : String(err) };
    }
}

function extractAppStoreId(url) {
    const m = /apps\.apple\.com\/[^\s?#]*\/id(\d+)/i.exec(String(url || ""));
    return m ? m[1] : null;
}

function collectDirectUrls(apps) {
    const urls = new Map(); // url -> Set<context>
    const add = (u, ctx) => {
        if (!u || typeof u !== "string" || !/^https?:\/\//i.test(u)) return;
        if (!urls.has(u)) urls.set(u, new Set());
        urls.get(u).add(ctx);
    };

    for (const app of apps) {
        if (app.downloadLinks && typeof app.downloadLinks === "object") {
            for (const [os, entry] of Object.entries(app.downloadLinks)) {
                if (typeof entry === "string") {
                    add(entry, `${app.name} [${os}]`);
                } else if (entry && typeof entry === "object") {
                    for (const [arch, u] of Object.entries(entry)) {
                        add(u, `${app.name} [${os}/${arch}]`);
                    }
                }
            }
        }
        if (app.variants && typeof app.variants === "object") {
            for (const [os, list] of Object.entries(app.variants)) {
                if (!Array.isArray(list)) continue;
                for (const v of list) {
                    if (v && v.url) add(v.url, `${app.name} [${os} variant: ${v.label || v.arch || ""}]`);
                }
            }
        }
        if (app.fallbackDownloads && typeof app.fallbackDownloads === "object") {
            for (const [os, fb] of Object.entries(app.fallbackDownloads)) {
                if (!fb || typeof fb !== "object") continue;
                if (fb.url) add(fb.url, `${app.name} [${os} fallback]`);
                if (fb.archUrls && typeof fb.archUrls === "object") {
                    for (const [arch, info] of Object.entries(fb.archUrls)) {
                        const u = typeof info === "string" ? info : (info && info.url);
                        add(u, `${app.name} [${os} fallback/${arch}]`);
                    }
                }
            }
        }
    }
    return urls;
}

function matchAssets(assets, patterns) {
    const clean = (assets || []).filter((a) => a && a.name && a.browser_download_url && !IGNORED_ASSET_RE.test(a.name));
    const out = {};
    for (const [key, pattern] of Object.entries(patterns || {})) {
        const re = new RegExp(pattern);
        const found = clean.find((a) => re.test(a.name));
        if (found) {
            out[key] = {
                name: found.name,
                url: found.browser_download_url,
                size: Number(found.size) || 0,
            };
        }
    }
    return out;
}

async function run() {
    const raw = readFileSync(APPS_PATH, "utf8");
    const apps = JSON.parse(raw);
    if (!Array.isArray(apps) || !apps.length) {
        throw new Error("src/apps.json must be a non-empty array.");
    }

    const errors = [];
    const warnings = [];
    const releaseCache = new Map();

    // 1. Collect & fetch all GitHub repos referenced in apps.json
    const repos = new Set();
    for (const app of apps) {
        if (!app.github) continue;
        if (app.github.repo) repos.add(app.github.repo);
        if (app.github.repos && typeof app.github.repos === "object") {
            Object.values(app.github.repos).forEach((r) => r && repos.add(r));
        }
    }

    console.log(`Checking ${repos.size} GitHub release repo(s)...`);
    await Promise.all([...repos].map(async (repo) => {
        try {
            const res = await fetchWithTimeout(`https://api.github.com/repos/${repo}/releases/latest`, {
                headers: ghHeaders(),
            });
            if (!res.ok) {
                const rem = res.headers.get("x-ratelimit-remaining");
                const hint = res.status === 403 && rem === "0"
                    ? " (rate limit exceeded — set GITHUB_TOKEN)"
                    : "";
                errors.push(`GitHub API HTTP ${res.status} for ${repo}${hint}`);
                return;
            }
            const data = await res.json();
            releaseCache.set(repo, {
                tag: String(data.tag_name || "").trim(),
                assets: Array.isArray(data.assets) ? data.assets : [],
            });
        } catch (err) {
            errors.push(`GitHub API error for ${repo}: ${err.message || err}`);
        }
    }));

    // 2. Match regexes & build/verify fallbackDownloads
    let updatedCount = 0;
    for (const app of apps) {
        if (!app.github || !app.github.assets) continue;
        if (!app.fallbackDownloads || typeof app.fallbackDownloads !== "object") {
            app.fallbackDownloads = {};
        }
        for (const [os, patterns] of Object.entries(app.github.assets)) {
            const repo = (app.github.repos && app.github.repos[os]) || app.github.repo;
            if (!repo) {
                errors.push(`${app.name} [${os}]: missing github repo`);
                continue;
            }
            const rel = releaseCache.get(repo);
            if (!rel) continue;

            const matched = matchAssets(rel.assets, patterns);
            const expectedKeys = Object.keys(patterns);
            const missingKeys = expectedKeys.filter((k) => !matched[k]);
            if (missingKeys.length) {
                errors.push(`${app.name} [${os}] (${repo}@${rel.tag}): unmatched asset key(s): ${missingKeys.join(", ")}`);
            }
            const primary = matched.default || matched.arm64 || matched.x64 || Object.values(matched)[0];
            if (!primary) {
                errors.push(`${app.name} [${os}] (${repo}@${rel.tag}): zero assets matched!`);
                continue;
            }

            const nextFb = {
                version: rel.tag,
                url: primary.url,
                size: primary.size,
                archUrls: matched,
            };

            const prevFb = app.fallbackDownloads[os];
            if (CHECK_ONLY) {
                if (!prevFb || !prevFb.url) {
                    errors.push(`${app.name} [${os}]: fallbackDownloads is missing — run 'npm run sync:apps'`);
                } else if (prevFb.version !== rel.tag) {
                    warnings.push(`${app.name} [${os}]: fallback is ${prevFb.version}, latest is ${rel.tag} (run 'npm run sync:apps' to refresh)`);
                }
            } else {
                const changed = JSON.stringify(prevFb) !== JSON.stringify(nextFb);
                app.fallbackDownloads[os] = nextFb;
                if (changed) updatedCount++;
            }
            console.log(`  ✓ ${app.name} [${os}] -> ${repo} ${rel.tag} (${Object.keys(matched).length}/${expectedKeys.length} assets)`);
        }
    }

    // 3. Verify all Apple App Store IDs via iTunes Lookup API
    const allUrls = collectDirectUrls(apps);
    const appStoreIds = new Map(); // id -> Set<context>
    const headUrls = [];

    for (const [url, ctxSet] of allUrls.entries()) {
        const id = extractAppStoreId(url);
        if (id) {
            if (!appStoreIds.has(id)) appStoreIds.set(id, new Set());
            ctxSet.forEach((c) => appStoreIds.get(id).add(c));
        } else {
            headUrls.push([url, [...ctxSet].join(", ")]);
        }
    }

    if (appStoreIds.size) {
        console.log(`\nChecking ${appStoreIds.size} Apple App Store ID(s)...`);
        try {
            const lookupUrl = `https://itunes.apple.com/lookup?id=${[...appStoreIds.keys()].join(",")}`;
            const res = await fetchWithTimeout(lookupUrl, {
                headers: { "User-Agent": "Aurora-Sync-Apps/4.4" },
            });
            if (!res.ok) {
                errors.push(`iTunes Lookup HTTP ${res.status}`);
            } else {
                const json = await res.json();
                const found = new Map((json.results || []).map((r) => [String(r.trackId), r]));
                for (const [id, ctxSet] of appStoreIds.entries()) {
                    const item = found.get(id);
                    const ctxStr = [...ctxSet].join(", ");
                    if (!item) {
                        errors.push(`App Store ID ${id} (${ctxStr}) not found in iTunes API!`);
                    } else if (!/software/i.test(String(item.kind || ""))) {
                        errors.push(`App Store ID ${id} (${ctxStr}) is NOT an app (kind=${item.kind}, title=${item.trackName})!`);
                    } else {
                        console.log(`  ✓ id${id}: ${item.trackName} v${item.version} [${item.kind}]`);
                    }
                }
            }
        } catch (err) {
            errors.push(`iTunes Lookup error: ${err.message || err}`);
        }
    }

    // 4. HEAD-check all direct download & Google Play URLs (limited concurrency)
    console.log(`\nVerifying ${headUrls.length} direct / Play Store URL(s)...`);
    const CONCURRENCY = 6;
    let idx = 0;
    const workers = Array.from({ length: Math.min(CONCURRENCY, headUrls.length) }, async () => {
        while (idx < headUrls.length) {
            const cur = idx++;
            const [url, ctx] = headUrls[cur];
            const res = await checkUrlHead(url);
            if (!res.ok) {
                errors.push(`HTTP ${res.status} for ${url} (${ctx})${res.error ? ` — ${res.error}` : ""}`);
            } else {
                console.log(`  ✓ [${res.status}] ${ctx}`);
            }
        }
    });
    await Promise.all(workers);

    if (!CHECK_ONLY && errors.length === 0) {
        const nextJson = JSON.stringify(apps, null, 2) + "\n";
        if (nextJson !== raw) {
            writeFileSync(APPS_PATH, nextJson, "utf8");
            console.log(`\n✓ Updated src/apps.json (${updatedCount} fallback section(s) refreshed).`);
        } else {
            console.log("\n✓ src/apps.json is already up to date.");
        }
    }

    if (warnings.length) {
        console.log("\nWarnings:");
        warnings.forEach((w) => console.log("  ! " + w));
    }
    if (errors.length) {
        console.error("\nErrors:");
        errors.forEach((e) => console.error("  ✗ " + e));
        process.exit(1);
    }

    console.log(`\n✓ All checks passed (${repos.size} GitHub repos, ${appStoreIds.size} App Store apps, ${headUrls.length} direct/Play URLs).`);
}

run().catch((err) => {
    console.error(err);
    process.exit(1);
});
