/* ===========================================================================
   Aurora lifecycle engine — exact Rebecca quota-reset scheduling, cycle-aware
   zero trimming, time-exposure EWMA burn rate, and multi-factor service
   depletion forecasting.

   Pure JS (zero DOM dependencies) so every calculation is directly unit-tested
   and shared between app.js (reset countdown) and usage.js (dashboard).
   =========================================================================== */

import { num, hasValue, clamp } from "./format.js";

export const HOUR_MS = 3_600_000;
export const DAY_MS = 86_400_000;

/**
 * Rebecca 1.8.0 (`internal/app/user/lifecycle.go:resetStrategyDue`) evaluates
 * periodic usage resets as exact rolling durations from
 * `COALESCE(MAX(user_usage_logs.reset_at), users.created_at)`:
 *   day = 1 * 24h, week = 7 * 24h, month = 30 * 24h, year = 365 * 24h.
 */
export const RESET_CYCLE_DAYS = {
    day: 1,
    week: 7,
    month: 30,
    year: 365,
};

/**
 * Rebecca's `runUserUsageResetWorker` ticks every 1 hour by default. If a due
 * reset timestamp passed recently while the account has not yet reset, show
 * "soon" instead of wrapping prematurely to the next cycle.
 */
const WORKER_GRACE_MS = 2 * HOUR_MS;
const EWMA_DECAY = 0.85;
const BURN_WINDOW_DAYS = 14;
const MIN_EXPOSURE_FLOOR_DAYS = 0.25; // 6 hours minimum denominator for brand-new cycles

/* ----------------------------------------------------------- date helpers */

/**
 * Parse panel timestamps (`user.created_at`, `user.online_at`, etc.): ISO
 * strings (defaulting bare timestamps to UTC) or unix seconds/milliseconds.
 */
export function parsePanelDate(raw) {
    if (raw == null || raw === "") return null;
    if (raw instanceof Date) return isNaN(raw.getTime()) ? null : raw;
    if (typeof raw === "number") {
        if (!Number.isFinite(raw) || raw <= 0) return null;
        return new Date(raw < 1e12 ? raw * 1000 : raw);
    }
    const s = String(raw).trim();
    if (!s) return null;
    if (/^\d+$/.test(s)) {
        const sec = num(s);
        return sec > 0 ? new Date(sec < 1e12 ? sec * 1000 : sec) : null;
    }
    const norm = s.replace(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})/, "$1T$2");
    const iso = /(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(norm) ? norm : norm + "Z";
    const d = new Date(iso);
    return isNaN(d.getTime()) ? null : d;
}

/**
 * Parse a usage row's display Date (anchoring date-only "YYYY-MM-DD" strings at
 * local noon so day/month formatting never shifts back a day in UTC- zones).
 */
export function dateOf(r) {
    const raw = r && (r.date || r.hour || r.time || r.timestamp || r.day || r.t);
    if (raw == null) return new Date(NaN);
    if (typeof raw === "number") return new Date(raw < 1e12 ? raw * 1000 : raw);
    const s = String(raw).trim();
    if (/^\d+$/.test(s)) {
        const n = Number(s);
        return new Date(n < 1e12 ? n * 1000 : n);
    }
    const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    if (ymd) {
        return new Date(Number(ymd[1]), Number(ymd[2]) - 1, Number(ymd[3]), 12, 0, 0);
    }
    const norm = s.replace(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})/, "$1T$2");
    const iso = /^\d{4}-\d{2}-\d{2}T/.test(norm) && !/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(norm)
        ? norm + "Z"
        : norm;
    return new Date(iso);
}

/**
 * UTC midnight epoch ms for a daily usage bucket (`"YYYY-MM-DD"` or timestamp).
 * Rebecca buckets `node_user_usages` strictly in UTC dates, so UTC-day math
 * stays immune to browser timezone offsets.
 */
