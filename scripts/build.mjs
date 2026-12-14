#!/usr/bin/env node
/* ===========================================================================
   Aurora build.
   Produces ONE fully self-contained dist/index.html that Rebecca (pongo2)
   renders directly, with ZERO external requests at runtime:

     • bundles + minifies the app (src/app.js + modules) with esbuild
     • bundles the QR module SEPARATELY — embedded as an inert base64 blob and
       only decoded/imported the first time a QR modal opens
     • inlines the built Tailwind v4 + DaisyUI v5 CSS
     • inlines web fonts: Inter variable (latin) + Dastkhat NoEn variable (farsi), base64
     • inlines the Phosphor icons actually used, as CSS mask data-URIs
     • inlines apps.json as a plain (hand-editable) JSON literal

   Template-engine safety — the reason for the base64 dance: pongo2 (and the
   legacy Jinja2 branch) treats {{ }} / {% %} / {# #} as directives, and
   minified JS legitimately contains such sequences. The engine must only ever
   see the data-island bindings, so all executable JS travels base64-encoded
   (alphabet [A-Za-z0-9+/=] — no brace pairs possible) and is decoded at
   runtime. The guard below fails the build on ANY stray directive, unknown
   island binding, or external resource reference.

   Usage:
     node scripts/build.mjs                build → dist/index.html
     node scripts/build.mjs --guard-only   re-run the guard on dist/index.html
   =========================================================================== */

