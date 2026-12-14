import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, copyFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

import {
    fmtBytes, fmtBytesStr, generateWgConf, parseConfigMeta,
    safeFileName, generatePbkEntry, generatePbkFile, generateGreCli,
    escapeHtml, escapeAttr,
} from "../src/format.js";
import {
    I18N, locNum, locPct, fmtRelative, fmtDaysUnit, fmtHoursUnit, fmtDevicesUnit, locCountry,
} from "../src/i18n.js";
import {
    parseLinks, decodeHtmlEntities, configLabel, countryOf, normSearch, protocolBadge, protocolOf,
} from "../src/configs.js";
import {
    isOvpnLink, isWgLink, isAwgLink, profileLabel, ovpnLabel, mergeProfiles, rewriteProxyAssetUrl,
} from "../src/vpn.js";
import { dateOf, usageValOf, trimPreCreationZeros, resolveUsageAlert } from "../src/usage.js";
import {
    parsePanelDate,
    computeNextReset,
    trimCycleZeros,
    computeBurnRate,
    computeEffectiveDays,
    computeServiceForecast,
    calendarDaysBetween,
    DAY_MS,
} from "../src/lifecycle.js";
import {
    importUrl,
    applyGithubProxy,
    isStoreUrl,
    isDirectBinaryUrl,
    matchGithubAssets,
    pickArchEntry,
    detectOsSync,
    detectArchSync,
    resolveSyncDownload,
    resolveAppDownload,
    collectAppVariants,
    filterAndSortApps,
} from "../src/apps.js";
import {
    parseExpireSec,
    deriveState,
    detectProxyPrefixFromPaths,
    resolveWebPushConfig,
    isSafeLogoUrl,
    collectVpnProtocols,
    hasXhttpConfig,
} from "../src/app.js";
import { qrSvg } from "../src/qr.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("format.js — generateWgConf & parseConfigMeta handle unencoded slashes and plus signs in base64 keys", () => {
    const wgUri = "wireguard://abc/def+ghi=@de.example.com:51820?address=10.0.0.2/32&publickey=srv/Pub+Key123=&jc=4&s1=15#Germany";
    const conf = generateWgConf(wgUri);
    assert.ok(conf, "conf should be generated");
    assert.match(conf, /PrivateKey = abc\/def\+ghi=/);
    assert.match(conf, /PublicKey = srv\/Pub\+Key123=/);
    assert.match(conf, /Endpoint = de\.example\.com:51820/);
    assert.match(conf, /Address = 10\.0\.0\.2\/32/);
    assert.match(conf, /Jc = 4/);
    assert.match(conf, /S1 = 15/);

    const wgMeta = parseConfigMeta(wgUri);
    assert.equal(wgMeta.protocol, "WIREGUARD");
    assert.equal(wgMeta.server, "de.example.com");
    assert.equal(wgMeta.port, "51820");
    assert.equal(wgMeta.id, "abc/def+ghi=");
    assert.equal(wgMeta.summary, "UDP · de.example.com:51820");

    // Shadowsocks SIP002 with slash in base64 userinfo must NOT leak secret into server
    const ssSip002 = "ss://MjAyMi1ibGFrZTMtYWVzLTI1Ni1nY206abc+def/ghi=@de.example.com:8388?type=tcp#SS-2022";
    const ssMeta = parseConfigMeta(ssSip002);
    assert.equal(ssMeta.protocol, "SS");
    assert.equal(ssMeta.server, "de.example.com");
    assert.equal(ssMeta.port, "8388");
    assert.equal(ssMeta.summary, "TCP · de.example.com:8388");

    // Legacy SS with slash inside base64 payload
    const ssLegacy = "ss://" + Buffer.from("aes-256-gcm:p?ss/word@1.2.3.4:8388").toString("base64") + "#Legacy";
    const ssLegMeta = parseConfigMeta(ssLegacy);
    assert.equal(ssLegMeta.server, "1.2.3.4");
    assert.equal(ssLegMeta.port, "8388");
    assert.equal(ssLegMeta.id, "aes-256-gcm:p?ss/word");

    // SSH with @ and / in password
    const sshMeta = parseConfigMeta("ssh://alice:p@ss/w:ord@de.example.com:22#SSH");
    assert.equal(sshMeta.server, "de.example.com");
    assert.equal(sshMeta.port, "22");
    assert.equal(sshMeta.id, "alice:p@ss/w:ord");

    // IPv6 endpoint
    const wgV6 = generateWgConf("wireguard://privKey123=@[2001:db8::1]:51820?address=10.0.0.2/32&publickey=pubKey456=");
    assert.match(wgV6, /Endpoint = \[2001:db8::1\]:51820/);
});

test("format.js — fmtBytes handles unit rollover and precision boundaries cleanly", () => {
    assert.deepEqual(fmtBytes(0, "en"), { value: "0", unit: "B", num: 0 });
    assert.deepEqual(fmtBytes(1023.999 * 1024, "en"), { value: "1.00", unit: "MB", num: 1 });
    assert.deepEqual(fmtBytes(9.996 * 1024 ** 3, "en"), { value: "10.0", unit: "GB", num: 10 });
    assert.deepEqual(fmtBytes(99.96 * 1024 ** 3, "en"), { value: "100", unit: "GB", num: 100 });
    assert.equal(fmtBytesStr(50 * 1024 ** 3, "fa"), "۵۰.۰ گیگابایت");
});

test("i18n.js — all 4 dictionaries have 100% key parity and fmtRelative promotes rounded boundaries", () => {
    const enKeys = Object.keys(I18N.en).sort();
    for (const lg of ["fa", "ru", "zh"]) {
        assert.deepEqual(Object.keys(I18N[lg]).sort(), enKeys, `Dictionary mismatch for ${lg}`);
    }

    const now = 1_700_000_000_000;
    assert.equal(fmtRelative(new Date(now + 23.8 * 3600_000), "en", { now }), "in 1 day");
    assert.equal(fmtRelative(new Date(now + 23.8 * 3600_000), "fa", { now }), "۱ روز دیگر");
    assert.equal(fmtRelative(new Date(now + 5 * 3600_000), "en", { now }), "in 5 hrs");
    assert.equal(fmtRelative(new Date(now + 29.8 * 86400_000), "en", { now }), "in 1 mo");
    assert.equal(locPct(80, "fa"), "\u2066۸۰٪\u2069");
    assert.equal(fmtDaysUnit(1, "en"), "day");
    assert.equal(fmtDaysUnit(5, "ru"), "дней");
    assert.equal(fmtHoursUnit(2, "ru"), "часа");
    assert.equal(fmtDevicesUnit(1, "en"), "device");

    // Every Persian string containing `٪` must BiDi-isolate the percent token (`\u2066…٪\u2069`)
    // so RTL engines never flip `۸۰٪` to `٪۸۰`.
    for (const [key, val] of Object.entries(I18N.fa)) {
        if (typeof val === "string" && val.includes("٪")) {
            assert.match(val, /\u2066[۰-۹0-9]+٪\u2069/, `I18N.fa.${key} must BiDi-isolate Persian percent sign: ${JSON.stringify(val)}`);
        }
    }
});

test("configs.js — normSearch & countryOf support Mathematical Unicode, flags, ISO codes, and Persian", () => {
    // Mathematical Bold Unicode used by live Rebecca remarks
    const fancy = "𝑮𝒆𝒓𝒎𝒂𝒏𝒚 🇩🇪 (XHTTP☁️)";
    assert.ok(normSearch(fancy).includes("germany"));
    assert.equal(countryOf("𝑮𝒆𝒓𝒎𝒂𝒏𝒚")?.code, "DE");
    assert.equal(countryOf("𝑼𝒏𝒊𝒕𝒆𝒅𝑺𝒕𝒂𝒕𝒆𝒔")?.code, "US");
    assert.equal(countryOf("𝑫𝑬 (2×)")?.code, "DE");
    assert.equal(countryOf("NL-Relay")?.code, "NL");

    // Must NOT false-match common English words or protocol tokens
    assert.equal(countryOf("Fast WS TLS"), null);
    assert.equal(countryOf("Best SS Server"), null);
    assert.equal(countryOf("Sign in to VIP"), null);

    // Persian digits & Arabic Yeh/Kaf normalization
    assert.equal(normSearch("سرور ۱۲ آلمان ي ك"), "سرور 12 آلمان ی ک");
    assert.equal(locCountry("DE", "Germany", "fa"), "آلمان");

    // parseLinks strips dangerous schemes, HTML entities, and unrendered pongo2 tokens
    const links = parseLinks([
        "vless://id@host:443?type=ws&amp;path=%2Fws#Test",
        "javascript:alert(1)",
        "{{ link }}",
    ].join("\n"));
    assert.deepEqual(links, ["vless://id@host:443?type=ws&path=%2Fws#Test"]);
    assert.equal(protocolBadge(links[0]), "VL");
    assert.equal(protocolOf(links[0]), "VLESS");
    assert.equal(configLabel(links[0]), "Test");
});