export function utcDayStartMs(r) {
    const raw = r && (r.date || r.day || r.hour || r.time || r.timestamp || r.t);
    if (raw == null) return NaN;
    if (typeof raw === "string") {
        const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw.trim());
        if (ymd) {
            return Date.UTC(Number(ymd[1]), Number(ymd[2]) - 1, Number(ymd[3]));
        }
    }
    const d = dateOf(r);
    if (isNaN(d.getTime())) return NaN;
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

/** Extract numeric byte volume from a daily/hourly usage record. */
export function usageValOf(r) {
    if (r == null) return 0;
    const direct = r.used_traffic != null ? r.used_traffic
        : r.used != null ? r.used
        : r.value != null ? r.value
        : r.bytes != null ? r.bytes
        : r.total;
    if (direct != null) return num(direct);
    if (r.uplink != null || r.downlink != null) return num(r.uplink) + num(r.downlink);
    return 0;
}

/** True when Rebecca's lifetime traffic exceeds current-cycle used traffic. */
export function hasPriorReset(ctx) {
    if (!ctx) return false;
    const used = Math.max(0, num(ctx.usedTraffic));
    const lifetime = Math.max(0, num(ctx.lifetimeUsed));
    return lifetime > 0 && lifetime > used;
}

/**
 * Calendar-day difference between local midnight of `nowMs` and local midnight
 * of `targetDate`, ensuring displayed "N days" always aligns with formatted
 * Jalali/Gregorian dates.
 */
export function calendarDaysBetween(nowMs, targetDate) {
    const startNow = new Date(nowMs);
    startNow.setHours(0, 0, 0, 0);
    const startTarget = new Date(targetDate.getTime());
    startTarget.setHours(0, 0, 0, 0);
    return Math.round((startTarget.getTime() - startNow.getTime()) / DAY_MS);
}

/* ----------------------------------------------------- cycle zero trimming */

function sortByTimeAsc(rows) {
    return rows.slice().sort((a, b) => {
        const ta = utcDayStartMs(a);
        const tb = utcDayStartMs(b);
        return (isNaN(ta) ? 0 : ta) - (isNaN(tb) ? 0 : tb);
    });
}

/**
 * Strip leading zero-traffic days predating account creation (`createdAtRaw`)
 * using UTC day boundaries matching Rebecca's usage bucketing.
 */
export function trimPreCreationZeros(rows, createdAtRaw) {
    if (!Array.isArray(rows) || !rows.length || !createdAtRaw) return rows || [];
    const sorted = sortByTimeAsc(rows);
    const cd = parsePanelDate(createdAtRaw);
    if (!cd) return sorted;
    const createdUtcDay = Date.UTC(cd.getUTCFullYear(), cd.getUTCMonth(), cd.getUTCDate());
    let firstIdx = 0;
    while (firstIdx < sorted.length - 1) {
        if (usageValOf(sorted[firstIdx]) > 0) break;
        const rowUtcDay = utcDayStartMs(sorted[firstIdx]);
        if (!isNaN(rowUtcDay) && rowUtcDay >= createdUtcDay) break;
        firstIdx++;
    }
    return firstIdx > 0 ? sorted.slice(firstIdx) : sorted;
}

/**
 * Strip leading zero-traffic days from BOTH:
 *   1. Pre-creation zero padding (`createdAt`), AND
 *   2. Pre-reset wiped days when the user has prior resets (`lifetimeUsed > usedTraffic`),
 *      because Rebecca executes `DELETE FROM node_user_usages WHERE user_id = ?`
 *      on every periodic or manual reset.
 */
export function trimCycleZeros(rows, ctx) {
    if (!Array.isArray(rows) || !rows.length) return [];
    const sorted = sortByTimeAsc(rows);
    const trimmedByCreation = ctx && ctx.createdAt
        ? trimPreCreationZeros(sorted, ctx.createdAt)
        : sorted;
    if (!hasPriorReset(ctx)) return trimmedByCreation;

    let firstNonZero = -1;
    for (let i = 0; i < trimmedByCreation.length; i++) {
        if (usageValOf(trimmedByCreation[i]) > 0) {
            firstNonZero = i;
            break;
        }
    }
    if (firstNonZero > 0) return trimmedByCreation.slice(firstNonZero);
    return trimmedByCreation;
}