import { readFileSync, writeFileSync, mkdirSync, existsSync, cpSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const r = (p) => resolve(root, p);
const GUARD_ONLY = process.argv.includes("--guard-only");

/* -------------------------------------------------------- hosting bundle */

/**
 * Copy the PHP proxy files into dist/hosting/ so releases can include a
 * first-class shared-hosting deployment artifact. The .htaccess file must keep
 * its leading dot; some zip tools strip it, so we verify the copy explicitly.
 */
function copyHosting() {
    const src = r("hosting");
    const dst = r("dist/hosting");
    if (!existsSync(src)) return;
    mkdirSync(dst, { recursive: true });
    cpSync(src, dst, { recursive: true, preserveTimestamps: true });

    const htaccess = resolve(dst, ".htaccess");
    if (!existsSync(htaccess)) {
        throw new Error("[hosting] .htaccess was not copied with its leading dot — packaging broken.");
    }

    const entries = readFileSync(htaccess, "utf8").split(/\r?\n/).filter(Boolean);
    if (!entries.some((line) => /^\s*RewriteEngine\s+On/i.test(line))) {
        throw new Error("[hosting] .htaccess missing RewriteEngine On — file contents unexpected.");
    }

    const count = readFileSync(resolve(dst, "index.php"), "utf8").length;
    if (count < 100) {
        throw new Error("[hosting] index.php looks truncated.");
    }
}

/* -------------------------------------------------------- directive guard */

// The exact pongo2 bindings allowed to survive, all inside #aurora-data.
const ALLOWED_DIRECTIVES = new Set([
    "{{ user.username }}",
    "{{ user.status }}",
    "{{ user.status_class }}",
    "{{ user.used_traffic }}",
    "{{ user.data_limit }}",
    "{{ user.data_limit_reset_strategy }}",
    "{{ user.expire }}",
    "{{ remaining_days }}",
    "{{ user.subscription_url }}",
    "{{ support_url }}",
    "{{ usage_url }}",
    "{{ brand_name }}",
    "{{ subscription_profile_title }}",
    "{{ user.online_count }}",
    "{{ user.online_at }}",
    "{{ user.created_at }}",
    "{{ user.service_name }}",
    "{{ web_push_public_key }}",
    "{{ web_push_base_url }}",
    "{{ web_push_sw_url }}",
    "{{ web_push_manifest_url }}",
    "{{ link }}",
    "{% for link in links %}",
    "{% endfor %}",
].map(normalize));

function normalize(d) {
    return d.replace(/\s+/g, " ").trim();
}

/**
 * Fail unless: every directive inside #aurora-data is a known binding, there
 * are no directive-openers anywhere else, and nothing references an external
 * resource (the self-contained promise).
 */
function guard(html) {
    const island = (html.match(/<div\b[^>]*\bid="aurora-data"[\s\S]*?<\/div>/) || [])[0];
    if (!island) throw new Error("[guard] #aurora-data island not found — bindings missing.");
    const rest = html.replace(island, "");

    const strays = rest.match(/\{\{|\{%|\{#/g);
    if (strays) {
        const ctx = [];
        const re = /\{\{|\{%|\{#/g;
        let m;
        while ((m = re.exec(rest)) && ctx.length < 6) {
            ctx.push(JSON.stringify(rest.slice(Math.max(0, m.index - 34), m.index + 34)));
        }
        throw new Error(
            `[guard] ${strays.length} stray template directive(s) outside the data island:\n  ` + ctx.join("\n  ")
        );
    }

    const directives = island.match(/\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}|\{#[\s\S]*?#\}/g) || [];
    for (const d of directives) {
        if (!ALLOWED_DIRECTIVES.has(normalize(d))) {
            throw new Error(`[guard] Unexpected directive in the data island: ${JSON.stringify(d)}`);
        }
    }

    const offenders = [];
    if (/<link\b[^>]*\brel=/i.test(rest)) offenders.push("<link rel> tag");
    if (/<script\b[^>]*\bsrc=/i.test(html)) offenders.push("<script src> tag");
    if (/@import\b/i.test(html)) offenders.push("@import in CSS");
    if (/url\(\s*['"]?https?:/i.test(html)) offenders.push("url(http…) in CSS");
    if (offenders.length) {
        throw new Error("[guard] external resource reference(s): " + offenders.join(", "));
    }

    return directives.length;
}

if (GUARD_ONLY) {
    const gIdx = process.argv.indexOf("--guard-only");
    const customTarget = gIdx >= 0 && process.argv[gIdx + 1] && !process.argv[gIdx + 1].startsWith("-")
        ? process.argv[gIdx + 1]
        : null;
    const out = customTarget ? resolve(process.cwd(), customTarget) : r("dist/index.html");
    if (!existsSync(out)) {
        console.error(`[guard-only] ${out} not found — run \`npm run build\` first.`);
        process.exit(1);
    }
    try {
        const n = guard(readFileSync(out, "utf8"));
        console.log(`✓ guard: ${n} known binding(s) in the data island, 0 strays, no external loads.`);
        process.exit(0);
    } catch (err) {
        console.error(err.message || err);
        process.exit(1);
    }
}

/* ------------------------------------------------------------------ inputs */

const html = readFileSync(r("src/index.html"), "utf8");
const apps = readFileSync(r("src/apps.json"), "utf8");
const brandJson = readFileSync(r("src/brand.json"), "utf8");
const brand = JSON.parse(brandJson);
if (!brand.name || typeof brand.name !== "string") {
    throw new Error("brand.json must have a non-empty \"name\" string.");
}
const brandName = brand.name;
if (!existsSync(r("build/app.css"))) {
    throw new Error("build/app.css missing — run `npm run build:css` first (or `npm run build`).");
}
const css = readFileSync(r("build/app.css"), "utf8");

for (const marker of ["<!--AURORA_INLINE_BRAND-->", "<!--AURORA_INLINE_CSS-->", "<!--AURORA_INLINE_JS-->"]) {
    const count = html.split(marker).length - 1;
    if (count !== 1) throw new Error(`Expected exactly one "${marker}" in src/index.html, found ${count}.`);
}

/* --------------------------------------------------------------- JS bundles */

const bundle = async (entry, format) => {
    const result = await esbuild.build({
        entryPoints: [r(entry)],
        bundle: true,
        minify: true,
        format,
        target: ["es2018"],
        charset: "utf8",
        legalComments: "none",
        write: false,
    });
    return result.outputFiles[0].text;
};

const appJs = await bundle("src/app.js", "iife");
const qrJs = await bundle("src/qr.js", "esm");

/* -------------------- fonts → base64 @font-face (no CDNs at runtime) ------ */

const fontFace = (family, weight, file) => {
    const abs = r(file);
    if (!existsSync(abs)) throw new Error(`Missing font ${file}. Run "npm ci" first.`);
    const b64 = readFileSync(abs).toString("base64");
    return `@font-face{font-family:'${family}';font-style:normal;font-weight:${weight};` +
        `font-display:swap;src:url(data:font/woff2;base64,${b64}) format('woff2')}`;
};

// Inter ships as ONE variable file covering wght 100–900 (~47KB vs ~120KB of
// static cuts). Dastkhat NoEn ships as ONE variable file covering wght 100–900
// (~92KB, SIL OFL 1.1) with Latin letters stripped so English tokens inside
// RTL views cleanly fall back to Inter.
const fontCss = [
    fontFace("Inter", "100 900", "node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2"),
    fontFace("Dastkhat NoEn", "100 900", "assets/fonts/DastkhatNoEn-Variable.woff2"),
].join("\n");

/* ------------- Phosphor icons → CSS mask data-URIs (used glyphs only) ----- */

const jsSources = readdirSync(r("src"))
    .filter((f) => f.endsWith(".js"))
    .sort()
    .map((f) => readFileSync(r("src/" + f), "utf8"))
    .join("\n");

const usedIcons = [...new Set(
    (html + "\n" + jsSources).match(/ph-[a-z0-9]+(?:-[a-z0-9]+)*/g) || []
)].map((c) => c.replace(/^ph-/, "")).sort();

const svgToDataUri = (svg) =>
    "data:image/svg+xml," + svg
        .replace(/\s*\n\s*/g, " ")
        .replace(/%/g, "%25")
        .replace(/"/g, "'")
        .replace(/</g, "%3C")
        .replace(/>/g, "%3E")
        .replace(/#/g, "%23")
        .replace(/&/g, "%26")
        .trim();

const iconRules = usedIcons.map((name) => {
    const file = r(`node_modules/@phosphor-icons/core/assets/regular/${name}.svg`);
    if (!existsSync(file)) throw new Error(`Icon "ph-${name}" used but not found in @phosphor-icons/core.`);
    return `.ph-${name}{--ph:url("${svgToDataUri(readFileSync(file, "utf8"))}")}`;
}).join("\n");

const iconBase =
    ".ph{display:inline-block;width:1em;height:1em;flex-shrink:0;vertical-align:-0.125em;" +
    "background-color:currentColor;-webkit-mask:var(--ph) center/contain no-repeat;" +
    "mask:var(--ph) center/contain no-repeat}";

/* --------- language flag (Lion and Sun) → data-URI in a small CSS class --- */

/**
 * Inlines the Iran historical flag (Lion and Sun, standard variant) as a
 * CSS background-image data-URI so the language menu renders the real
 * artwork without any runtime request. Phosphor's mask-based pipeline
 * above is monochrome; a flag has its own colours, so this one is a plain
 * `<span class="lang-flag lang-flag-fa">` with a `background-image` rule.
 */
const iranFlagFile = r("assets/icons/iran-lion-sun.svg");
if (!existsSync(iranFlagFile)) {
    throw new Error("Missing assets/icons/iran-lion-sun.svg — re-download from flagofiran.com.");
}
const iranFlagCss =
    ".lang-flag{display:inline-block;width:1.25em;height:1.25em;flex-shrink:0;" +
    "background-size:contain;background-position:center;background-repeat:no-repeat;" +
    "border-radius:2px;vertical-align:middle}" +
    `.lang-flag-fa{background-image:url("${svgToDataUri(readFileSync(iranFlagFile, "utf8"))}")}`;

/* -------------------------------------------------------------- assemble */

/**
 * Neutralize directive-opener/closer pairs the CSS minifier can incidentally
 * produce (e.g. `@media{…}}` → `}}`). A single space is CSS-insignificant and
 * keeps the output clean for engines that scan greedily.
 */
const neutralizeCss = (s) => s.replace(/\{\{|\}\}|\{%|%\}|\{#|#\}/g, (m) => m[0] + " " + m[1]);

const styleTag = `<style>\n${neutralizeCss([css, fontCss, iconBase, iconRules, iranFlagCss].join("\n"))}\n</style>`;

const b64 = (s) => Buffer.from(s, "utf8").toString("base64");
const appB64 = b64(appJs);
const qrB64 = b64(qrJs);
if (/[{}<]/.test(appB64) || /[{}<]/.test(qrB64)) {
    throw new Error("base64 payload contained a brace/angle bracket — impossible?");
}

/**
 * Validate src/apps.json schema, URLs, protocols, and GitHub regex patterns at build time
 * so malformed entries or unsafe links can never reach dist/index.html.
 */
function validateAppsCatalogue(raw) {
    let list;
    try {
        list = JSON.parse(raw);
    } catch (err) {
        throw new Error(`apps.json is not valid JSON: ${err.message}`);
    }
    if (!Array.isArray(list) || !list.length) {
        throw new Error("apps.json must be a non-empty JSON array.");
    }
    const assertHttpUrl = (u, ctx) => {
        if (typeof u !== "string" || !/^https?:\/\//i.test(u.trim()) || /[\u0000-\u001f\u007f]/.test(u)) {
            throw new Error(`apps.json invalid URL at ${ctx}: ${JSON.stringify(u)}`);
        }
    };
    const assertRepo = (repo, ctx) => {
        if (typeof repo !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
            throw new Error(`apps.json invalid GitHub repo at ${ctx}: ${JSON.stringify(repo)}`);
        }
    };
    for (let i = 0; i < list.length; i++) {
        const app = list[i];
        const tag = (app && app.name) || `#${i}`;
        if (!app || typeof app !== "object" || typeof app.name !== "string" || !app.name.trim()) {
            throw new Error(`apps.json entry #${i} is missing a non-empty "name".`);
        }
        if (!Array.isArray(app.os) || !app.os.length) {
            throw new Error(`apps.json entry "${tag}" must declare at least one OS.`);
        }
        if (app.urlScheme != null) {
            if (typeof app.urlScheme !== "string" || /^\s*(?:javascript|data|vbscript):/i.test(app.urlScheme)) {
                throw new Error(`apps.json entry "${tag}" has an unsafe urlScheme.`);
            }
        }
        if (app.link != null) assertHttpUrl(app.link, `${tag}.link`);
        if (app.releaseLinks && typeof app.releaseLinks === "object") {
            for (const [os, u] of Object.entries(app.releaseLinks)) assertHttpUrl(u, `${tag}.releaseLinks.${os}`);
        }
        if (app.downloadLinks && typeof app.downloadLinks === "object") {
            for (const [os, entry] of Object.entries(app.downloadLinks)) {
                if (typeof entry === "string") assertHttpUrl(entry, `${tag}.downloadLinks.${os}`);
                else if (entry && typeof entry === "object") {
                    for (const [arch, u] of Object.entries(entry)) assertHttpUrl(u, `${tag}.downloadLinks.${os}.${arch}`);
                } else {
                    throw new Error(`apps.json invalid downloadLinks entry at ${tag}.${os}`);
                }
            }
        }
        if (app.variants && typeof app.variants === "object") {
            for (const [os, items] of Object.entries(app.variants)) {
                if (!Array.isArray(items)) throw new Error(`apps.json variants.${os} must be an array for "${tag}".`);
                items.forEach((v, idx) => {
                    if (!v || typeof v !== "object") throw new Error(`apps.json invalid variant at ${tag}.${os}[${idx}]`);
                    assertHttpUrl(v.url, `${tag}.variants.${os}[${idx}].url`);
                });
            }
        }
        if (app.github && typeof app.github === "object") {
            if (app.github.repo) assertRepo(app.github.repo, `${tag}.github.repo`);
            if (app.github.repos && typeof app.github.repos === "object") {
                for (const [os, repo] of Object.entries(app.github.repos)) assertRepo(repo, `${tag}.github.repos.${os}`);
            }
            if (app.github.assets && typeof app.github.assets === "object") {
                for (const [os, pats] of Object.entries(app.github.assets)) {
                    for (const [arch, pat] of Object.entries(pats || {})) {
                        try { new RegExp(pat); }
                        catch (err) { throw new Error(`apps.json invalid regex at ${tag}.github.assets.${os}.${arch}: ${err.message}`); }
                    }
                }
            }
        }
        if (app.fallbackDownloads && typeof app.fallbackDownloads === "object") {
            for (const [os, fb] of Object.entries(app.fallbackDownloads)) {
                if (!fb || typeof fb !== "object") continue;
                if (fb.url) assertHttpUrl(fb.url, `${tag}.fallbackDownloads.${os}.url`);
                if (fb.archUrls && typeof fb.archUrls === "object") {
                    for (const [arch, info] of Object.entries(fb.archUrls)) {
                        const u = typeof info === "string" ? info : (info && info.url);
                        assertHttpUrl(u, `${tag}.fallbackDownloads.${os}.archUrls.${arch}`);
                    }
                }
            }
        }
    }
    return list;
}

// The apps list stays a plain JSON literal so self-hosters can edit the
// catalogue directly in dist/index.html without a rebuild.
const parsedApps = validateAppsCatalogue(apps);
const appsLiteral = JSON.stringify(parsedApps).replace(/<\//g, "<\\/");
if (/\{\{|\{%|\{#/.test(appsLiteral)) {
    throw new Error("apps.json contains a template-directive sequence — refusing to inline it.");
}
if (/<\/script/i.test(appsLiteral)) {
    throw new Error("apps.json contains </script> — refusing to inline it.");
}

// Brand name: inline as a plain JSON literal inside <head> BEFORE the blocking
// pref resolver so editing window.AURORA_BRAND in dist/index.html takes effect
// before first paint with zero theme/RTL flash.
const brandLiteral = brandJson.trim().replace(/<\//g, "<\\/");
if (/\{\{|\{%|\{#/.test(brandLiteral)) {
    throw new Error("brand.json contains a template-directive sequence — refusing to inline it.");
}
if (/<\/script/i.test(brandLiteral)) {
    throw new Error("brand.json contains </script> — refusing to inline it.");
}

const brandTag = `<script>window.AURORA_BRAND = ${brandLiteral};</script>`;

const loaderScript =
    "(function(){var b=document.getElementById('aurora-app').textContent;" +
    "var s=atob(b.trim()),n=s.length,a=new Uint8Array(n);" +
    "for(var i=0;i<n;i++)a[i]=s.charCodeAt(i);" +
    "var e=document.createElement('script');" +
    "e.textContent=new TextDecoder('utf-8').decode(a);" +
    "document.head.appendChild(e);})();";

const scriptTag =
    `<script>window.AURORA_APPS = ${appsLiteral};</script>\n` +
    `<script id="aurora-app" type="application/octet-stream">${appB64}</script>\n` +
    `<script id="aurora-qr" type="application/octet-stream">${qrB64}</script>\n` +
    `<script>${loaderScript}</script>`;

// Substitute the brand name from brand.json into static HTML elements
// (title, meta, splash, header) so the built file has zero "Aurora" in
// user-visible places. Use function replacers so "$" in brand names is safe.
const escBrand = (s) => String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const bn = escBrand(brandName);
let processedHtml = html
    .replace(/<title>[^<]+<\/title>/, () => `<title>${bn}</title>`)
    .replace(/(<meta\s+name="aurora-brand"\s+content=")[^"]*(")/, (_, a, b) => `${a}${bn}${b}`)
    .replace(/(id="splash-brand"[^>]*>)[^<]+(<\/p>)/, (_, a, b) => `${a}${bn}${b}`)
    .replace(/(id="brand-name"[^>]*>)[^<]+(<\/p>)/, (_, a, b) => `${a}${bn}${b}`);

const THEME_HEXES = {
    auroradark: "#080f1b",
    amoleddark: "#000000",
    auroralight: "#eef3f8",
    rebecca: "#101010",
};
if (brand.defaultTheme) {
    const th = escBrand(brand.defaultTheme);
    const hex = THEME_HEXES[brand.defaultTheme];
    processedHtml = processedHtml
        .replace(/(<meta\s+name="aurora-default-theme"\s+content=")[^"]*(")/, (_, a, b) => `${a}${th}${b}`)
        .replace(/(<html\b[^>]*\s+data-theme=")[^"]*(")/, (_, a, b) => `${a}${th}${b}`);
    if (hex) {
        processedHtml = processedHtml.replace(/(<meta\s+name="theme-color"\s+content=")[^"]*(")/, (_, a, b) => `${a}${hex}${b}`);
    }
}
if (brand.defaultLang) {
    const lg = escBrand(brand.defaultLang);
    const dir = lg === "fa" ? "rtl" : "ltr";
    processedHtml = processedHtml
        .replace(/(<meta\s+name="aurora-default-lang"\s+content=")[^"]*(")/, (_, a, b) => `${a}${lg}${b}`)
        .replace(/(<html\b[^>]*\s+lang=")[^"]*(")/, (_, a, b) => `${a}${lg}${b}`)
        .replace(/(<html\b[^>]*\s+dir=")[^"]*(")/, (_, a, b) => `${a}${dir}${b}`);
}

let out = processedHtml
    .replace("<!--AURORA_INLINE_BRAND-->", () => brandTag)
    .replace("<!--AURORA_INLINE_CSS-->", () => styleTag)
    .replace("<!--AURORA_INLINE_JS-->", () => scriptTag);

const bindings = guard(out);

mkdirSync(r("dist"), { recursive: true });
writeFileSync(r("dist/index.html"), out, "utf8");

let hostingMsg = "";
try {
    copyHosting();
    hostingMsg = " · dist/hosting/ copied";
} catch (err) {
    console.error("[hosting] " + (err.message || err));
    process.exit(1);
}

const kb = (n) => (n / 1024).toFixed(1) + " KB";
console.log(
    `✓ dist/index.html written (${kb(Buffer.byteLength(out, "utf8"))}, self-contained)\n` +
    `  app ${kb(appJs.length)} (b64 ${kb(appB64.length)}) · qr ${kb(qrJs.length)} lazy (b64 ${kb(qrB64.length)})\n` +
    `  css ${kb(css.length)} · fonts ${kb(fontCss.length)} · ${usedIcons.length} icons · ` +
    `${bindings} pongo2 bindings preserved` +
    hostingMsg
);