test("vpn.js — profileLabel & mergeProfiles deduplicate island URI + .conf download pairs", () => {
    const awgUri = "awg://aGVsbG8=@de.example.com:51821?address=10.0.1.2%2F32&publickey=pub123%3D#Aurora%20Germany%20%F0%9F%87%A9%F0%9F%87%AA%20AWG";
    const awgConfUrl = "http://localhost:8787/sub/alice/awg/Aurora-Germany-AWG.conf";
    assert.equal(isAwgLink(awgUri), true);
    assert.equal(isAwgLink(awgConfUrl), true);
    assert.equal(isWgLink(awgConfUrl), false);
    assert.equal(isOvpnLink("https://x.test/sub/a/ov/DE.ovpn"), true);
    assert.equal(profileLabel("http://x/%E0%A4%A", "WireGuard"), "WireGuard");
    assert.equal(ovpnLabel("https://x.test/sub/a/ov/DE-Main.ovpn"), "DE-Main");

    const merged = mergeProfiles([
        { name: configLabel(awgUri), link: awgUri, downloadUrl: "" },
        { name: profileLabel(awgConfUrl, "AmneziaWG"), link: "", downloadUrl: awgConfUrl },
    ]);
    assert.equal(merged.length, 1);
    assert.equal(merged[0].link, awgUri);
    assert.equal(merged[0].downloadUrl, awgConfUrl);
    assert.equal(merged[0].name, "Aurora Germany 🇩🇪 AWG");

    // PBK & GRE helpers
    const pbk = generatePbkFile([
        { remark: "DE L2TP", server: "de.example.com", protocol: "l2tp", username: "alice" },
    ]);
    assert.match(pbk, /\[DE L2TP\]/);
    assert.match(pbk, /VpnStrategy=3/);
    const gre = generateGreCli({ server: "1.2.3.4", clientAddress: "10.10.10.2/30", mtu: "1476", ttl: "64" });
    assert.match(gre.linux, /remote 1\.2\.3\.4 ttl 64/);
});

test("usage.js — dateOf anchors YYYY-MM-DD at local noon and trimPreCreationZeros removes pre-creation padding", () => {
    const d = dateOf({ date: "2026-09-01" });
    assert.equal(d.getFullYear(), 2026);
    assert.equal(d.getMonth(), 8);
    assert.equal(d.getDate(), 1);
    assert.equal(d.getHours(), 12);

    const padded = [
        { date: "2026-11-24", used_traffic: 0 },
        { date: "2026-11-25", used_traffic: 0 },
        { date: "2026-11-26", used_traffic: 174_000_000 },
    ];
    const trimmed = trimPreCreationZeros(padded, "2026-11-26T18:31:22Z");
    assert.equal(trimmed.length, 1);
    assert.equal(usageValOf(trimmed[0]), 174_000_000);
});

test("lifecycle.js — computeNextReset matches Rebecca 30-day rolling cycle (ho3ein, periodic & manual resets)", () => {
    const GiB = 1024 ** 3;

    // 1. Exact ho3ein case: created 2026-11-20T11:50:32Z, 0 prior resets
    const ho3einCtx = {
        resetStrategy: "month",
        createdAt: "2026-11-20T11:50:32Z",
        dataLimit: 100 * GiB,
        limitRaw: String(100 * GiB),
        usedTraffic: 38_524_779_398,
        lifetimeUsed: 38_524_779_398,
    };
    const expectedHo3einReset = Date.parse("2026-12-20T11:50:32Z");

    // On Nov 30: MUST target Dec 20 (NOT Dec 1!)
    const onNov30 = computeNextReset(ho3einCtx, { nowMs: Date.parse("2026-11-30T12:00:00Z") });
    assert.equal(onNov30.target.getTime(), expectedHo3einReset);
    assert.equal(onNov30.pendingWorker, false);

    // On Dec 2: MUST still target Dec 20 (NOT Jan 1!)
    const onDec2 = computeNextReset(ho3einCtx, { nowMs: Date.parse("2026-12-02T12:42:46Z") });
    assert.equal(onDec2.target.getTime(), expectedHo3einReset);
    assert.equal(onDec2.pendingWorker, false);

    // 30 minutes past due (waiting for Rebecca's 1h worker): pendingWorker = true ("soon")
    const pending = computeNextReset(ho3einCtx, { nowMs: expectedHo3einReset + 30 * 60_000 });
    assert.equal(pending.pendingWorker, true);

    // 2. Periodic reset user (h_saraf): created Oct 25 15:40:21Z, reset Nov 24 → keeps exact time-of-day
    const sarafRows = [
        { date: "2026-11-22", used_traffic: 0 },
        { date: "2026-11-23", used_traffic: 0 },
        { date: "2026-11-24", used_traffic: 105_137_083 },
        { date: "2026-12-02", used_traffic: 333_281_948 },
    ];
    const sarafCtx = {
        resetStrategy: "month",
        createdAt: "2026-10-25T15:40:21Z",
        dataLimit: 50 * GiB,
        limitRaw: String(50 * GiB),
        usedTraffic: 6_450_745_867,
        lifetimeUsed: 17_444_313_701,
    };
    const sarafReset = computeNextReset(sarafCtx, {
        dailyRows: sarafRows,
        nowMs: Date.parse("2026-12-02T12:45:00Z"),
    });
    assert.equal(sarafReset.target.toISOString(), "2026-12-24T15:40:21.000Z");

    // 3. Manual mid-cycle reset user (h_aynaz): created May 27, manually shifted to Nov 14 → Dec 14 (not Dec 23)
    const aynazRows = [
        { date: "2026-11-12", used_traffic: 0 },
        { date: "2026-11-13", used_traffic: 0 },
        { date: "2026-11-14", used_traffic: 412_716_758 },
        { date: "2026-12-02", used_traffic: 1_849_072_611 },
    ];
    const aynazCtx = {
        resetStrategy: "month",
        createdAt: "2026-05-27T13:11:56Z",
        dataLimit: 100 * GiB,
        limitRaw: String(100 * GiB),
        usedTraffic: 42_259_156_412,
        lifetimeUsed: 235_614_767_765,
    };
    const aynazReset = computeNextReset(aynazCtx, {
        dailyRows: aynazRows,
        nowMs: Date.parse("2026-12-02T12:45:00Z"),
    });
    assert.equal(aynazReset.target.toISOString().slice(0, 10), "2026-12-14");
    // Midday anchor grace on reset day itself (15:00Z while real reset is 17:46Z): stays pendingWorker
    const aynazGrace = computeNextReset(aynazCtx, {
        dailyRows: aynazRows,
        nowMs: Date.parse("2026-12-14T15:00:00Z"),
    });
    assert.equal(aynazGrace.pendingWorker, true);

    // 4. Same-day reset user with hourly anchor (ehsan): reset Dec 2 09:45Z → Jan 1
    const ehsanRows = [
        { date: "2026-12-01", used_traffic: 0 },
        { date: "2026-12-02", used_traffic: 309_628_053 },
    ];
    const ehsanHourly = [
        { timestamp: "2026-12-02T08:00:00Z", used_traffic: 0 },
        { timestamp: "2026-12-02T09:00:00Z", used_traffic: 120_000_000 },
        { timestamp: "2026-12-02T10:00:00Z", used_traffic: 189_628_053 },
    ];
    const ehsanCtx = {
        resetStrategy: "month",
        createdAt: "2024-09-23T16:06:15Z",
        dataLimit: 100 * GiB,
        limitRaw: String(100 * GiB),
        usedTraffic: 309_628_053,
        lifetimeUsed: 289_599_341_358,
    };
    const ehsanReset = computeNextReset(ehsanCtx, {
        dailyRows: ehsanRows,
        hourlyRows: ehsanHourly,
        nowMs: Date.parse("2026-12-02T12:45:00Z"),
    });
    assert.equal(ehsanReset.target.toISOString(), "2027-01-01T09:00:00.000Z");

    // trimCycleZeros strips pre-reset zero days wiped by Rebecca's DELETE FROM node_user_usages
    assert.equal(trimCycleZeros(sarafRows, sarafCtx).length, 2);
    assert.equal(trimCycleZeros(ehsanRows, ehsanCtx).length, 1);
});