/* ----------------------------------------------------- reset cycle engine */

function fallbackCalendarReset(strategy, nowMs) {
    const d = new Date(nowMs);
    d.setHours(0, 0, 0, 0);
    switch (strategy) {
        case "day":
            d.setDate(d.getDate() + 1);
            return d;
        case "week": {
            const day = d.getDay(); // 0 Sun .. 6 Sat → next Monday
            d.setDate(d.getDate() + (((8 - (day === 0 ? 7 : day)) % 7) || 7));
            return d;
        }
        case "month":
            d.setMonth(d.getMonth() + 1, 1);
            return d;
        case "year":
            d.setFullYear(d.getFullYear() + 1, 0, 1);
            return d;
        default:
            return null;
    }
}

function findUsageCycleAnchor(dailyRows, hourlyRows) {
    let firstActiveUtcDayMs = null;
    let sawZeroBeforeActive = false;

    if (Array.isArray(dailyRows) && dailyRows.length) {
        const sorted = sortByTimeAsc(dailyRows);
        for (let i = 0; i < sorted.length; i++) {
            const v = usageValOf(sorted[i]);
            if (v > 0) {
                const dayMs = utcDayStartMs(sorted[i]);
                if (!isNaN(dayMs)) {
                    firstActiveUtcDayMs = dayMs;
                    sawZeroBeforeActive = i > 0;
                }
                break;
            }
        }
    }

    let firstActiveHourMs = null;
    if (Array.isArray(hourlyRows) && hourlyRows.length) {
        const sortedH = hourlyRows.slice().sort((a, b) => {
            const ta = dateOf(a).getTime();
            const tb = dateOf(b).getTime();
            return (isNaN(ta) ? 0 : ta) - (isNaN(tb) ? 0 : tb);
        });
        for (let i = 0; i < sortedH.length; i++) {
            if (usageValOf(sortedH[i]) > 0) {
                const ts = dateOf(sortedH[i]).getTime();
                if (!isNaN(ts)) {
                    const hDay = Date.UTC(
                        new Date(ts).getUTCFullYear(),
                        new Date(ts).getUTCMonth(),
                        new Date(ts).getUTCDate()
                    );
                    if (firstActiveUtcDayMs == null || hDay === firstActiveUtcDayMs) {
                        firstActiveHourMs = ts;
                        if (firstActiveUtcDayMs == null) {
                            firstActiveUtcDayMs = hDay;
                            sawZeroBeforeActive = i > 0;
                        }
                    }
                }
                break;
            }
        }
    }

    return {
        firstActiveUtcDayMs,
        firstActiveHourMs,
        hasAnchor: firstActiveUtcDayMs != null && sawZeroBeforeActive,
    };
}

/**
 * Compute the next quota reset timestamp matching Rebecca 1.8.0's exact
 * rolling-cycle reset engine (`1d` / `7d` / `30d` / `365d` from `created_at`
 * or `MAX(user_usage_logs.reset_at)`).
 *
 * Returns `{ target: Date, baselineMs: number, cycleDays: number, pendingWorker: boolean, approximate: boolean }`
 * or `null` when `resetStrategy` is not a periodic strategy.
 */
