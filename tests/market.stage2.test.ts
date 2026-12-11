import assert from "node:assert/strict";
import test from "node:test";
import axios from "axios";

import { FundamentalSnapshot, Instrument } from "../contracts/market";
import { TBankClient } from "../utils/services/banks/tBank/client";
import { FundamentalsStore, normalizeFundamental } from "../utils/services/banks/tBank/fundamentals";
import { TBankMarketService } from "../utils/services/banks/tBank/marketService";
import { fundamentalsResponseSchema } from "../utils/services/banks/tBank/marketSchemas";
import { filterInstruments, screenByMetrics, sortScreened } from "../utils/services/banks/tBank/screener";
import { CbrMacroService, parseCbrIndicators } from "../utils/services/macro/cbr";
import { catalogRequestSchema } from "../zodSchemas/marketRequests";

const block = (label: string, period: string, value: string) => `<div class="main-indicator"><div class="main-indicator_sub">${label}</div><div class="main-indicator_text">${period}</div><div class="main-indicator_value">${value}</div></div>`;
const html = block("Цель по инфляции", "2026", "4%") + block("Инфляция", "сентябрь 2026", "6,4%") + block("Ключевая ставка", "с 27.07.2026", "14,00%") + block("Ставка RUONIA", "20.10.2026", "13,97%");

test("CBR parser keeps three time meanings and never confuses inflation with the target", () => {
    const result = parseCbrIndicators(html);
    assert.equal(result.status, "complete");
    assert.deepEqual(result.indicators.map((item) => item.value), [14, 13.97, 6.4]);
    assert.equal(result.indicators[0].observedDate, "2026-07-27");
    assert.equal(result.indicators[2].period, "2026-09");
    assert.equal(result.indicators[2].observedDate, null);
});
test("CBR parser rejects changed markup, duplicate blocks, malformed date and unit", () => {
    for (const invalid of ["<html>error</html>", html + block("Инфляция", "октябрь 2026", "7%"), html.replace("20.10.2026", "31.02.2026"), html.replace("14,00%", "14 руб")]) {
        const result = parseCbrIndicators(invalid);
        assert.equal(result.status, "partial");
        assert.ok(result.indicators.some((item) => item.value === null));
    }
});
test("macro cache coalesces requests, preserves observation dates and retries a failed source", async () => {
    let calls = 0;
    const service = new CbrMacroService(async () => {calls++; if (calls === 1) {throw new Error("secret upstream response");} return html;});
    assert.equal((await service.getOverview()).indicators[0].value, null);
    const [a, b] = await Promise.all([service.getOverview(), service.getOverview()]);
    assert.equal(calls, 2);
    assert.deepEqual(a, b);
    await service.getOverview();
    assert.equal(calls, 2);
    assert.ok(!JSON.stringify(a).includes("secret"));
});
test("macro fetch is fixed-source, bounded, credential-free and does not follow redirects", async (context) => {
    context.mock.method(axios, "get", async (url: string, options: Record<string, unknown>) => {
        assert.equal(url, "https://www.cbr.ru/");
        assert.equal(options.maxRedirects, 0);
        assert.equal(options.maxContentLength, 2_097_152);
        assert.equal(options.timeout, 15_000);
        assert.equal(options.proxy, false);
        const headers = options.headers as Record<string, unknown>;
        assert.equal(headers.Authorization, undefined);
        assert.equal(headers.Cookie, undefined);
        assert.equal(options.params, undefined);
        return { data: html };
    });
    assert.equal((await new CbrMacroService().getOverview()).status, "complete");
});

const instrument = (uid: string): Instrument => ({ uid, assetUid: uid, name: uid, ticker: uid, kind: "share", currency: "RUB", nominal: null, accruedInterest: null, lot: 1 });
const snapshot = (id: string, pe = 8): FundamentalSnapshot => normalizeFundamental({ assetUid: id, peRatioTtm: pe, totalDebtToEbitdaMrq: 1.5, dividendYieldDailyTtm: 5 });
const request = (extra: object = {}) => catalogRequestSchema.parse({ kind: "share", ...extra });