test("lifecycle.js — computeBurnRate & computeServiceForecast cover reset safety, budgets, expiry & partial-day accuracy", () => {
    const GiB = 1024 ** 3;
    const nowMs = Date.parse("2026-12-02T12:42:46Z");

    // 1. ho3ein real traffic: ~3.2 GiB/day, 64.1 GiB left, resets in ~18d → safe_until_reset!
    const ho3einDaily = [
        { date: "2026-11-19", used_traffic: 0 },
        { date: "2026-11-20", used_traffic: 3_626_234_914 },
        { date: "2026-11-21", used_traffic: 2_819_460_162 },
        { date: "2026-11-22", used_traffic: 1_830_086_907 },
        { date: "2026-11-23", used_traffic: 4_020_314_691 },
        { date: "2026-11-24", used_traffic: 1_617_725_229 },
        { date: "2026-11-25", used_traffic: 4_099_541_424 },
        { date: "2026-11-26", used_traffic: 1_806_263_380 },
        { date: "2026-11-27", used_traffic: 3_459_328_898 },
        { date: "2026-11-28", used_traffic: 3_148_608_579 },
        { date: "2026-11-29", used_traffic: 2_672_201_166 },
        { date: "2026-11-30", used_traffic: 3_823_853_036 },
        { date: "2026-12-01", used_traffic: 2_615_815_880 },
        { date: "2026-12-02", used_traffic: 3_059_689_918 },
    ];
    const ho3einCtx = {
        resetStrategy: "month",
        createdAt: "2026-11-20T11:50:32Z",
        dataLimit: 100 * GiB,
        limitRaw: String(100 * GiB),
        usedTraffic: 38_524_779_398,
        lifetimeUsed: 38_524_779_398,
        expire: 0,
        expireRaw: "",
        nextPlans: [],
    };
    const effDays = computeEffectiveDays(ho3einDaily, ho3einCtx, nowMs);
    assert.ok(effDays > 11.9 && effDays < 12.2, `Expected ~12.04 effective days, got ${effDays}`);

    const fcHo3ein = computeServiceForecast(ho3einCtx, { dailyRows: ho3einDaily, nowMs });
    assert.equal(fcHo3ein.kind, "safe_until_reset");
    assert.equal(fcHo3ein.tone, "success");
    assert.equal(fcHo3ein.resetAt.toISOString(), "2026-12-20T11:50:32.000Z");
    assert.ok(fcHo3ein.spareBytes > 3 * GiB && fcHo3ein.spareBytes < 15 * GiB);

    // 2. Heavy user depleting BEFORE monthly reset → deplete_before_reset + safeDailyBudget
    const heavyDaily = [
        { date: "2026-11-28", used_traffic: 5 * GiB },
        { date: "2026-11-29", used_traffic: 5 * GiB },
        { date: "2026-11-30", used_traffic: 5 * GiB },
        { date: "2026-12-01", used_traffic: 5 * GiB },
        { date: "2026-12-02", used_traffic: 2.5 * GiB }, // half-day elapsed at 12:00 UTC → still 5 GiB/day!
    ];
    const heavyCtx = { ...ho3einCtx, usedTraffic: 50 * GiB, lifetimeUsed: 50 * GiB };
    const fcHeavy = computeServiceForecast(heavyCtx, {
        dailyRows: heavyDaily,
        nowMs: Date.parse("2026-12-02T12:00:00Z"),
    });
    assert.equal(fcHeavy.kind, "deplete_before_reset");
    assert.equal(fcHeavy.tone, "warning");
    assert.ok(Math.abs(fcHeavy.daysLeft - 10) < 0.3, `Expected ~10 days left, got ${fcHeavy.daysLeft}`);
    assert.ok(fcHeavy.safeDailyBudget > 2.7 * GiB && fcHeavy.safeDailyBudget < 2.9 * GiB);

    // 3. Partial-day immunity at 00:30 UTC: 5 days of 3 GiB/day + 0.05 GiB in first 30m today stays ~3 GiB/day
    const earlyMorningRows = [
        { date: "2026-11-27", used_traffic: 3 * GiB },
        { date: "2026-11-28", used_traffic: 3 * GiB },
        { date: "2026-11-29", used_traffic: 3 * GiB },
        { date: "2026-11-30", used_traffic: 3 * GiB },
        { date: "2026-12-01", used_traffic: 3 * GiB },
        { date: "2026-12-02", used_traffic: 0.05 * GiB },
    ];
    const morningBurn = computeBurnRate(earlyMorningRows, {
        ctx: { createdAt: "2026-11-01T00:00:00Z" },
        nowMs: Date.parse("2026-12-02T00:30:00Z"),
    });
    assert.ok(Math.abs(morningBurn.rateBytesPerDay / GiB - 3.0) < 0.05);

    // 4. Brand-new 15-minute account floor: 200 MiB in 15m does NOT extrapolate to ~19 GiB/day
    const newBurn = computeBurnRate([{ date: "2026-12-02", used_traffic: 200 * 1024 * 1024 }], {
        ctx: { createdAt: "2026-12-02T12:00:00Z" },
        nowMs: Date.parse("2026-12-02T12:15:00Z"),
    });
    assert.ok(newBurn.rateBytesPerDay < GiB, `Expected floored burn rate < 1 GiB/day, got ${newBurn.rateBytesPerDay}`);

    // 5. Plan expires BEFORE next reset: effectiveReset ignored, expire_before_deplete returned
    const expireEarlySec = Math.floor(Date.parse("2026-12-10T12:00:00Z") / 1000);
    const expireEarlyCtx = {
        ...ho3einCtx,
        expire: expireEarlySec,
        expireRaw: String(expireEarlySec),
    };
    const fcExpFirst = computeServiceForecast(expireEarlyCtx, { dailyRows: ho3einDaily, nowMs });
    assert.equal(fcExpFirst.kind, "expire_before_deplete");
    assert.ok(fcExpFirst.spareBytes > 30 * GiB);

    // 6. No reset + finite expiry where data runs out BEFORE expiry → deplete_at with safeDailyBudget
    const expireFarSec = Math.floor(Date.parse("2026-12-30T12:00:00Z") / 1000);
    const noResetCtx = {
        resetStrategy: "no_reset",
        createdAt: "2026-11-20T11:50:32Z",
        dataLimit: 100 * GiB,
        limitRaw: String(100 * GiB),
        usedTraffic: 50 * GiB,
        lifetimeUsed: 50 * GiB,
        expire: expireFarSec,
        expireRaw: String(expireFarSec),
        nextPlans: [],
    };
    const fcNoReset = computeServiceForecast(noResetCtx, {
        dailyRows: heavyDaily,
        nowMs: Date.parse("2026-12-02T12:00:00Z"),
    });
    assert.equal(fcNoReset.kind, "deplete_at");
    assert.ok(fcNoReset.safeDailyBudget > 1.7 * GiB && fcNoReset.safeDailyBudget < 1.9 * GiB);

    // 7. calendarDaysBetween aligns cleanly with calendar dates
    assert.equal(calendarDaysBetween(Date.parse("2026-12-02T12:00:00Z"), new Date(Date.parse("2026-12-20T11:50:32Z"))), 18);
    assert.equal(calendarDaysBetween(Date.parse("2026-12-02T12:00:00Z"), new Date(Date.parse("2026-12-02T12:00:00Z") + DAY_MS)), 1);
});

test("apps.js, qr.js & format.js — deep links, QR SVG, and filename/HTML escaping", () => {
    const deep = importUrl("v2rayng://install-sub?url={url_enc}&name={name}", "https://ex.com/sub/a", "ali");
    assert.equal(deep, "v2rayng://install-sub?url=https%3A%2F%2Fex.com%2Fsub%2Fa&name=ali");
    assert.equal(importUrl("hiddify://import/{url}#{name}", "https://ex.com/sub/a", "ali"), "hiddify://import/https://ex.com/sub/a#ali");
    assert.equal(importUrl("hiddify://import/{url}#{name}", "https://ex.com/sub/a", "My VPN"), "hiddify://import/https://ex.com/sub/a#My%20VPN");
    assert.equal(importUrl("hiddify://import/{url}#{name}", "https://ex.com/sub/a", ""), "hiddify://import/https://ex.com/sub/a", "Empty username must not leave dangling #");
    assert.equal(importUrl("hiddify://import/{url}#{name}", "https://ex.com/sub/a", "   "), "hiddify://import/https://ex.com/sub/a", "Whitespace username must not leave dangling #");
    assert.equal(importUrl("hiddify://import/{url}#{name}", "https://ex.com/sub/a", 0), "hiddify://import/https://ex.com/sub/a#0", "Numeric 0 username must be preserved");
    assert.equal(importUrl("hiddify://import/{url}#{name}", "https://ex.com/sub/{name}", ""), "hiddify://import/https://ex.com/sub/{name}", "Single-pass replace must not re-expand inside subUrl");
    assert.equal(importUrl("clash://install-config?url={url_enc}&name={name}", "https://ex.com/sub/a", ""), "clash://install-config?url=https%3A%2F%2Fex.com%2Fsub%2Fa&name=");
    assert.equal(importUrl("javascript:alert(1)", "https://ex.com", "a"), "");

    const svg = qrSvg("https://example.com/sub/alice");
    assert.match(svg, /^<svg\b/);
    const fallbackSvg = qrSvg("x".repeat(4000), { errorText: "Too long" });
    assert.match(fallbackSvg, /Too long/);

    assert.equal(safeFileName("../bad:name\x00", "aurora", ".conf"), "bad-name.conf");
    assert.equal(escapeHtml("<script>\"'&"), "&lt;script&gt;&quot;&#39;&amp;");
    assert.ok(!escapeAttr('" onclick="alert(1)').includes('"'));
});

test("build artifact — dist/index.html places AURORA_BRAND before blocking head script and passes guard", () => {
    const distHtml = readFileSync(resolve(ROOT, "dist/index.html"), "utf8");
    const brandPos = distHtml.indexOf("window.AURORA_BRAND =");
    const resolverPos = distHtml.indexOf("aurora-default-theme");
    const headEndPos = distHtml.indexOf("</head>");
    assert.ok(brandPos > 0 && brandPos < headEndPos, "window.AURORA_BRAND must be defined inside <head>");
    assert.ok(brandPos > resolverPos, "window.AURORA_BRAND must appear after <meta> tags");
    const scriptAfterBrand = distHtml.indexOf("new URLSearchParams(location.search)");
    assert.ok(brandPos < scriptAfterBrand, "window.AURORA_BRAND must precede the blocking pref resolver script");
});