export function computeNextReset(ctx, opts = {}) {
    const strategy = String((ctx && ctx.resetStrategy) || "").trim().toLowerCase();
    const cycleDays = RESET_CYCLE_DAYS[strategy];
    if (!cycleDays) return null;

    const nowMs = typeof opts.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    const cycleMs = cycleDays * DAY_MS;
    const used = Math.max(0, num(ctx && ctx.usedTraffic));
    const priorReset = hasPriorReset(ctx);
    const createdDate = parsePanelDate(ctx && ctx.createdAt);
    const usageAnchor = findUsageCycleAnchor(opts.dailyRows, opts.hourlyRows);

    const resolveFromBaseline = (baselineMs, approximate) => {
        // When `baselineMs` is only known to day granularity (midday anchor after
        // a manual reset), the real reset timestamp can be up to 12h later + 2h
        // worker tick grace, so avoid prematurely wrapping while traffic > 0.
        const graceMs = approximate && used > 0 ? 14 * HOUR_MS : WORKER_GRACE_MS;
        const firstTarget = baselineMs + cycleMs;
        if (nowMs < firstTarget) {
            return {
                target: new Date(firstTarget),
                baselineMs,
                cycleDays,
                pendingWorker: false,
                approximate,
            };
        }
        const overdue = nowMs - firstTarget;
        if (overdue < graceMs && (used > 0 || overdue < HOUR_MS)) {
            return {
                target: new Date(firstTarget),
                baselineMs,
                cycleDays,
                pendingWorker: true,
                approximate,
            };
        }
        const elapsed = nowMs - baselineMs;
        const cyclesDone = Math.floor(elapsed / cycleMs);
        const latestDue = baselineMs + cyclesDone * cycleMs;
        const latestOverdue = nowMs - latestDue;
        if (latestOverdue < graceMs && used > 0) {
            return {
                target: new Date(latestDue),
                baselineMs: latestDue - cycleMs,
                cycleDays,
                pendingWorker: true,
                approximate,
            };
        }
        return {
            target: new Date(latestDue + cycleMs),
            baselineMs: latestDue,
            cycleDays,
            pendingWorker: false,
            approximate,
        };
    };

    // Case 1: Account has created_at and no prior reset traffic recorded.
    if (createdDate && !priorReset) {
        return resolveFromBaseline(createdDate.getTime(), false);
    }

    // Case 2: Account has prior reset(s) (`lifetimeUsed > usedTraffic`).
    if (priorReset) {
        const createdMs = createdDate ? createdDate.getTime() : null;
        let periodicStart = null;
        if (createdMs != null && createdMs <= nowMs) {
            const k = Math.floor((nowMs - createdMs) / cycleMs);
            periodicStart = createdMs + k * cycleMs;
        }

        if (usageAnchor.hasAnchor) {
            const anchorMs = usageAnchor.firstActiveHourMs != null
                ? usageAnchor.firstActiveHourMs
                : (usageAnchor.firstActiveUtcDayMs + 12 * HOUR_MS);

            if (periodicStart != null) {
                const driftBefore = periodicStart - usageAnchor.firstActiveUtcDayMs;
                const driftAfter = usageAnchor.firstActiveUtcDayMs - periodicStart;
                // Keep exact time-of-day from `created_at + k*cycle` when the first
                // post-reset usage day aligns with the expected periodic schedule
                // (up to 36h before for UTC day boundary, or up to 3d after if idle).
                const aligned =
                    (driftBefore >= 0 && driftBefore <= 36 * HOUR_MS) ||
                    (driftAfter >= 0 && driftAfter <= (cycleDays === 1 ? 6 * HOUR_MS : 3 * DAY_MS));

                if (aligned) {
                    return resolveFromBaseline(periodicStart, false);
                }
            }
            // Manual mid-cycle reset or migrated account: anchor to actual post-reset cycle start.
            return resolveFromBaseline(anchorMs, usageAnchor.firstActiveHourMs == null);
        }

        // Before /usage loads (or when usedTraffic === 0 right after reset), step from created_at.
        if (createdMs != null) {
            return resolveFromBaseline(createdMs, true);
        }
    }

    // Case 3: Legacy/mock template without created_at — try usage anchor, else calendar fallback.
    if (usageAnchor.hasAnchor) {
        const anchorMs = usageAnchor.firstActiveHourMs != null
            ? usageAnchor.firstActiveHourMs
            : (usageAnchor.firstActiveUtcDayMs + 12 * HOUR_MS);
        return resolveFromBaseline(anchorMs, true);
    }

    const cal = fallbackCalendarReset(strategy, nowMs);
    if (!cal) return null;
    return {
        target: cal,
        baselineMs: cal.getTime() - cycleMs,
        cycleDays,
        pendingWorker: false,
        approximate: true,
    };
}

