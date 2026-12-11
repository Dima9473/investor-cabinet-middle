import assert from "node:assert/strict";
import test from "node:test";
import { TBankClient } from "../utils/services/banks/tBank/client";
import { TBankMarketService } from "../utils/services/banks/tBank/marketService";
import { companyComparisonRequestSchema, reportHistoryRequestSchema } from "../zodSchemas/marketRequests";

const raw = (uid: string) => ({ uid, name: uid, ticker: uid.toUpperCase(), instrumentType: "share", assetUid: `asset-${uid}`, currency: "rub" });
const service = (client: object) => new TBankMarketService(client as TBankClient);
test("comparison bounds and ordered distinct identities are validated before upstream calls", () => {
    for (const instrumentIds of [["a"], ["a", "a"], ["a", "b", "c", "d", "e"], ["a", "https://bad"]]) {
        assert.equal(companyComparisonRequestSchema.safeParse({ instrumentIds }).success, false);
    }
    assert.deepEqual(companyComparisonRequestSchema.parse({ instrumentIds: ["b", "a"] }).instrumentIds, ["b", "a"]);
    assert.equal(companyComparisonRequestSchema.safeParse({ instrumentIds: ["a", "b"], apiHost: "https://bad" }).success, false);
});
test("comparison preserves selection order, batches company assets and labels cross-currency data", async () => {
    let assets: string[] = [];
    const api = service({
        getMarketInstrument: async (uid: string) => ({ instrument: raw(uid) }),
        getInstrumentProfile: async (uid: string) => ({ instrument: raw(uid) }),
        getAssetFundamentals: async (ids: string[]) => { assets = ids; return { fundamentals: ids.map((assetUid) => ({ assetUid, currency: assetUid === "asset-b" ? "usd" : "rub", peRatioTtm: 5 })) }; },
    });
    const result = await api.compareCompanies(["b", "a"]);
    assert.deepEqual(assets, ["asset-b", "asset-a"]);
    assert.deepEqual(result.companies.map((item) => item.instrument?.uid), ["b", "a"]);
    assert.equal(result.companies[0].snapshot?.currency, "USD");
    assert.ok(result.warnings.some((warning) => warning.includes("разные валюты")));
});
test("different share classes of a single issuer are not accepted as different companies", async () => {
    const api = service({
        getMarketInstrument: async (uid: string) => ({ instrument: { ...raw(uid), assetUid: "same" } }),
        getInstrumentProfile: async (uid: string) => ({ instrument: { ...raw(uid), assetUid: "same" } }),
    });
    await assert.rejects(api.compareCompanies(["a", "b"]), { code: "SAME_COMPANY" });
});
test("missing companies, non-shares and failed metrics do not fabricate zeroes or hide successful columns", async () => {
    const api = service({
        getMarketInstrument: async (uid: string) => {if (uid === "missing") {throw new Error("private provider message");} return { instrument: { ...raw(uid), instrumentType: uid === "bond" ? "bond" : "share" } };},
        getInstrumentProfile: async (uid: string) => ({ instrument: { ...raw(uid), instrumentType: uid === "bond" ? "bond" : "share" } }),
        getAssetFundamentals: async () => ({ fundamentals: [{ assetUid: "asset-ok", currency: "rub", revenueTtm: 100 }] }),
    });
    const result = await api.compareCompanies(["ok", "missing", "bond"]);
    assert.equal(result.status, "partial"); assert.equal(result.companies[0].snapshot?.metrics.revenueTtm, 100);
    assert.equal(result.companies[1].snapshot, null); assert.equal(result.companies[2].instrument, null);
    assert.ok(!JSON.stringify(result).includes("private provider message"));
});
test("historical report range excludes future and excessive periods", () => {
    for (const [from, to] of [["2010-01-01T00:00:00Z", "2025-01-01T00:00:00Z"], ["2025-01-01T00:00:00Z", "2024-01-01T00:00:00Z"], ["2025-01-01T00:00:00Z", "2999-01-01T00:00:00Z"]]) {
        assert.equal(reportHistoryRequestSchema.safeParse({ instrumentId: "a", from, to }).success, false);
    }
});
test("report history splits bounded windows, deduplicates period identities and never invents financial metrics", async () => {
    let calls = 0;
    const api = service({
        getMarketInstrument: async () => ({ instrument: raw("a") }),
        getInstrumentProfile: async () => ({ instrument: raw("a") }),
        getAssetReports: async (_uid: string, from: string, to: string) => {
            calls++; assert.ok(Date.parse(to) - Date.parse(from) < 365 * 86400000);
            const row = { reportDate: from, periodYear: 2024, periodNum: 1, periodType: "PERIOD_TYPE_QUARTER" };
            return { events: [row, row, { ...row, periodType: "PERIOD_TYPE_ANNUAL" }, { ...row, instrumentId: "other" }, {}] };
        },
    });
    const result = await api.getReportHistory({ instrumentId: "a", from: "2022-01-01T00:00:00Z", to: "2025-01-01T00:00:00Z" });
    assert.equal(calls, 4); assert.equal(result.events.length, 8); assert.equal(result.status, "partial");
    assert.equal("revenue" in result.events[0], false);
    assert.ok(result.events[0].reportDate >= result.events.at(-1)!.reportDate);
});
test("failed report window reports incomplete coverage without dropping dates from successful windows", async () => {
    let calls = 0;
    const api = service({
        getMarketInstrument: async () => ({ instrument: raw("a") }),
        getInstrumentProfile: async () => ({ instrument: raw("a") }),
        getAssetReports: async (_uid: string, from: string) => { calls++; if (calls === 1) {throw new Error("sensitive body");} return { events: [{ reportDate: from, periodType: "PERIOD_TYPE_ANNUAL", periodYear: 2024 }] }; },
    });
    const result = await api.getReportHistory({ instrumentId: "a", from: "2023-01-01T00:00:00Z", to: "2025-01-01T00:00:00Z" });
    assert.equal(result.status, "partial"); assert.equal(result.events.length, 2);
    assert.ok(!JSON.stringify(result).includes("sensitive"));
});