test("install.sh — patch_branding safely handles '};' and '$' in branding fields and preserves extra brand keys", () => {
    const distPath = resolve(ROOT, "dist/index.html");
    const tmpDir = mkdtempSync(join(tmpdir(), "aurora-test-"));
    const targetFile = join(tmpDir, "index.html");
    try {
        copyFileSync(distPath, targetFile);
        // Seed an extra custom key ("alerts": false) inside window.AURORA_BRAND
        let seeded = readFileSync(targetFile, "utf8").replace(
            /window\.AURORA_BRAND\s*=\s*\{.*?\};/,
            'window.AURORA_BRAND = {"name":"OldBrand","alerts":false};'
        );
        execFileSync("python3", ["-c", "import sys; open(sys.argv[1],'w').write(sys.stdin.read())", targetFile], { input: seeded });

        // Run install.sh branding patch via bash sourcing / CLI simulation on targetFile
        const scriptPath = resolve(ROOT, "install.sh");
        execFileSync("bash", [
            scriptPath,
            "--target", targetFile,
            "--brand", "$kyLink VIP",
            "--support", "https://t.me/SkySupport",
            "--lang", "fa",
            "--theme", "auroralight",
            "--announce", "Notice: maintenance {22:00}; back soon;",
            "--no-server-breakdown",
        ], { env: { ...process.env, PATH: process.env.PATH } });

        // Wait: install.sh downloads fresh dist/index.html AND preserves CUR_BRAND_RAW from targetFile!
        const patched = readFileSync(targetFile, "utf8");
        assert.ok(patched.includes("<title>$kyLink VIP</title>"), "Brand with $ should not be corrupted");
        assert.ok(patched.includes('lang="fa"'), "html lang should be fa");
        assert.ok(patched.includes('dir="rtl"'), "html dir should be rtl");
        assert.ok(patched.includes('data-theme="auroralight"'), "html theme should be auroralight");

        const m = /window\.AURORA_BRAND\s*=\s*(\{[\s\S]*?\});<\/script>/.exec(patched);
        assert.ok(m, "window.AURORA_BRAND script tag must remain valid");
        const parsedBrand = JSON.parse(m[1]);
        assert.equal(parsedBrand.name, "$kyLink VIP");
        assert.equal(parsedBrand.announcement, "Notice: maintenance {22:00}; back soon;");
        assert.equal(parsedBrand.alerts, false, "Extra custom keys like alerts:false must survive updates");
        assert.equal(parsedBrand.serverBreakdown, false);

        // Now run `--auto` (no CLI flags) and verify 2-byte "fa" + "auroralight" + "$kyLink VIP" + "};" all survive round-trip!
        execFileSync("bash", [
            scriptPath,
            "--auto",
            "--target", targetFile,
        ], { env: { ...process.env, PATH: process.env.PATH } });

        const afterAuto = readFileSync(targetFile, "utf8");
        const mAuto = /window\.AURORA_BRAND\s*=\s*(\{[\s\S]*?\});<\/script>/.exec(afterAuto);
        assert.ok(mAuto, "window.AURORA_BRAND must remain valid after --auto");
        const autoBrand = JSON.parse(mAuto[1]);
        assert.equal(autoBrand.name, "$kyLink VIP");
        assert.equal(autoBrand.defaultLang, "fa");
        assert.equal(autoBrand.defaultTheme, "auroralight");
        assert.equal(autoBrand.supportUrl, "https://t.me/SkySupport");
        assert.equal(autoBrand.announcement, "Notice: maintenance {22:00}; back soon;");
        assert.equal(autoBrand.alerts, false);
        assert.equal(autoBrand.serverBreakdown, false);
        assert.ok(afterAuto.includes('lang="fa"'));
        assert.ok(afterAuto.includes('dir="rtl"'));
        assert.ok(afterAuto.includes('data-theme="auroralight"'));

        // Verify build guard ACTUALLY passes on the patched targetFile!
        execFileSync("node", [resolve(ROOT, "scripts/build.mjs"), "--guard-only", targetFile], { cwd: ROOT });

        // Test pongo2 delimiter neutralization in --brand (must NOT crash Rebecca's renderer!)
        execFileSync("bash", [
            scriptPath,
            "--target", targetFile,
            "--brand", "Sky {{VIP}} {%x%} $Link",
        ], { env: { ...process.env, PATH: process.env.PATH } });
        execFileSync("node", [resolve(ROOT, "scripts/build.mjs"), "--guard-only", targetFile], { cwd: ROOT });

        // Test --alerts and --github-proxy flags + clearing with '-'
        execFileSync("bash", [
            scriptPath,
            "--target", targetFile,
            "--alerts", "0",
            "--github-proxy", "https://gh.example.ir/",
        ], { env: { ...process.env, PATH: process.env.PATH } });
        const afterProxy = readFileSync(targetFile, "utf8");
        const mProxy = /window\.AURORA_BRAND\s*=\s*(\{[\s\S]*?\});<\/script>/.exec(afterProxy);
        const proxyBrand = JSON.parse(mProxy[1]);
        assert.equal(proxyBrand.alerts, false);
        assert.equal(proxyBrand.githubProxy, "https://gh.example.ir/");

        execFileSync("bash", [
            scriptPath,
            "--target", targetFile,
            "--alerts", "1",
            "--github-proxy", "-",
        ], { env: { ...process.env, PATH: process.env.PATH } });
        const afterClear = readFileSync(targetFile, "utf8");
        const mClear = /window\.AURORA_BRAND\s*=\s*(\{[\s\S]*?\});<\/script>/.exec(afterClear);
        const clearBrand = JSON.parse(mClear[1]);
        assert.equal("alerts" in clearBrand, false, "--alerts 1 should re-enable alerts");
        assert.equal("githubProxy" in clearBrand, false, "--github-proxy - should clear githubProxy");

        // Test interactive prompt_branding_wizard wiring for CUR_ALERTS & CUR_GH_PROXY
        const runWizard = (stdinLines) => {
            execFileSync("bash", [
                "-c",
                'source <(sed \'/^main "\\$@"$/d\' "$1"); prompt_branding_wizard "$2"',
                "_",
                scriptPath,
                targetFile,
            ], {
                input: stdinLines.join("\n") + "\n",
                env: {
                    ...process.env,
                    AURORA_INSTALL_REEXEC: "1",
                    AURORA_USE_STDIN: "1",
                    PATH: process.env.PATH,
                },
            });
            const html = readFileSync(targetFile, "utf8");
            const match = /window\.AURORA_BRAND\s*=\s*(\{[\s\S]*?\});<\/script>/.exec(html);
            assert.ok(match, "window.AURORA_BRAND must stay valid after wizard");
            return JSON.parse(match[1]);
        };

        // Disable alerts (2) and set GitHub download mirror via wizard prompts
        const wiz1 = runWizard([
            "WizardBrand", // Brand Name
            "",            // Support Link (keep)
            "",            // Logo URL
            "",            // Announcement Banner
            "",            // Language (keep)
            "",            // Theme (keep)
            "",            // Server Breakdown (keep)
            "2",           // Smart Web Push Alerts -> disable
            "https://gh-mirror.example.ir/", // GitHub Download Mirror
        ]);
        assert.equal(wiz1.name, "WizardBrand");
        assert.equal(wiz1.alerts, false, "Wizard choice 2 must set alerts:false");
        assert.equal(wiz1.githubProxy, "https://gh-mirror.example.ir/", "Wizard must save githubProxy");

        // Pressing Enter on every prompt must preserve CUR_ALERTS=0 and CUR_GH_PROXY
        const wiz2 = runWizard(["", "", "", "", "", "", "", "", ""]);
        assert.equal(wiz2.alerts, false, "Wizard Enter default must preserve CUR_ALERTS=0");
        assert.equal(wiz2.githubProxy, "https://gh-mirror.example.ir/", "Wizard Enter default must preserve CUR_GH_PROXY");

        // Unrecognized typos must preserve disabled flags instead of flipping them to enabled
        const wizTypo = runWizard(["", "", "", "", "", "", "xyz", "xyz", ""]);
        assert.equal(wizTypo.serverBreakdown, false, "Wizard typo must preserve CUR_SERVER_BREAKDOWN=0");
        assert.equal(wizTypo.alerts, false, "Wizard typo must preserve CUR_ALERTS=0");

        // Re-enable alerts (1) & serverBreakdown (y) and clear mirror with '-'
        const wiz3 = runWizard(["", "", "", "", "", "", "y", "1", "-"]);
        assert.equal(wiz3.serverBreakdown, true, "Wizard 'y' must re-enable serverBreakdown");
        assert.equal("alerts" in wiz3, false, "Wizard choice 1 must re-enable alerts");
        assert.equal("githubProxy" in wiz3, false, "Wizard '-' must clear githubProxy");

        // Shorthand 'n' must disable both serverBreakdown and alerts
        const wizNo = runWizard(["", "", "", "", "", "", "n", "n", ""]);
        assert.equal(wizNo.serverBreakdown, false, "Wizard 'n' must disable serverBreakdown");
        assert.equal(wizNo.alerts, false, "Wizard 'n' must disable alerts");

        // Interactive Option 3 must honor --target as the default Template path (not live production path!)
        const stubBin = join(tmpDir, "stub-bin");
        mkdirSync(stubBin, { recursive: true });
        writeFileSync(join(stubBin, "systemctl"), "#!/usr/bin/env bash\nexit 1\n", { mode: 0o755 });
        execFileSync("bash", [scriptPath, "--target", targetFile], {
            input: [
                "3",           // Customize Existing Template
                "",            // Enter MUST keep --target (targetFile), NOT /var/lib/rebecca/...
                "MenuBrand",   // Brand Name
                "", "", "", "", "", "1", "1", "https://menu.mirror.ir/",
            ].join("\n") + "\n",
            env: {
                ...process.env,
                AURORA_INSTALL_REEXEC: "1",
                AURORA_USE_STDIN: "1",
                AURORA_ALLOW_NON_ROOT: "1",
                PATH: `${stubBin}:${process.env.PATH}`,
            },
        });
        const afterMenu = readFileSync(targetFile, "utf8");
        const mMenu = /window\.AURORA_BRAND\s*=\s*(\{[\s\S]*?\});<\/script>/.exec(afterMenu);
        const menuBrand = JSON.parse(mMenu[1]);
        assert.equal(menuBrand.name, "MenuBrand", "Interactive Option 3 Enter must patch --target");
        assert.equal(menuBrand.githubProxy, "https://menu.mirror.ir/");
        assert.equal("alerts" in menuBrand, false);
        execFileSync("node", [resolve(ROOT, "scripts/build.mjs"), "--guard-only", targetFile], { cwd: ROOT });
    } finally {
        rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("apps.json & apps.js — catalogue integrity, regex filters (rejecting .sig/-fdroid/-dev-/-legacy), and 4-layer resolver", async () => {
    const catalogue = JSON.parse(readFileSync(resolve(ROOT, "src/apps.json"), "utf8"));
    assert.ok(Array.isArray(catalogue) && catalogue.length >= 18, "Catalogue should include all proxy & VPN clients");

    // 1. Validate every entry & compile every regex
    const byId = new Map();
    for (const app of catalogue) {
        assert.ok(app.id && app.name, "Each app needs id and name");
        assert.ok(!byId.has(app.id), `Duplicate app id: ${app.id}`);
        byId.set(app.id, app);
        assert.ok(Array.isArray(app.os) && app.os.length > 0, `${app.name} needs os[]`);
        if (app.github && app.github.assets) {
            for (const [os, pats] of Object.entries(app.github.assets)) {
                assert.ok(app.fallbackDownloads && app.fallbackDownloads[os] && app.fallbackDownloads[os].url,
                    `${app.name} [${os}] must ship verified fallbackDownloads`);
                for (const pat of Object.values(pats)) {
                    assert.doesNotThrow(() => new RegExp(pat));
                }
            }
        }
    }

    // 2. Regex precision against realistic noisy GitHub asset lists
    const mkAssets = (names) => names.map((n, i) => ({
        name: n,
        browser_download_url: `https://github.com/org/repo/releases/download/v1/${n}`,
        size: (i + 1) * 1024 * 1024,
    }));

    const v2ng = matchGithubAssets(mkAssets([
        "v2rayN-public-key.asc",
        "v2rayNG_2.3.15-fdroid_arm64-v8a.apk",
        "v2rayNG_2.3.15-fdroid_arm64-v8a.apk.sig",
        "v2rayNG_2.3.15_arm64-v8a.apk.sig",
        "v2rayNG_2.3.15_arm64-v8a.apk",
        "v2rayNG_2.3.15_universal.apk",
        "v2rayNG_2.3.15_armeabi-v7a.apk",
        "v2rayNG_2.3.15_x86_64.apk",
    ]), byId.get("v2rayng").github.assets.Android);
    assert.equal(v2ng.byKey.arm64.name, "v2rayNG_2.3.15_arm64-v8a.apk");
    assert.equal(v2ng.byKey.default.name, "v2rayNG_2.3.15_universal.apk");

    const flclash = matchGithubAssets(mkAssets([
        "FlClash-dev-0.9.5-android-arm64.apk",
        "FlClash-dev-0.9.5-windows-amd64-setup.exe",
        "FlClash-0.9.5-android-arm64.apk",
        "FlClash-0.9.5-windows-amd64-setup.exe",
        "FlClash-0.9.5-SHA256SUMS",
    ]), byId.get("flclash").github.assets.Android);
    assert.equal(flclash.byKey.arm64.name, "FlClash-0.9.5-android-arm64.apk");

    const sbox = matchGithubAssets(mkAssets([
        "SFA-1.14.9-legacy-android-5-arm64-v8a.apk",
        "SFA-1.14.9-legacy-android-5-universal.apk",
        "SFA-1.14.9-arm64-v8a.apk",
        "SFA-1.14.9-universal.apk",
    ]), byId.get("sing-box").github.assets.Android);
    assert.equal(sbox.byKey.arm64.name, "SFA-1.14.9-arm64-v8a.apk");
    assert.equal(sbox.byKey.default.name, "SFA-1.14.9-universal.apk");

    const cvr = matchGithubAssets(mkAssets([
        "Clash.Verge_2.5.10_x64_fixed_webview2-setup.exe",
        "Clash.Verge_2.5.10_x64-setup.exe.sig",
        "Clash.Verge_2.5.10_x64-setup.exe",
        "Clash.Verge_2.5.10_arm64-setup.exe",
    ]), byId.get("clash-verge-rev").github.assets.Windows);
    assert.equal(cvr.byKey.x64.name, "Clash.Verge_2.5.10_x64-setup.exe");
    assert.equal(cvr.byKey.arm64.name, "Clash.Verge_2.5.10_arm64-setup.exe");

    const throne = matchGithubAssets(mkAssets([
        "Throne-1.4.6-debian-amd64-system-qt.deb",
        "Throne-1.4.6-debian-amd64.deb",
        "Throne-1.4.6-macoslegacy-amd64.zip",
        "Throne-1.4.6-windowslegacy64.zip",
    ]), byId.get("throne").github.assets.Linux);
    assert.equal(throne.byKey.x64.name, "Throne-1.4.6-debian-amd64.deb");

    const amnezia = matchGithubAssets(mkAssets([
        "AmneziaVPN_5.1.1.10_android9-10_arm64-v8a.apk",
        "AmneziaVPN_5.1.1.10_android11+_arm64-v8a.apk",
    ]), byId.get("amneziavpn").github.assets.Android);
    assert.equal(amnezia.byKey.arm64.name, "AmneziaVPN_5.1.1.10_android11+_arm64-v8a.apk");

    // 3. Layer 0 synchronous & async direct download (0 API calls)
    const syncHappWinArm = resolveSyncDownload(byId.get("happ"), "Windows", "arm64");
    assert.ok(syncHappWinArm && typeof syncHappWinArm.then !== "function", "resolveSyncDownload must return synchronously (not a Promise)");
    assert.equal(syncHappWinArm.source, "direct");
    assert.match(syncHappWinArm.url, /setup-Happ\.arm64\.exe$/);

    const syncHappIos = resolveSyncDownload(byId.get("happ"), "iOS", "", { githubProxy: "https://gh.example.ir/" });
    assert.equal(syncHappIos.source, "store");
    assert.equal(syncHappIos.url, syncHappIos.rawUrl, "App Store URL must never be rewritten through githubProxy");

    const syncLegacy = resolveSyncDownload(
        { name: "LegacyApp", os: ["Android"], link: "https://example.com/client.apk" },
        "Android",
        "arm64"
    );
    assert.equal(syncLegacy.source, "direct");
    assert.equal(syncLegacy.url, "https://example.com/client.apk");
    const syncEmptyPatterns = resolveSyncDownload(
        { name: "EmptyGh", os: ["Android"], github: { repo: "a/b", assets: { Android: {} } }, link: "https://example.com/client.apk" },
        "Android",
        "arm64"
    );
    assert.equal(syncEmptyPatterns?.source, "direct", "Empty github.assets[os] must fall back synchronously");
    assert.equal(resolveSyncDownload(null, "Android", ""), null);

    let fetchCalls = 0;
    const happWinArm = await resolveAppDownload(byId.get("happ"), "Windows", "arm64", {
        fetchFn: async () => { fetchCalls++; throw new Error("should not call API for Layer 0"); },
    });
    assert.equal(fetchCalls, 0);
    assert.equal(happWinArm.source, "direct");
    assert.match(happWinArm.url, /setup-Happ\.arm64\.exe$/);

    const happIos = await resolveAppDownload(byId.get("happ"), "iOS", "");
    assert.equal(happIos.source, "store");
    assert.equal(isStoreUrl(happIos.url), true);
    assert.equal(isDirectBinaryUrl(happWinArm.url), true);

    // 4. Layer 2 GitHub API -> Layer 1 6h Cache (sync + async) -> Expiry -> Layer 3 403 Fallback
    const memStore = new Map();
    const storageGet = (k) => (memStore.has(k) ? memStore.get(k) : null);
    const storageSet = (k, v) => { memStore.set(k, v); };
    let apiHits = 0;
    const okFetch = async () => {
        apiHits++;
        return {
            ok: true,
            status: 200,
            json: async () => ({
                tag_name: "9.9.9",
                assets: mkAssets([
                    "v2rayNG_9.9.9-fdroid_arm64-v8a.apk",
                    "v2rayNG_9.9.9_arm64-v8a.apk",
                    "v2rayNG_9.9.9_universal.apk",
                ]),
            }),
        };
    };

    const t0 = 1_800_000_000_000;
    // Uncached GitHub app must return null from resolveSyncDownload so caller runs async Layer-2 API
    assert.equal(
        resolveSyncDownload(byId.get("v2rayng"), "Android", "arm64", { storageGet, nowMs: t0 }),
        null,
        "Uncached GitHub release must return null from resolveSyncDownload"
    );

    const rLive = await resolveAppDownload(byId.get("v2rayng"), "Android", "arm64", {
        fetchFn: okFetch, storageGet, storageSet, nowMs: t0,
    });
    assert.equal(apiHits, 1);
    assert.equal(rLive.source, "github");
    assert.equal(rLive.version, "9.9.9");
    assert.match(rLive.url, /v2rayNG_9\.9\.9_arm64-v8a\.apk$/);

    // Within 6h TTL, resolveSyncDownload resolves Layer-1 cache synchronously!
    const syncCached = resolveSyncDownload(byId.get("v2rayng"), "Android", "arm64", {
        storageGet, nowMs: t0 + 2 * 3600 * 1000, githubProxy: "https://gh.example.ir/",
    });
    assert.ok(syncCached && syncCached.source === "cache");
    assert.equal(syncCached.version, "9.9.9");
    assert.ok(syncCached.url.startsWith("https://gh.example.ir/https://github.com/"));
    assert.match(syncCached.url, /v2rayNG_9\.9\.9_arm64-v8a\.apk$/);

    // After 6h TTL expiry, resolveSyncDownload returns null so async Layer-2 refreshes
    assert.equal(
        resolveSyncDownload(byId.get("v2rayng"), "Android", "arm64", { storageGet, nowMs: t0 + 7 * 3600 * 1000 }),
        null,
        "Expired GitHub cache must return null from resolveSyncDownload"
    );

    // Cached partial release (0 assets matching OS) falls back synchronously to Layer-3 fallbackDownloads
    memStore.set("aurora_gh_rel:KaringX/karing", JSON.stringify({
        ts: t0,
        tag: "v9.9.9",
        assets: [{ name: "karing_9.9.9_macos_universal.dmg", url: "https://github.com/KaringX/karing/releases/download/v9.9.9/karing_9.9.9_macos_universal.dmg", size: 1234 }],
    }));
    const syncPartialFb = resolveSyncDownload(byId.get("karing"), "Windows", "x64", {
        storageGet, nowMs: t0 + 1000,
    });
    assert.ok(syncPartialFb && syncPartialFb.source === "fallback");
    assert.match(syncPartialFb.url, /windows_x64\.exe$/);

    // Second async call within 6h must serve from cache without hitting API
    const rCached = await resolveAppDownload(byId.get("v2rayng"), "Android", "default", {
        fetchFn: okFetch, storageGet, storageSet, nowMs: t0 + 2 * 3600 * 1000,
    });
    assert.equal(apiHits, 1);
    assert.equal(rCached.source, "cache");
    assert.match(rCached.url, /v2rayNG_9\.9\.9_universal\.apk$/);

    // After 6h expiry + HTTP 403 rate limit -> Layer 3 verified fallbackDownloads!
    const rFallback = await resolveAppDownload(byId.get("v2rayng"), "Android", "arm64", {
        fetchFn: async () => ({ ok: false, status: 403 }),
        storageGet,
        storageSet,
        nowMs: t0 + 7 * 3600 * 1000,
        githubProxy: "https://gh.example.ir/",
    });
    assert.equal(rFallback.source, "fallback");
    assert.ok(rFallback.url.startsWith("https://gh.example.ir/https://github.com/2dust/v2rayNG/releases/download/"));
    assert.match(rFallback.url, /arm64-v8a\.apk$/);

    // 5. githubProxy & importUrl rewriting safety (including $& replacement metacharacters)
    const ghBin = "https://github.com/Happ-proxy/happ-android/releases/latest/download/Happ.apk";
    assert.equal(applyGithubProxy(ghBin, "https://gh.example.ir/"), "https://gh.example.ir/" + ghBin);
    assert.equal(applyGithubProxy(ghBin, "https://gh.example.ir/?u={url_enc}"), "https://gh.example.ir/?u=" + encodeURIComponent(ghBin));
    const dollarBin = "https://github.com/org/repo/releases/download/v1/App-$&.apk";
    assert.equal(applyGithubProxy(dollarBin, "https://gh.example.ir/{url}"), "https://gh.example.ir/" + dollarBin);
    assert.equal(importUrl("happ://add/{url}", "https://ex.com/sub/tok$&123", "ali"), "happ://add/https://ex.com/sub/tok$&123");
    assert.equal(applyGithubProxy("https://apps.apple.com/app/happ/id6504287215", "https://gh.example.ir/"), "https://apps.apple.com/app/happ/id6504287215");
    assert.equal(applyGithubProxy("https://api.github.com/repos/2dust/v2rayNG/releases/latest", "https://gh.example.ir/"), "https://api.github.com/repos/2dust/v2rayNG/releases/latest");
    assert.equal(applyGithubProxy(ghBin, "javascript:alert(1)"), ghBin);

    // 6. OS & architecture detection + priority picker
    assert.equal(detectOsSync("Mozilla/5.0 (Linux; Android 14; SM-S928B) AppleWebKit/537.36"), "Android");
    assert.equal(detectOsSync("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)"), "iOS");
    assert.equal(detectOsSync("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", 5), "iOS", "iPadOS desktop Safari must detect as iOS");
    assert.equal(detectOsSync("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", 0), "macOS");
    assert.equal(detectOsSync("Mozilla/5.0 (Windows NT 10.0; Win64; x64)"), "Windows");
    assert.equal(detectOsSync("Mozilla/5.0 (X11; Ubuntu; Linux x86_64)"), "Linux");
    assert.equal(detectOsSync("CustomBot/1.0"), "", "Unknown UA must return empty OS so no tab falsely claims 'best for this device'");

    assert.equal(detectArchSync("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", "Apple M3 GPU"), "arm64");
    assert.equal(detectArchSync("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)", "Intel Iris Plus"), "x64");
    assert.equal(detectArchSync("Mozilla/5.0 (Windows NT 10.0; Win64; x64)"), "x64");
    assert.equal(detectArchSync("Mozilla/5.0 (Linux; Android 14; arm64-v8a)"), "arm64");
    assert.equal(pickArchEntry({ arm64: "A", default: "U" }, "arm64").value, "A");
    assert.equal(pickArchEntry({ arm64: "A", default: "U" }, "").value, "U");

    // 7. Smart VPN app hiding & XHTTP sorting
    const xrayOnlyAndroid = filterAndSortApps(catalogue, "Android", {
        hasXhttp: true,
        activeVpnProtocols: new Set(),
        showAllVpn: false,
    });
    assert.equal(xrayOnlyAndroid.shown.some((a) => a.category === "vpn"), false, "VPN apps hidden by default on Xray-only sub");
    assert.ok(xrayOnlyAndroid.hiddenVpnCount >= 4, "Hidden VPN count reported for toggle button");
    const sboxIdx = xrayOnlyAndroid.shown.findIndex((a) => a.id === "sing-box");
    const happIdx = xrayOnlyAndroid.shown.findIndex((a) => a.id === "happ");
    assert.ok(happIdx >= 0 && sboxIdx > happIdx, "sing-box should sort below XHTTP-compatible apps when XHTTP is present");

    const withAwg = filterAndSortApps(catalogue, "Android", {
        hasXhttp: true,
        activeVpnProtocols: new Set(["awg"]),
        showAllVpn: false,
    });
    assert.ok(withAwg.shown.some((a) => a.id === "amneziawg"), "AmneziaWG auto-shown when awg protocol is active");
    assert.equal(withAwg.shown.some((a) => a.id === "wireguard"), false, "Unmatched WireGuard stays hidden");

    const toggledAll = filterAndSortApps(catalogue, "Android", {
        hasXhttp: false,
        activeVpnProtocols: new Set(),
        showAllVpn: true,
    });
    assert.ok(toggledAll.shown.some((a) => a.id === "openvpn-connect") && toggledAll.hiddenVpnCount === 0);

    // 8. collectAppVariants: EVERY app+OS in catalogue has non-empty labels & a best item across arches
    const karingMac = collectAppVariants(byId.get("karing"), "macOS", "arm64");
    assert.ok(karingMac.items.length >= 3, "Karing macOS should include dmg, pkg, and App Store");
    assert.equal(karingMac.items[0].best, true);
    assert.ok(karingMac.items.some((it) => it.kind === "store"));

    for (const app of catalogue) {
        for (const os of app.os) {
            for (const arch of ["", "arm64", "x64"]) {
                const res = collectAppVariants(app, os, arch);
                assert.ok(res.items.length > 0, `${app.name} [${os}] (${arch || "default"}) must have modal variants`);
                assert.equal(res.items[0].best, true, `${app.name} [${os}] (${arch || "default"}) must mark top item best`);
                for (const item of res.items) {
                    assert.ok(item.label && item.label.trim().length > 0, `${app.name} [${os}] variant has blank label`);
                }
            }
        }
    }

    // 9. collectAppVariants falls back to fallbackDownloads when a live release has 0 matching OS assets
    const karingPartial = collectAppVariants(byId.get("karing"), "Windows", "x64", {
        release: {
            tag: "v9.9.9",
            assets: mkAssets(["karing_9.9.9_macos_universal.dmg"]),
        },
    });
    assert.ok(karingPartial.items.length >= 2, "Partial upstream release must fall back to verified fallbackDownloads");
    assert.equal(karingPartial.items[0].best, true);

    // 10. collectAppVariants supports legacy window.AURORA_APPS entries with only `app.link`,
    //     and never mislabels version numbers like `1.64.0` as `x64 (64-bit)`
    const legacy = collectAppVariants(
        { name: "MyCustomApp", os: ["Android"], link: "https://example.com/custom.apk", urlScheme: "my://add/{url}" },
        "Android",
        "arm64"
    );
    assert.equal(legacy.items.length, 1);
    assert.equal(legacy.items[0].label, "custom.apk");
    assert.equal(legacy.items[0].best, true);

    const v2raynDesktop = byId.get("v2rayn").variants.Windows.find((v) => /windows-64-desktop\.zip$/.test(v.url));
    assert.equal(v2raynDesktop?.label, "Windows x64 (Avalonia UI .zip)");

    const ver64 = collectAppVariants({
        name: "VerApp",
        os: ["Android"],
        github: { repo: "a/b", assets: { Android: { default: "^VerApp-.*\\.apk$" } } },
        fallbackDownloads: {
            Android: { version: "1.64.0", url: "https://github.com/a/b/releases/download/1.64.0/VerApp-1.64.0.apk" },
        },
    }, "Android", "");
    assert.notEqual(ver64.items[0].label, "x64 (64-bit)", "Version containing 64 must not be mislabeled x64");

    // 11. Cross-OS viewing (forCurrentDevice: false) never marks any variant as `best` ("Best for this device"),
    //     while still sorting the primary installer first and omitting internal sorting flags
    const karingIosOnAndroid = collectAppVariants(byId.get("karing"), "iOS", "", { forCurrentDevice: false });
    assert.equal(karingIosOnAndroid.items.length, 1);
    assert.equal(karingIosOnAndroid.items[0].best, false, "iOS variant viewed on Android must not be marked best for device");
    assert.equal("_primary" in karingIosOnAndroid.items[0], false, "Internal _primary flag must not leak");

    const happWinOnAndroid = collectAppVariants(byId.get("happ"), "Windows", "", { forCurrentDevice: false });
    assert.ok(happWinOnAndroid.items.length >= 2);
    assert.equal(happWinOnAndroid.items.some((it) => it.best), false, "No Windows variant may be marked best when viewed on Android");
    assert.match(happWinOnAndroid.items[0].rawUrl, /x64\.exe$/, "Primary x64 installer should still appear first");

    const karingAndroid = collectAppVariants(byId.get("karing"), "Android", "", { forCurrentDevice: true });
    assert.equal(karingAndroid.items[0].label, "Universal", "Karing fat ARM APK should display clean Universal label");
    assert.equal(karingAndroid.items[0].best, true, "Matching device OS marks primary variant best");
});

test("regression fixes — escapeAttr emojis, parseConfigMeta SNI/Host/Mode, PBK injection, deriveState ISO, Persian countries, proxy rewrites & unsorted lifecycle", () => {
    // 1. escapeAttr preserves UTF-16 astral emoji surrogate pairs intact while escaping HTML breakout chars
    const attr = escapeAttr('Germany 🇩🇪 "XHTTP" <ok>\nline2');
    assert.ok(attr.includes("🇩🇪"), "Flag emoji must survive escapeAttr intact");
    assert.ok(!attr.includes('"') && !attr.includes("<") && !attr.includes(">") && !attr.includes("\n"));
    assert.ok(attr.includes("&#10;"), "Newlines must be entity-encoded");

    // 2. parseConfigMeta extracts XHTTP mode and keeps SNI & Host distinct
    const xhttpUri = "vless://uuid@edge.example.com:443?type=xhttp&mode=packet-up&security=tls&sni=sni.example.com&host=host.example.com&path=%2Fsplit#DE";
    const meta = parseConfigMeta(xhttpUri);
    assert.equal(meta.transport, "XHTTP");
    assert.equal(meta.mode, "packet-up");
    assert.equal(meta.sni, "sni.example.com");
    assert.equal(meta.host, "host.example.com");

    // 3. generatePbkEntry strips CRLF injection in server & username
    const pbk = generatePbkEntry({
        remark: "Test\r\n[Evil]",
        server: "vpn.example.com\r\nAutoLogon=1",
        username: "alice\nEvil=1",
        protocol: "l2tp",
    });
    assert.ok(!pbk.includes("\r\nAutoLogon=1\r\n"), "CRLF injection into server must be stripped");
    assert.ok(!pbk.includes("\nEvil=1"), "Newline injection into username must be stripped");

    // 4. parseExpireSec & deriveState handle ISO dates and invalid strings safely
    const futureIso = "2099-01-01T00:00:00Z";
    const futureSec = parseExpireSec(futureIso);
    assert.ok(futureSec > 4_000_000_000, "ISO date must parse to real epoch seconds, not 2099");
    assert.equal(deriveState({ status: "active", statusClass: "active", expireRaw: futureIso, expire: futureSec }), "active");
    assert.equal(parseExpireSec("not-a-date"), 0);
    assert.equal(deriveState({ status: "active", statusClass: "active", expireRaw: "not-a-date", expire: 0 }), "active");

    // 5. Proxy prefix detection & Web Push path dedup + logo URL guard + VPN protocol collector
    assert.equal(detectProxyPrefixFromPaths("/subscription/sub/abc", ["/sub/abc"]), "/subscription");
    const wp = resolveWebPushConfig({
        webPushKey: "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U",
        webPushBase: "/subscription/sub/abc/push",
    }, "/subscription", "/subscription/sub/abc");
    assert.equal(wp.base, "/subscription/sub/abc/push", "Must NOT double-prefix /subscription/subscription/...");
    assert.equal(isSafeLogoUrl("https://cdn.example.com/logo.png"), true);
    assert.equal(isSafeLogoUrl("/assets/logo.png"), true);
    assert.equal(isSafeLogoUrl("//evil.example.com/logo.png"), false);
    assert.equal(isSafeLogoUrl("javascript:alert(1)"), false);

    const protos = collectVpnProtocols({ ovpnLinks: ["https://x/a.ovpn"], wgLinks: [], awgLinks: [] }, { anyconnect: [{}] });
    assert.equal(protos.has("ovpn"), true);
    assert.equal(protos.has("anyconnect"), true);

    // hasXhttpConfig detects both VLESS query-param and VMess JSON XHTTP configs
    const vmessXhttp = "vmess://" + Buffer.from(JSON.stringify({ v: "2", ps: "DE", add: "ex.com", port: 443, net: "xhttp" })).toString("base64");
    assert.equal(hasXhttpConfig([vmessXhttp]), true);
    assert.equal(hasXhttpConfig(["vless://id@ex.com:443?type=tcp#DE"]), false);

    // 6. Persian country detection (pre-compiled regexes)
    assert.equal(countryOf("سرور آلمان ۱")?.code, "DE");
    assert.equal(countryOf("هلند (XHTTP)")?.code, "NL");
    assert.equal(countryOf("آمریکا ویژه")?.code, "US");
    assert.equal(countryOf("ایرلند")?.code, "IE", "Ireland in Persian must not be shadowed by Iran");
    assert.equal(countryOf("ایران رله")?.code, "IR");
    assert.equal(countryOf("سوییس")?.code, "CH");

    // 7. Cross-origin VPN asset proxy URL rewriting
    assert.equal(
        rewriteProxyAssetUrl(
            "https://panel.blocked.com:2087/sub/alice/ov/DE.ovpn",
            "https://panel.blocked.com:2087/sub/alice",
            "https://proxy.ir/subscription/sub/alice"
        ),
        "/subscription/sub/alice/ov/DE.ovpn"
    );
    assert.equal(
        rewriteProxyAssetUrl(
            "https://other.cdn.com/file.ovpn",
            "https://panel.blocked.com:2087/sub/alice",
            "https://proxy.ir/subscription/sub/alice"
        ),
        "https://other.cdn.com/file.ovpn"
    );

    // 8. Defensive sorting in trimCycleZeros & computeEffectiveDays
    const unordered = [
        { date: "2026-11-26", used_traffic: 200_000_000 },
        { date: "2026-11-24", used_traffic: 0 },
        { date: "2026-11-25", used_traffic: 0 },
    ];
    const trimmed = trimCycleZeros(unordered, { createdAt: "2026-11-26T10:00:00Z" });
    assert.equal(trimmed.length, 1);
    assert.equal(trimmed[0].date, "2026-11-26");
    const eff = computeEffectiveDays(unordered, { createdAt: "2026-11-26T00:00:00Z" }, Date.parse("2026-11-26T12:00:00Z"));
    assert.equal(eff, 1);

    // 9. v4.4.2 usage alert thresholds: exact 50% vs over 50% (e.g. 70%) + dynamic {pct} at 80%/90% + rounding alignment
    const GiB = 1024 ** 3;
    assert.equal(resolveUsageAlert(49.4 * GiB, 100 * GiB), null);
    assert.equal(resolveUsageAlert(49.6 * GiB, 100 * GiB)?.key, "usage_alert_50");
    assert.equal(resolveUsageAlert(50 * GiB, 100 * GiB)?.key, "usage_alert_50");
    assert.equal(resolveUsageAlert(50.4 * GiB, 100 * GiB)?.key, "usage_alert_50");
    assert.equal(resolveUsageAlert(50.6 * GiB, 100 * GiB)?.key, "usage_alert_50_over");
    assert.equal(resolveUsageAlert(51 * GiB, 100 * GiB)?.key, "usage_alert_50_over");
    assert.equal(resolveUsageAlert(70 * GiB, 100 * GiB)?.key, "usage_alert_50_over");
    assert.equal(resolveUsageAlert(79.4 * GiB, 100 * GiB)?.key, "usage_alert_50_over");
    assert.equal(resolveUsageAlert(79.6 * GiB, 100 * GiB)?.key, "usage_alert_80", "79.6% rounds to 80% matching hero ring");
    assert.equal(resolveUsageAlert(85 * GiB, 100 * GiB)?.pct, 85);
    assert.equal(resolveUsageAlert(89.4 * GiB, 100 * GiB)?.key, "usage_alert_80");
    assert.equal(resolveUsageAlert(89.6 * GiB, 100 * GiB)?.key, "usage_alert_90", "89.6% rounds to 90% matching hero ring");
    assert.equal(resolveUsageAlert(96 * GiB, 100 * GiB)?.pct, 96);
    assert.equal(resolveUsageAlert(99.6 * GiB, 100 * GiB)?.key, "usage_alert_90", "99.6% caps at 99% until limit reached");
    assert.equal(resolveUsageAlert(100 * GiB, 100 * GiB)?.key, "usage_alert_100");
    assert.equal(resolveUsageAlert(10 * GiB, 100 * GiB, "limited")?.key, "usage_alert_100");
    assert.equal(resolveUsageAlert(50 * GiB, 0), null);
    assert.ok(I18N.fa.usage_alert_50_over.includes("بیش از نیمی"));
    for (const lg of ["en", "fa", "ru", "zh"]) {
        assert.ok(I18N[lg].usage_alert_80.includes("{pct}"), `${lg}.usage_alert_80 must interpolate {pct}`);
        assert.ok(I18N[lg].usage_alert_90.includes("{pct}"), `${lg}.usage_alert_90 must interpolate {pct}`);
    }

    // 10. Bare UTC datetimes in dateOf & parsePanelDate (including SQL space separator for Safari)
    assert.equal(dateOf({ timestamp: "2026-12-14T10:00:00" }).toISOString(), "2026-12-14T10:00:00.000Z");
    assert.equal(dateOf({ timestamp: "2026-12-14 10:00:00" }).toISOString(), "2026-12-14T10:00:00.000Z");
    assert.equal(parsePanelDate("2026-12-14 10:00:00").toISOString(), "2026-12-14T10:00:00.000Z");

    // 11. Extended Go HTML entity decoding + GRE CLI newline sanitization
    assert.equal(decodeHtmlEntities("vless://id@host?a=1&amp;b=&#34;x&#34;&amp;c=&#x27;y&#x27;"), "vless://id@host?a=1&b=\"x\"&c='y'");
    const greClean = generateGreCli({ server: "1.2.3.4\nrm -rf /", clientAddress: "10.0.0.2/30\r\nevil", mtu: "1476\n", ttl: "64" });
    assert.ok(!greClean.linux.includes("\n") && !greClean.mikrotik.includes("\n"));
});

test("static audit — i18n keys, HTML privacy/a11y invariants, CSS modal scroll-lock & hosting/index.php", () => {
    // 1. Every literal i18n key referenced in src/*.js and src/index.html must exist in I18N.en
    const enKeys = new Set(Object.keys(I18N.en));
    const srcHtml = readFileSync(resolve(ROOT, "src/index.html"), "utf8");
    const htmlKeyRe = /data-i18n(?:-(?:ph|title|label|dyn))?="([a-z0-9_]+)"/g;
    let m;
    while ((m = htmlKeyRe.exec(srcHtml))) {
        assert.ok(enKeys.has(m[1]), `Missing i18n key in src/index.html: ${m[1]}`);
    }
    for (const file of ["app.js", "apps.js", "configs.js", "vpn.js", "usage.js", "push.js", "ui.js"]) {
        const code = readFileSync(resolve(ROOT, "src", file), "utf8");
        const jsKeyRe = /\bt\(\s*"([a-z0-9_]+)"\s*\)/g;
        while ((m = jsKeyRe.exec(code))) {
            assert.ok(enKeys.has(m[1]), `Missing i18n key in src/${file}: ${m[1]}`);
        }
    }
    // Also ensure zero dead/unused keys remain in I18N.en
    const allUiSrc = [srcHtml, ...["app.js", "apps.js", "configs.js", "vpn.js", "usage.js", "push.js", "ui.js"]
        .map((f) => readFileSync(resolve(ROOT, "src", f), "utf8"))].join("\n");
    const dynamicKeyRe = /^(?:status_|banner_|reset_|alerts_opt_)|_note$/;
    for (const k of enKeys) {
        if (k === "dir" || dynamicKeyRe.test(k)) continue;
        assert.ok(new RegExp(`["']${k}["']`).test(allUiSrc), `Unused dead i18n key in src/i18n.js: ${k}`);
    }

    // 2. HTML privacy & accessibility invariants in built dist/index.html
    const distHtml = readFileSync(resolve(ROOT, "dist/index.html"), "utf8");
    assert.match(distHtml, /<meta\s+name="referrer"\s+content="no-referrer"/i, "no-referrer meta required");
    const blankLinks = distHtml.match(/<a\b[^>]*target="_blank"[^>]*>/gi) || [];
    for (const tag of blankLinks) {
        assert.match(tag, /rel="[^"]*noreferrer[^"]*"/i, `target=_blank link missing noreferrer: ${tag}`);
    }
    for (const modalId of ["qr-modal", "fmt-modal", "cfg-modal", "app-modal", "alerts-modal"]) {
        const re = new RegExp(`<dialog\\b[^>]*id="${modalId}"[^>]*aria-labelledby="([^"]+)"`);
        const match = re.exec(distHtml);
        assert.ok(match, `Dialog #${modalId} must declare aria-labelledby`);
        assert.ok(distHtml.includes(`id="${match[1]}"`), `Dialog #${modalId} aria-labelledby target #${match[1]} must exist`);
    }
    // Modal anti-shake & scroll-containment invariants:
    // 1. No DaisyUI rootscrolllock / rootscrollgutter (`--page-scroll-lock` shifts desktop layout horizontally on open).
    assert.doesNotMatch(distHtml, /--page-scroll-lock\s*:/, "rootscrolllock/rootscrollgutter must stay disabled to prevent desktop modal horizontal shake");
    // 2. <dialog class="modal"> stays `overflow:clip` (not a scroll container → zero mobile showModal focus-scroll shake)
    //    while backdrop traps background scroll chaining (`overflow:hidden` + `overscroll-behavior:contain`).
    const baseDialogRule = (distHtml.match(/dialog\.modal\{[^}]*overflow:clip[^}]*\}/) || [""])[0];
    assert.ok(baseDialogRule, "dialog.modal must use overflow:clip to prevent mobile bottom-sheet focus-scroll shake");
    assert.doesNotMatch(baseDialogRule, /transition-property:[^;}]*\bdisplay\b|transition-behavior\s*:\s*allow-discrete/, "Base dialog.modal must not transition display unconditionally (prevents Safari 18 post-close ghost overlay)");
    assert.match(distHtml, /@supports\s*\(overlay:\s*auto\)\{dialog\.modal\{[^}]*transition-behavior:allow-discrete/, "Discrete top-layer exit must be gated on @supports (overlay: auto)");
    assert.doesNotMatch(distHtml, /@supports\s*\(overlay:\s*auto\)\{dialog\.modal\{[^}]*transition-behavior:allow-discrete[^}]*\btransition:/, "transition shorthand must never follow transition-behavior:allow-discrete (resets it to normal)");
    assert.match(distHtml, /dialog\.modal\[data-no-anim\][^{]*\{[^}]*transition:none!important/, "Immediate modal close must suppress exit transition via [data-no-anim]");
    assert.match(distHtml, /dialog\.modal>\.modal-box\{[^}]*(?:transition:translate\b|transition-delay:0s)/, "dialog.modal>.modal-box must reset DaisyUI's 50ms opacity transition-delay");
    assert.match(distHtml, /dialog\.modal>\.modal-backdrop\{[^}]*(?:overflow:hidden[^}]*overscroll-behavior:contain|overscroll-behavior:contain[^}]*overflow:hidden)/, "Modal backdrop must contain scroll chaining");
    assert.doesNotMatch(distHtml, /@media\s*\(max-width:\s*639px\)/, "Mobile modal media query must match Tailwind sm (40rem) with no fractional-px gap");
    // 2.2 Usage chart aria-label must use proper hour/day unit helpers (never "24 24H" or "1 days")
    const usageSrc = readFileSync(resolve(ROOT, "src/usage.js"), "utf8");
    assert.doesNotMatch(usageSrc, /t\(isHourly\s*\?\s*["']usage_range_24h["']/, "Usage chart aria-label must use fmtHoursUnit/fmtDaysUnit instead of usage_range_24h");
    // 3. Mobile bottom sheets must NOT cap width with unprefixed max-w-sm / max-w-md (must be sm:max-w-*)
    const modalBoxTags = srcHtml.match(/<div\b[^>]*class="[^"]*\bmodal-box\b[^"]*"[^>]*>/g) || [];
    assert.equal(modalBoxTags.length, 5, "Expected 5 modal-box containers");
    for (const tag of modalBoxTags) {
        assert.doesNotMatch(tag, /(?:^|[\s"])max-w-(?:sm|md)\b/, `Modal box must use sm:max-w-* so mobile bottom sheets span 100% width: ${tag}`);
    }
    // RTL alignment invariant: block headings/meta must never put dir="auto" on the block itself (it flips text-start to left in RTL)
    for (const id of ["username", "cfg-modal-title", "app-modal-title", "app-modal-meta"]) {
        const tagRe = new RegExp(`<[^>]+\\bid="${id}"[^>]*>`);
        const tag = (srcHtml.match(tagRe) || [""])[0];
        assert.ok(tag, `Missing #${id} in src/index.html`);
        assert.doesNotMatch(tag, /\bdir="auto"/, `#${id} must not put dir="auto" directly on block element (breaks RTL alignment)`);
    }

    // 2.5 Web Push reliability checks in src/push.js
    const pushSrc = readFileSync(resolve(ROOT, "src/push.js"), "utf8");
    assert.match(pushSrc, /await\s+prefsQueue[\s\S]{0,160}postPush\("test"/, "sendTestAlert must wait for prefsQueue before firing test push");
    assert.match(pushSrc, /res\.data\.lang[\s\S]{0,160}syncLang\(/, "hydrateExisting must auto-sync push language drift");

    // 3. hosting/index.php hardening checks (+ php -l when PHP CLI is available)
    const phpSrc = readFileSync(resolve(ROOT, "hosting/index.php"), "utf8");
    assert.match(phpSrc, /CURLOPT_NOBODY\s*=>\s*true|CURLOPT_NOBODY\]\s*=\s*true/, "HEAD hang fix required");
    assert.match(phpSrc, /CURLOPT_CONNECTTIMEOUT/, "Connect timeout required");
    assert.match(phpSrc, /function\s+sanitizeHeaderPart\b/, "Header CRLF sanitization required");
    assert.match(phpSrc, /function\s+hasPathPrefix\b/, "Boundary-safe prefix check required");
    assert.match(phpSrc, /function\s+normalizeHostPort\b/, "Default port normalization in rewriteLocation required");
    assert.match(phpSrc, /strpos\(\$location,\s*'\/\/'\)\s*===\s*0/, "Protocol-relative Location guard required");
    assert.match(phpSrc, /is_array\(\$clientHeaders\)/, "PHP 8 getallheaders() array guard required");
    assert.match(phpSrc, /'x-forwarded-for',\s*'x-real-ip',\s*'x-forwarded-proto',\s*'x-forwarded-host'/, "Duplicate/spoofed proxy header stripping required");
    try {
        execFileSync("php", ["-l", resolve(ROOT, "hosting/index.php")], { stdio: "pipe" });
    } catch (err) {
        if (err && err.code !== "ENOENT") {
            throw err; // Real PHP syntax error!
        }
    }
});