/* ------------------------------------------------------- burn rate engine */

/**
 * Compute recency-weighted, time-exposure-aware daily burn rate (bytes/day).
 *
 * Uses exposure-weighted EWMA (`sum(w_i * bytes_i) / sum(w_i * exposure_i)`):
 *   - Partial today (and partial creation/reset day) contribute exact elapsed
 *     fraction of a UTC day instead of distorting averages as a full 24h day.
 *   - No division by small single-day exposure, avoiding 00:05 UTC blow-ups.
 *   - Applies a gentle 6-hour exposure floor on brand-new cycles (<6h old).
 */
export function computeBurnRate(dailyRows, opts = {}) {
    const nowMs = typeof opts.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    const ctx = opts.ctx || {};
    const hourlyRows = opts.hourlyRows || null;

    if (!Array.isArray(dailyRows) || !dailyRows.length) {
        return { rateBytesPerDay: 0, effectiveDays: 0, sampleDays: 0 };
    }

    const sorted = sortByTimeAsc(dailyRows);
    const active = trimCycleZeros(sorted, ctx);
    if (!active.length) {
        return { rateBytesPerDay: 0, effectiveDays: 0, sampleDays: 0 };
    }

    const nowDate = new Date(nowMs);
    const todayUtcStart = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate());

    // Determine exact start timestamp of the current active cycle to compute
    // accurate first-day exposure (e.g. account created at 11:50 UTC = 0.51d).
    let cycleStartMs = null;
    const priorReset = hasPriorReset(ctx);
    const createdDate = parsePanelDate(ctx.createdAt);
    if (!priorReset && createdDate) {
        cycleStartMs = createdDate.getTime();
    } else if (priorReset) {
        const anchor = findUsageCycleAnchor(sorted, hourlyRows);
        const resetInfo = computeNextReset(ctx, { dailyRows: sorted, hourlyRows, nowMs });
        const firstActiveDay = utcDayStartMs(active[0]);
        if (resetInfo && resetInfo.baselineMs != null && !isNaN(firstActiveDay)) {
            if (resetInfo.baselineMs >= firstActiveDay && resetInfo.baselineMs < firstActiveDay + DAY_MS) {
                cycleStartMs = resetInfo.baselineMs;
            }
        }
        if (cycleStartMs == null && anchor.firstActiveHourMs != null && !isNaN(firstActiveDay)) {
            if (anchor.firstActiveHourMs >= firstActiveDay && anchor.firstActiveHourMs < firstActiveDay + DAY_MS) {
                cycleStartMs = anchor.firstActiveHourMs;
            }
        }
    }

    const evaluateWindow = (slice) => {
        let wBytes = 0;
        let wExposure = 0;
        let rawExposure = 0;
        const n = slice.length;

        for (let i = 0; i < n; i++) {
            const row = slice[i];
            const bytes = Math.max(0, usageValOf(row));
            const dayStart = utcDayStartMs(row);
            if (isNaN(dayStart)) continue;
            // Skip future rows if server/client clocks skew slightly.
            if (dayStart > todayUtcStart) continue;

            const dayEnd = dayStart + DAY_MS;
            let effStart = dayStart;
            if (cycleStartMs != null && cycleStartMs > dayStart && cycleStartMs < dayEnd) {
                effStart = cycleStartMs;
            }
            const effEnd = dayStart === todayUtcStart
                ? clamp(nowMs, effStart, dayEnd)
                : dayEnd;

            const exposure = Math.max(0, (effEnd - effStart) / DAY_MS);
            // If today just started (e.g. 0.001d) and has zero bytes, don't skew weight;
            // if it has bytes, exposure still captures the real elapsed window.
            const age = (n - 1) - i;
            const decay = Math.pow(EWMA_DECAY, age);

            wBytes += decay * bytes;
            wExposure += decay * exposure;
            rawExposure += exposure;
        }

        if (wBytes <= 0 || wExposure <= 0) {
            return { rateBytesPerDay: 0, effectiveDays: rawExposure, sampleDays: n };
        }
        const denom = rawExposure < MIN_EXPOSURE_FLOOR_DAYS
            ? Math.max(wExposure, MIN_EXPOSURE_FLOOR_DAYS)
            : wExposure;
        return {
            rateBytesPerDay: wBytes / denom,
            effectiveDays: rawExposure,
            sampleDays: n,
        };
    };

    // Prefer recent 14 days of the active cycle; fall back to full active window
    // if the user was idle during the last 14 days.
    const recentRes = evaluateWindow(active.slice(-BURN_WINDOW_DAYS));
    if (recentRes.rateBytesPerDay > 0) return recentRes;
    if (active.length > BURN_WINDOW_DAYS) {
        return evaluateWindow(active);
    }
    return recentRes;
}

