import assert from "node:assert/strict";
import test from "node:test";

import { TBankClient } from "../utils/services/banks/tBank/client";
import { TBankMarketService } from "../utils/services/banks/tBank/marketService";
import { calendarRequestSchema, catalogRequestSchema, priceHistoryRequestSchema } from "../zodSchemas/marketRequests";

const from = "2026-10-01T00:00:00Z";
const to = "2026-10-31T23:59:59Z";
const rawInstrument = (uid: string, kind = "share") => ({ uid, name: uid, ticker: uid.toUpperCase(), instrumentType: kind, currency: "rub" });
const service = (client: object) => new TBankMarketService(client as TBankClient);

test("catalog filters commodities, caches public metadata and preserves bond price units", async () => {
    let calls = 0;
    const api = service({
        getCatalog: async (kind: string) => {
            calls++;
            return { instruments: kind === "index" ? [rawInstrument("index", "index"), rawInstrument("gold", "commodity")] : [rawInstrument("bond", "bond")] };
        },
        getLastPrices: async (ids: string[]) => ({ lastPrices: ids.map((instrumentUid) => ({ instrumentUid, price: { units: "98", nano: 500_000_000 }, time: from })) }),
    });
    const indices = await api.getCatalog({ kind: "index", query: "", page: 1, limit: 20 });
    await api.getCatalog({ kind: "index", query: "", page: 1, limit: 20 });
    assert.equal(calls, 1);
    assert.equal(indices.total, 1);
    assert.equal(indices.items[0].quote?.unit, "points");
    const bonds = await api.getCatalog({ kind: "bond", query: "", page: 1, limit: 20 });
    assert.equal(bonds.items[0].quote?.value, "98.5");
    assert.equal(bonds.items[0].quote?.unit, "percent-nominal");
});

test("catalog requests quotes only for the stable current page and retains metadata on quote failure", async () => {
    const quoteRequests: string[][] = [];
    const api = service({
        getCatalog: async () => ({ instruments: Array.from({ length: 55 }, (_, index) => rawInstrument(String(index).padStart(2, "0"))).reverse() }),
        getLastPrices: async (ids: string[]) => { quoteRequests.push(ids); throw new Error("upstream unavailable"); },
    });
    const result = await api.getCatalog({ kind: "share", query: "", page: 2, limit: 50 });
    assert.equal(result.total, 55);
    assert.deepEqual(quoteRequests[0], ["50", "51", "52", "53", "54"]);
    assert.equal(result.items.length, 5);
    assert.equal(result.items[0].quote, null);
    assert.equal(result.status, "partial");
    assert.ok(!JSON.stringify(result).includes("upstream unavailable"));
});

test("absent or zero stock prices do not become fabricated financial zeroes", async () => {
    const api = service({
        getCatalog: async () => ({ instruments: [rawInstrument("empty"), rawInstrument("zero")] }),
        getLastPrices: async () => ({ lastPrices: [{ instrumentUid: "empty", price: {} }, { instrumentUid: "zero", price: { units: "0", nano: 0 } }] }),
    });
    const result = await api.getCatalog({ kind: "share", query: "", page: 1, limit: 20 });
    assert.ok(result.items.every((item) => item.quote === null));
    assert.equal(result.status, "partial");
});

test("history normalizes timestamps, sorts and deduplicates only completed in-range candles", async () => {
    const api = service({
        getMarketInstrument: async () => ({ instrument: rawInstrument("index", "index") }),
        getCandles: async () => ({ candles: [
            { time: "2026-10-02T00:00:00Z", close: { units: "105" }, isComplete: true },
            { time: from, close: { units: "100" }, isComplete: true },
            { time: from, close: { units: "101" }, isComplete: true },
            { time: "2026-10-03T00:00:00Z", close: { units: "110" }, isComplete: false },
            { time: "2026-10-04T00:00:00Z", close: { units: "120" } },
            { time: "2026-09-30T00:00:00Z", close: { units: "90" } },
        ] }),
    });
    const result = await api.getHistory({ instrumentId: "index", from, to });
    assert.deepEqual(result.points, [{ at: "2026-10-01T00:00:00.000Z", value: "101" }, { at: "2026-10-02T00:00:00.000Z", value: "105" }]);
    assert.equal(result.unit, "points");
});

