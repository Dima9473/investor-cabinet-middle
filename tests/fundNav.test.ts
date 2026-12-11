import assert from "node:assert/strict";
import test from "node:test";

import axios from "axios";

import { TBankClient } from "../utils/services/banks/tBank/client";
import { FundNavResponse, fundNavResponseSchema, publishedFundPrice } from "../utils/services/banks/tBank/fundNav";

const fixture = (): FundNavResponse => ({ status: "Ok", payload: { funds: [{
    name: "Месячный фонд", isin: "RU000TEST001", ticker: "TEST", currency: "RUB", metrics: [
        { type: "nav", lastClosedDay: { date: "2026-09-30", value: "1 000 000.00" }, previousClosedDay: { date: "2026-08-31", value: "-100.00" } },
        { type: "fairPrice", lastClosedDay: { date: "2026-09-30", value: "998.3300" }, previousClosedDay: { date: "2026-08-31", value: "981.5200" } },
    ],
}] } });
const beforeSeptemberClose = Date.parse("2026-09-21T21:00:00Z");
const price = (data: FundNavResponse, at = beforeSeptemberClose, identity = { isin: "RU000TEST001", currency: "RUB" }) =>
    publishedFundPrice(data, { ...identity, at });

test("fund NAV uses matching ISIN and the closed historical valuation, never total fund assets or a future NAV", () => {
    const response = fundNavResponseSchema.parse(fixture());
    const value = price(response);
    assert.equal(value.nano, 981_520_000_000n);
    assert.equal(value.date, "2026-08-31");
    assert.equal(price(response, Date.parse("2026-09-30T20:59:59Z")).date, "2026-08-31");
    assert.equal(price(response, Date.parse("2026-09-30T21:00:00Z")).nano, 998_330_000_000n);
});

test("fund NAV rejects missing/duplicate ISIN, currency mismatch, conflicting observations and stale records", () => {
    assert.throws(() => price(fixture(), beforeSeptemberClose, { isin: "other", currency: "RUB" }), /ISIN/);
    assert.throws(() => price(fixture(), beforeSeptemberClose, { isin: "RU000TEST001", currency: "USD" }), /валют/);
    const duplicate = fixture();
    duplicate.payload.funds.push(duplicate.payload.funds[0]);
    assert.throws(() => price(duplicate), /однозначный/);
    const conflict = fixture();
    conflict.payload.funds[0].metrics[1].lastClosedDay.date = "2026-08-31";
    assert.throws(() => price(conflict), /противоречивые/);
    assert.throws(() => price(fixture(), Date.parse("2026-08-01T00:00:00Z")), /Нет опубликованной/);
    assert.throws(() => price(fixture(), Date.parse("2026-12-01T00:00:00Z")), /Нет опубликованной/);
});

test("fund NAV validates decimal precision and real dates, preserving nanos without number rounding", () => {
    for (const value of ["-1", "NaN", "1e5", "0.1234567890", "0"]) {
        const response = fixture();
        response.payload.funds[0].metrics[1].previousClosedDay.value = value;
        assert.throws(() => price(response));
    }
    const response = fixture();
    response.payload.funds[0].metrics[1].previousClosedDay.value = "123.123456789";
    assert.equal(price(response).nano, 123_123_456_789n);
    response.payload.funds[0].metrics[1].previousClosedDay.date = "2026-02-30";
    assert.throws(() => price(response), /дату/);
});

test("public fund request never forwards investment credentials and never follows a redirect", async (context) => {
    const requests: Array<{ url: string; options: Record<string, unknown> }> = [];
    context.mock.method(axios, "get", async (url: string, options: Record<string, unknown>) => {
        requests.push({ url, options });
        return { data: fixture() };
    });
    const client = new TBankClient({ token: "private-invest-token", appName: "private-app", apiBaseUrl: "https://invest-public-api.tbank.ru/rest/tinkoff.public.invest.api.contract.v1", timeoutMs: 1234 });
    assert.deepEqual(await client.getFundNav(), fixture());
    assert.equal(requests[0].url, "https://api-invest-gw.tinkoff.ru/capital/funds/v1/portfolio/dynamic");
    assert.equal(requests[0].options.maxRedirects, 0);
    assert.equal(requests[0].options.proxy, false);
    assert.equal(requests[0].options.timeout, 1234);
    assert.equal(requests[0].options.params, undefined);
    assert.doesNotMatch(JSON.stringify(requests), /private-invest-token|private-app|Bearer/);
    assert.equal((requests[0].options.headers as Record<string, unknown>).Authorization, undefined);
    assert.equal((requests[0].options.headers as Record<string, unknown>).Cookie, undefined);
});

test("public fund failures expose no raw provider body and cannot turn absent data into zero", async (context) => {
    context.mock.method(axios, "get", async () => ({ data: { status: "Error", payload: "private upstream response" } }));
    const client = new TBankClient({ token: "private-invest-token", apiBaseUrl: "https://invest-public-api.tbank.ru/rest/tinkoff.public.invest.api.contract.v1", timeoutMs: 1234 });
    await assert.rejects(client.getFundNav(), (error: unknown) => error instanceof Error
        && /Не удалось подтвердить/.test(error.message) && !/private/.test(error.message));
});