/**
 * Compute effective elapsed days covered by a chart slice (`rows`) for accurate
 * "Daily avg" calculation in the usage summary strip.
 */
export function computeEffectiveDays(rows, ctx, nowMs = Date.now()) {
    if (!Array.isArray(rows) || !rows.length) return 1;
    const active = trimCycleZeros(sortByTimeAsc(rows), ctx);
    if (!active.length) return 1;

    const nowDate = new Date(nowMs);
    const todayUtcStart = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate());
    const priorReset = hasPriorReset(ctx);
    const createdDate = !priorReset ? parsePanelDate(ctx && ctx.createdAt) : null;
    const cycleStartMs = createdDate ? createdDate.getTime() : null;

    let total = 0;
    for (const row of active) {
        const dayStart = utcDayStartMs(row);
        if (isNaN(dayStart) || dayStart > todayUtcStart) continue;
        const dayEnd = dayStart + DAY_MS;
        let effStart = dayStart;
        if (cycleStartMs != null && cycleStartMs > dayStart && cycleStartMs < dayEnd) {
            effStart = cycleStartMs;
        }
        const effEnd = dayStart === todayUtcStart ? clamp(nowMs, effStart, dayEnd) : dayEnd;
        total += Math.max(0, (effEnd - effStart) / DAY_MS);
    }
    return Math.max(1, total);
}

/* ----------------------------------------------- service forecast engine */

/**
 * Unified service exhaustion & quota forecast across all 4 lifecycle factors:
 *   1. Remaining data & time-aware EWMA burn rate (`depleteAt`)
 *   2. Periodic quota reset (`nextResetAt`, when before expiry)
 *   3. Subscription time expiration (`expireAt`)
 *   4. Auto-activating reserved plans (`nextPlans`)
 */