test("calendar distinguishes record and payment dates, unknown coupon amounts and report identities", async () => {
    const api = service({
        getMarketInstrument: async (uid: string) => ({ instrument: rawInstrument(uid, uid === "bond" ? "bond" : "share") }),
        getInstrumentProfile: async (uid: string) => ({ instrument: rawInstrument(uid, uid === "bond" ? "bond" : "share") }),
        getDividends: async () => ({ dividends: [
            { recordDate: "2026-10-10T00:00:00Z", paymentDate: "2026-11-01T00:00:00Z", dividendNet: { currency: "rub", units: "30" } },
            { dividendNet: { currency: "rub", units: "20" } },
        ] }),
        getAssetReports: async () => ({ events: [
            { reportDate: from, periodYear: 2026, periodNum: 2, periodType: "QUARTER" },
            { reportDate: from, periodYear: 2026, periodNum: 3, periodType: "QUARTER" },
        ] }),
        getBondCoupons: async () => ({ events: [{ couponDate: from, couponNumber: 1, payOneBond: { currency: "rub", units: "0" } }] }),
        getBondEvents: async () => ({ events: [{ eventDate: "2026-10-20T00:00:00Z", eventType: "EVENT_TYPE_MTY" }] }),
    });
    const result = await api.getCalendar({ mode: "instruments", instrumentIds: ["share", "bond", "bond"], from, to });
    assert.equal(result.requestedInstruments, 2);
    assert.equal(result.loadedInstruments, 2);
    assert.equal(result.events.length, 5);
    assert.equal(new Set(result.events.map((item) => item.id)).size, 5);
    const dividend = result.events.find((item) => item.kind === "dividend")!;
    assert.equal(dividend.dateKind, "record");
    assert.equal(dividend.paymentDate, "2026-11-01T00:00:00.000Z");
    assert.equal(dividend.holding, null);
    assert.equal(dividend.amountPerSecurity?.currency, "RUB");
    assert.equal(result.events.find((item) => item.kind === "coupon")?.amountPerSecurity, null);
    assert.equal(result.events.find((item) => item.kind === "redemption")?.dateKind, "event");
    assert.equal(result.events.find((item) => item.kind === "redemption")?.paymentDate, null);
    assert.equal(result.status, "partial");
});

test("calendar preserves successful sources when another fails and limits concurrency", async () => {
    let active = 0;
    let peak = 0;
    const api = service({
        getMarketInstrument: async (uid: string) => ({ instrument: rawInstrument(uid, "bond") }),
        getInstrumentProfile: async (uid: string) => ({ instrument: rawInstrument(uid, "bond") }),
        getBondCoupons: async () => {
            active++; peak = Math.max(peak, active);
            await new Promise((resolve) => setTimeout(resolve, 2));
            active--;
            return { events: [{ couponDate: from, couponNumber: 1, payOneBond: { currency: "rub", units: "10" } }] };
        },
        getBondEvents: async () => { throw new Error("private upstream details"); },
    });
    const result = await api.getCalendar({ mode: "instruments", instrumentIds: Array.from({ length: 8 }, (_, index) => `bond-${index}`), from, to });
    assert.equal(result.events.length, 8);
    assert.equal(result.loadedInstruments, 0);
    assert.equal(result.status, "partial");
    assert.ok(peak <= 4);
    assert.ok(!JSON.stringify(result).includes("private upstream details"));
});

test("new request contracts reject mixed scopes, arbitrary hosts, excessive ranges and batches", () => {
    assert.equal(calendarRequestSchema.safeParse({ mode: "portfolio", scope: "all", accountId: "a", from, to }).success, false);
    assert.equal(calendarRequestSchema.safeParse({ mode: "instruments", instrumentIds: Array(21).fill("a"), from, to }).success, false);
    assert.equal(calendarRequestSchema.safeParse({ mode: "portfolio", scope: "all", from: to, to: from }).success, false);
    assert.equal(priceHistoryRequestSchema.safeParse({ instrumentId: "a", from, to: "2028-10-01T00:00:00Z" }).success, false);
    assert.equal(catalogRequestSchema.safeParse({ kind: "share", apiHost: "https://attacker.example" }).success, false);
    assert.equal(catalogRequestSchema.safeParse({ kind: "share", limit: 51 }).success, false);
});

test("portfolio calendar verifies account access before loading any events", async () => {
    let requested = false;
    const api = service({
        getAccounts: async () => ({ accounts: [] }),
        getDividends: async () => { requested = true; return { dividends: [] }; },
    });
    await assert.rejects(() => api.getCalendar({ mode: "portfolio", accountId: "unauthorized-account", from, to }));
    assert.equal(requested, false);
});

test("portfolio calendar sums holdings across accounts without duplicating security schedules", async () => {
    let calls = 0;
    const api = service({
        getAccounts: async () => ({ accounts: ["a", "b"].map((id) => ({ id, name: id, status: "ACCOUNT_STATUS_OPEN", type: "ACCOUNT_TYPE_TINKOFF", accessLevel: "ACCOUNT_ACCESS_LEVEL_FULL_ACCESS" })) }),
        getInstrument: async () => ({ instrument: { name: "Акция", ticker: "TEST" } }),
        getPortfolio: async (accountId: string) => ({
            accountId,
            totalAmountPortfolio: { currency: "rub", units: "100" },
            positions: [{ instrumentUid: "share", instrumentType: "share", currentPrice: { currency: "rub", units: "10" }, quantity: { units: accountId === "a" ? "1" : "2" }, expectedYield: { units: "0" } }],
        }),
        getWithdrawLimits: async () => ({ money: [], blocked: [], blockedGuarantee: [] }),
        getDividends: async () => { calls++; return { dividends: [{ recordDate: from }] }; },
        getAssetReports: async () => ({ events: [] }),
    });
    const result = await api.getCalendar({ mode: "portfolio", scope: "all", from, to });
    assert.equal(calls, 1);
    assert.equal(result.requestedInstruments, 1);
    assert.equal(result.events[0].holding?.quantity, "3");
    assert.deepEqual(result.events[0].holding?.accountIds, ["a", "b"]);
    assert.ok(result.holdingsAsOf);
});
