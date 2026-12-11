import assert from "node:assert/strict";
import test from "node:test";

import { TBankClient, TBankCandlesRequest, TBankOperationsRequest } from "../utils/services/banks/tBank/client";
import { TBankReadOnlyService } from "../utils/services/banks/tBank/readOnlyService";
import { analyticsRequestSchema } from "../zodSchemas/readOnlyRequests";

const money = (units: string) => ({ currency: "RUB", units, nano: 0 });
const quote = (units: string) => ({ units, nano: 0 });
const accounts = [
    { id: "a", name: "A", type: "ACCOUNT_TYPE_TINKOFF", status: "ACCOUNT_STATUS_OPEN", openedDate: "2012-01-15T10:00:00Z" },
    { id: "b", name: "B", type: "ACCOUNT_TYPE_TINKOFF_IIS", status: "ACCOUNT_STATUS_OPEN", openedDate: "2014-02-15T10:00:00Z" },
    { id: "closed", name: "Closed", type: "ACCOUNT_TYPE_TINKOFF", status: "ACCOUNT_STATUS_CLOSED", openedDate: "2010-01-01T00:00:00Z" },
];
const to = "2026-09-30T00:00:00.000Z";
const fixture = () => {
    const operations: TBankOperationsRequest[] = [];
    const candles: TBankCandlesRequest[] = [];
    const client = {
        getAccounts: async () => ({ accounts }),
        getPortfolio: async (accountId: string) => ({ accountId, totalAmountPortfolio: money(accountId === "a" ? "10" : "0"), expectedYield: quote("0"),
            positions: accountId === "a" ? [{ instrumentUid: "share", instrumentType: "share", quantity: quote("1"), currentPrice: money("10"), expectedYield: money("0") }] : [] }),
        getWithdrawLimits: async () => ({ money: [money("0")], blocked: [], blockedGuarantee: [] }),
        getPositions: async () => ({ money: [money("0")] }),
        getInstrument: async () => ({ instrument: { uid: "share", instrumentType: "share", currency: "RUB", name: "Test", ticker: "TEST" } }),
        getOperationsByCursor: async (request: TBankOperationsRequest) => {
            operations.push(request);
            return { hasNext: false, items: request.operationTypes || request.accountId !== "a" ? [] : [
                { id: "input", type: "OPERATION_TYPE_INPUT", state: "OPERATION_STATE_EXECUTED", date: accounts[0].openedDate, payment: money("10") },
                { id: "buy", type: "OPERATION_TYPE_BUY", state: "OPERATION_STATE_EXECUTED", date: "2012-01-15T12:00:00Z", payment: money("-10"), quantityDone: "1", instrumentUid: "share" },
            ] };
        },
        getCandles: async (request: TBankCandlesRequest) => {
            candles.push(request);
            return { candles: [{ time: request.interval === "CANDLE_INTERVAL_MONTH" ? request.from : new Date(Date.parse(request.to) - 3_600_000).toISOString(), close: quote("5"), isComplete: true }] };
        },
    };
    return { client, operations, candles };
};

test("all-time input resolves its own start and preserves normal range validation", () => {
    assert.equal(analyticsRequestSchema.safeParse({ scope: "all", period: "all" }).success, true);
    assert.equal(analyticsRequestSchema.safeParse({ accountId: "a", period: "all", from: "2012-01-01T00:00:00Z" }).success, false);
    assert.equal(analyticsRequestSchema.safeParse({ accountId: "a", period: "unknown" }).success, false);
    assert.equal(analyticsRequestSchema.safeParse({ accountId: "a", from: "2012-01-01T00:00:00Z", to, interval: "day" }).success, false);
});

test("all-time aggregate starts at the earliest included opening and fetches the whole chart in bounded windows", async () => {
    const source = fixture();
    const result = await new TBankReadOnlyService(source.client as unknown as TBankClient)
        .getAnalytics(analyticsRequestSchema.parse({ scope: "all", period: "all", interval: "day", to }));
    assert.deepEqual(result.accountIds, ["a", "b"]);
    assert.equal(result.periodIncome?.from, "2012-01-15T10:00:00.000Z");
    assert.equal(result.periodIncome?.to, to);
    const windows = source.candles.filter((request) => request.interval === "CANDLE_INTERVAL_MONTH");
    assert.equal(windows.length, 3);
    assert.equal(windows[0].from, result.periodIncome?.from);
    assert.equal(windows.at(-1)?.to, to);
    for (let index = 0; index < windows.length; index++) {
        assert.ok(Date.parse(windows[index].to) - Date.parse(windows[index].from) <= 5 * 365 * 86_400_000);
        assert.equal(windows[index].limit, 120);
        if (index) {assert.equal(windows[index - 1].to, windows[index].from);}
    }
    assert.equal(source.operations.filter((request) => request.operationTypes).every((request) => request.from === result.periodIncome?.from), true);
});

test("all-time for one account does not inherit another account's earlier opening", async () => {
    const source = fixture();
    const result = await new TBankReadOnlyService(source.client as unknown as TBankClient)
        .getAnalytics(analyticsRequestSchema.parse({ accountId: "b", period: "all", to }));
    assert.equal(result.periodIncome?.from, "2014-02-15T10:00:00.000Z");
});

test("missing opening dates cannot silently turn all-time into the last year", async () => {
    const source = fixture();
    source.client.getAccounts = async () => ({ accounts: accounts.map((account) => ({ ...account, openedDate: "" })) });
    await assert.rejects(new TBankReadOnlyService(source.client as unknown as TBankClient)
        .getAnalytics(analyticsRequestSchema.parse({ scope: "all", period: "all", to })),
    (error: unknown) => error instanceof Error && "code" in error && error.code === "ACCOUNT_OPENING_DATE_UNAVAILABLE");
    assert.equal(source.operations.length, 0);
});

test("a failed chart window excludes the instrument and reports a retryable warning, not a truncated series", async () => {
    const source = fixture();
    const original = source.client.getCandles;
    let windows = 0;
    source.client.getCandles = async (request) => {
        if (request.interval === "CANDLE_INTERVAL_MONTH" && ++windows === 2) {throw new Error("provider failed");}
        return original(request);
    };
    const result = await new TBankReadOnlyService(source.client as unknown as TBankClient)
        .getAnalytics(analyticsRequestSchema.parse({ scope: "all", period: "all", to }));
    assert.equal(result.performance.length, 0);
    assert.equal(result.quality.warnings.some((warning) => /полную историю TEST/.test(warning)), true);
});