export function computeServiceForecast(ctx, opts = {}) {
    if (!ctx) return null;
    const state = opts.state || "active";
    if (state !== "active") return null;

    const limit = num(ctx.dataLimit);
    const unlimited = !hasValue(ctx.limitRaw) || limit <= 0;
    const used = Math.max(0, num(ctx.usedTraffic));
    const remaining = unlimited ? Infinity : Math.max(0, limit - used);
    if (unlimited || remaining <= 0) return null;

    const nowMs = typeof opts.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    const dailyRows = opts.dailyRows || null;
    const hourlyRows = opts.hourlyRows || null;
    if (!Array.isArray(dailyRows) || !dailyRows.length) return null;

    const burn = computeBurnRate(dailyRows, { hourlyRows, ctx, nowMs });
    if (!(burn.rateBytesPerDay > 0)) return null;

    const hasNextPlan = Array.isArray(ctx.nextPlans) && ctx.nextPlans.length > 0;
    const expireAt = hasValue(ctx.expireRaw) && num(ctx.expire) > 0
        ? new Date(num(ctx.expire) * 1000)
        : null;
    const expireMs = expireAt && !isNaN(expireAt.getTime()) && expireAt.getTime() > nowMs
        ? expireAt.getTime()
        : Infinity;
    const validExpireAt = Number.isFinite(expireMs) ? expireAt : null;

    const resetInfo = computeNextReset(ctx, { dailyRows, hourlyRows, nowMs });
    const resetTargetMs = resetInfo && resetInfo.target ? resetInfo.target.getTime() : Infinity;
    const effectiveReset = (resetInfo && Number.isFinite(resetTargetMs) && resetTargetMs < expireMs)
        ? resetInfo
        : null;

    const daysUntilDeplete = remaining / burn.rateBytesPerDay;
    const cappedDays = Math.min(daysUntilDeplete, 36500);
    const depleteMs = nowMs + cappedDays * DAY_MS;
    const depleteAt = new Date(depleteMs);

    // 1. Periodic reset is overdue within Rebecca's 1h worker window.
    if (effectiveReset && effectiveReset.pendingWorker) {
        return {
            kind: "reset_imminent",
            tone: "success",
            resetAt: effectiveReset.target,
            expireAt: validExpireAt,
            rateBytesPerDay: burn.rateBytesPerDay,
            remainingBytes: remaining,
            hasNextPlan,
        };
    }

    // 2. Periodic reset arrives BEFORE data runs out → user is safe for this cycle!
    if (effectiveReset && depleteMs > resetTargetMs) {
        const daysUntilReset = Math.max(0, (resetTargetMs - nowMs) / DAY_MS);
        const projectedUse = burn.rateBytesPerDay * daysUntilReset;
        const spareBytes = Math.max(0, remaining - projectedUse);
        return {
            kind: "safe_until_reset",
            tone: "success",
            resetAt: effectiveReset.target,
            expireAt: validExpireAt,
            daysUntilReset,
            spareBytes,
            rateBytesPerDay: burn.rateBytesPerDay,
            hasNextPlan,
        };
    }

    // 3. Data runs out BEFORE the next periodic reset → warn + safe daily budget!
    if (effectiveReset && depleteMs <= resetTargetMs) {
        const daysUntilReset = Math.max(1 / 24, (resetTargetMs - nowMs) / DAY_MS);
        const safeDailyBudget = remaining / daysUntilReset;
        const gapMs = Math.max(0, resetTargetMs - depleteMs);
        return {
            kind: "deplete_before_reset",
            tone: daysUntilDeplete <= 2 ? "error" : "warning",
            depleteAt,
            resetAt: effectiveReset.target,
            expireAt: validExpireAt,
            daysLeft: daysUntilDeplete,
            gapMs,
            safeDailyBudget,
            rateBytesPerDay: burn.rateBytesPerDay,
            hasNextPlan,
        };
    }

    // 4. No effective reset: plan expires BEFORE data runs out.
    if (validExpireAt && expireMs <= depleteMs) {
        const daysUntilExpire = Math.max(0, (expireMs - nowMs) / DAY_MS);
        const projectedUse = burn.rateBytesPerDay * daysUntilExpire;
        const spareBytes = Math.max(0, remaining - projectedUse);
        return {
            kind: "expire_before_deplete",
            tone: daysUntilExpire <= 3 && !hasNextPlan ? "warning" : "info",
            expireAt: validExpireAt,
            daysLeft: daysUntilExpire,
            spareBytes,
            rateBytesPerDay: burn.rateBytesPerDay,
            hasNextPlan,
        };
    }

    // 5. No effective reset: data depletes before expiry (or plan has unlimited time).
    if (daysUntilDeplete > 3650 || isNaN(depleteAt.getTime())) return null;

    const safeDailyBudget = validExpireAt
        ? remaining / Math.max(1 / 24, (expireMs - nowMs) / DAY_MS)
        : null;
    const tone = !hasNextPlan && daysUntilDeplete <= 2
        ? "error"
        : !hasNextPlan && daysUntilDeplete <= 5
            ? "warning"
            : "neutral";

    return {
        kind: "deplete_at",
        tone,
        depleteAt,
        expireAt: validExpireAt,
        daysLeft: daysUntilDeplete,
        safeDailyBudget,
        rateBytesPerDay: burn.rateBytesPerDay,
        hasNextPlan,
    };
}