test("fundamental boundary preserves negatives, rejects non-finite numbers and marks proto zero unavailable", () => {
    const result = normalizeFundamental({ assetUid: "a", epsTtm: -5, peRatioTtm: 0 });
    assert.equal(result.metrics.epsTtm, -5);
    assert.equal(result.metrics.peRatioTtm, null);
    assert.equal(result.metrics.revenueTtm, null);
    assert.equal(fundamentalsResponseSchema.safeParse({ fundamentals: [{ assetUid: "a", peRatioTtm: Infinity }] }).success, false);
});
test("screeners apply metadata then metric filters across the universe before paging", async () => {
    const raw = Array.from({ length: 60 }, (_, index) => ({ uid: `s${index}`, assetUid: `a${index}`, ticker: `S${index}`, name: `Share ${String(index).padStart(2, "0")}`, currency: "rub", instrumentType: "share", sector: "financial" }));
    const api = new TBankMarketService({
        getCatalog: async () => ({ instruments: raw }),
        getAssetFundamentals: async (ids: string[]) => ({ fundamentals: ids.map((assetUid) => ({ assetUid, peRatioTtm: assetUid === "a59" ? 5 : 100 })) }),
        getLastPrices: async () => ({ lastPrices: [] }),
    } as unknown as TBankClient);
    const result = await api.getCatalog(request({ maxPe: 10, fundamentals: true, currency: "RUB", sector: "financial" }));
    assert.equal(result.total, 1);
    assert.equal(result.items[0].uid, "s59");
    assert.equal(result.items[0].fundamentals?.metrics.peRatioTtm, 5);
    assert.deepEqual(result.facets?.currencies, ["RUB"]);
});
test("unknown and loss-making P/E do not pass maxPe; unknowns sort last in both directions", () => {
    const items = [instrument("a"), instrument("b"), instrument("c")];
    const data = new Map([["a", snapshot("a", -3)], ["b", snapshot("b", 5)], ["c", null]]);
    assert.deepEqual(screenByMetrics(items, request({ maxPe: 10 }), data).map((item) => item.uid), ["b"]);
    for (const direction of ["asc", "desc"]) {
        assert.equal(sortScreened(items, request({ sort: "pe", direction }), data).at(-1)?.uid, "c");
    }
    assert.deepEqual(screenByMetrics(items, request({ minDividendYield: 6 }), data), []);
    data.set("b", { ...snapshot("b"), metrics: { ...snapshot("b").metrics, totalDebtToEbitdaMrq: -2 } });
    assert.deepEqual(screenByMetrics([items[1]], request({ maxDebtEbitda: 10 }), data), []);
});
test("name descending remains effective with a numeric filter and UID resolves ties", () => {
    const items = [instrument("a"), instrument("b"), { ...instrument("c"), name: "b" }];
    const data = new Map(items.map((item) => [item.uid, snapshot(item.uid)]));
    const req = request({ maxPe: 10, sort: "name", direction: "desc" });
    assert.deepEqual(sortScreened(screenByMetrics(items, req, data), req, data).map((item) => item.uid), ["c", "b", "a"]);
});
test("bonds and funds filter on known metadata without treating missing fields as false", () => {
    const bond = { ...instrument("b"), kind: "bond" as const, riskLevel: "moderate" as const, maturityDate: "2029-01-01T00:00:00Z", floatingCoupon: true };
    const filters = catalogRequestSchema.parse({ kind: "bond", riskLevel: "moderate", couponType: "floating", maturityBefore: "2029-01-01" });
    assert.equal(filterInstruments([bond], filters).length, 1);
    assert.equal(filterInstruments([{ ...bond, floatingCoupon: undefined }], filters).length, 0);
    assert.equal(filterInstruments([{ ...bond, perpetual: true }], filters).length, 0);
});
test("too broad metric selection is rejected before any fundamental request", async () => {
    let calls = 0;
    const api = new TBankMarketService({
        getCatalog: async () => ({ instruments: Array.from({ length: 1001 }, (_, i) => ({ uid: `${i}`, name: `${i}`, ticker: `${i}`, assetUid: `${i}` })) }),
        getAssetFundamentals: async () => {calls++; return { fundamentals: [] };},
    } as unknown as TBankClient);
    await assert.rejects(api.getCatalog(request({ sort: "pe" })), { code: "SCREENER_TOO_BROAD" });
    assert.equal(calls, 0);
});
test("batching deduplicates assets, caps batch100 and global concurrency2, and coalesces requests", async () => {
    let active = 0; let peak = 0; let calls = 0;
    const store = new FundamentalsStore({ getAssetFundamentals: async (ids: string[]) => {
        assert.ok(ids.length <= 100); active++; peak = Math.max(peak, active); calls++;
        await new Promise((resolve) => setTimeout(resolve, 3)); active--;
        return { fundamentals: ids.map((assetUid) => ({ assetUid, peRatioTtm: 5 })) };
    } } as TBankClient);
    const ids = Array.from({ length: 350 }, (_, i) => `${i}`);
    await Promise.all([store.load([...ids, "0"], []), store.load(ids, []), store.load(["other"], [])]);
    assert.equal(calls, 5);
    assert.ok(peak <= 2);
});
test("failed fundamentals remain null with coverage warning and can be retried", async () => {
    let calls = 0;
    const store = new FundamentalsStore({ getAssetFundamentals: async () => {calls++; if (calls === 1) {throw new Error("private details");} return { fundamentals: [{ assetUid: "a", peRatioTtm: 5 }] };} } as unknown as TBankClient);
    const warnings: string[] = [];
    assert.equal((await store.load(["a"], warnings)).get("a"), null);
    assert.match(warnings[0], /неполным/);
    assert.equal((await store.load(["a"], [])).get("a")?.metrics.peRatioTtm, 5);
});
test("request contract rejects wrong-kind and invalid numeric filters", () => {
    for (const extra of [{ maxPe: -1 }, { maxDebtEbitda: 0 }, { currency: "rub" }, { kind: "bond", maxPe: 10 }, { kind: "share", couponType: "fixed" }, { kind: "index", fundamentals: true }, { kind: "bond", maturityBefore: "2026-02-31" }]) {
        assert.equal(catalogRequestSchema.safeParse({ kind: "share", ...extra }).success, false);
    }
    assert.equal(catalogRequestSchema.safeParse({ kind: "share" }).success, true);
});
test("market detail and profile use documented UID enum and only catalogs raise the response bound", async (context) => {
    const seen: Array<{ endpoint: string; body: unknown; limit: unknown }> = [];
    context.mock.method(axios, "post", async (endpoint: string, body: unknown, options: Record<string, unknown>) => {
        seen.push({ endpoint, body, limit: options.maxContentLength });
        if (endpoint.endsWith("/Shares")) {return { data: { instruments: [] } };}
        return { data: { instrument: { uid: "a", name: "A", ticker: "A" } } };
    });
    const client = new TBankClient({ token: "test-token", apiBaseUrl: "https://invest-public-api.tbank.ru/rest/tinkoff.public.invest.api.contract.v1", timeoutMs: 1000 });
    await client.getMarketInstrument("a");
    await client.getInstrumentProfile("a", "share");
    await client.getCatalog("share");
    assert.deepEqual(seen[0].body, { id: "a", idType: "INSTRUMENT_ID_TYPE_UID" });
    assert.deepEqual(seen[1].body, seen[0].body);
    assert.equal(seen[0].limit, 10_485_760);
    assert.equal(seen[2].limit, 33_554_432);
});
