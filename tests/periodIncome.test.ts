import assert from "node:assert/strict";
import test from "node:test";

import { Account } from "../contracts/readOnly";
import { TBankClient, TBankOperationsRequest, TBankCandlesRequest } from "../utils/services/banks/tBank/client";
import { PeriodIncomeService } from "../utils/services/banks/tBank/periodIncome";
import { moneyToNano } from "../utils/services/banks/tBank/money";
import { RawOperation, RawPortfolio } from "../utils/services/banks/tBank/schemas";

const money = (units: string, currency = "RUB") => ({ units, nano: 0, currency });
const quote = (units: string) => ({ units, nano: 0 });
const anchor = Date.parse("2026-10-03T10:00:00.000Z");
const range = { from: "2026-09-03T21:00:00.000Z", to: new Date(anchor).toISOString() };
const account: Account = { id: "a", name: "Счёт A", status: "open", type: "broker", openedAt: "2026-01-01T00:00:00.000Z" };
const operation = (id: string, type: string, values: { at: string; payment: string }): RawOperation => ({
    id, date: values.at, type: `OPERATION_TYPE_${type}`, payment: money(values.payment), state: "OPERATION_STATE_EXECUTED",
});
const trade = (id: string, type: string, values: { at: string; payment: string; quantity: string }): RawOperation => ({
    ...operation(id, type, values), instrumentUid: "share", instrumentType: "share", quantity: values.quantity, quantityDone: values.quantity,
    tradesInfo: { trades: [{ num: id, date: values.at, quantity: values.quantity }] },
});
const ledger = () => [
    operation("input", "INPUT", { at: "2026-09-01T10:00:00.000Z", payment: "200" }),
    trade("buy", "BUY", { at: "2026-09-01T12:00:00.000Z", payment: "-200", quantity: "20" }),
    trade("sell", "SELL", { at: "2026-09-10T12:00:00.000Z", payment: "110", quantity: "10" }),
    operation("div", "DIVIDEND", { at: "2026-09-25T12:00:00.000Z", payment: "10" }),
    operation("fee", "BROKER_FEE", { at: "2026-09-25T13:00:00.000Z", payment: "-2" }),
    operation("tax", "DIVIDEND_TAX", { at: "2026-09-25T13:00:00.000Z", payment: "-1" }),
];
const portfolio = (): RawPortfolio => ({
    accountId: "a", totalAmountPortfolio: money("247"), positions: [{
        instrumentUid: "share", instrumentType: "share", currentPrice: money("13"), quantity: quote("10"),
    }],
});
const fake = (operations = ledger()) => ({
    getPortfolio: async () => portfolio(),
    getPositions: async () => ({ money: [money("117")], limitsLoadingInProgress: false }),
    getOperationsByCursor: async (_request: TBankOperationsRequest) => ({ items: operations, hasNext: false }),
    getInstrument: async (id: string) => ({ instrument: { uid: id, ticker: "TEST", instrumentType: "share", currency: "RUB" } }),
    getCandles: async (request: TBankCandlesRequest) => ({ candles: [{
        time: new Date(Date.parse(request.to) - 3_600_000).toISOString(),
        close: quote(request.to === range.from ? "10" : "12"), isComplete: true,
    }], priceCurrency: "RUB" }),
});
const calculate = (client: object, request = range, accounts = [account]) =>
    new PeriodIncomeService(client as TBankClient).calculate(accounts, request, anchor);

test("unsupported options and temporary negative cash entirely before the period do not block a later month", async () => {
    const oldOption = { ...operation("old-option", "OPTION_EXPIRATION", { at: "2026-02-01T10:00:00Z", payment: "50" }), instrumentType: "option" };
    const priorMargin = [
        trade("old-margin-buy", "BUY_MARGIN", { at: "2026-04-01T10:00:00Z", payment: "-10000", quantity: "1000" }),
        trade("old-margin-sell", "SELL_MARGIN", { at: "2026-04-02T10:00:00Z", payment: "10000", quantity: "1000" }),
    ];
    for (const prefix of [[oldOption], priorMargin]) {
        const source = fake([...prefix, ...ledger()]);
        const result = await calculate(source);
        assert.equal(result.status, "calculated");
        assert.equal(result.amount?.units, "47");
        assert.equal(result.startValue?.units, "200");
        assert.match(result.warnings.join(" "), /независимого банковского снимка/);
        const allTime = await calculate(source, { ...range, from: account.openedAt! });
        assert.equal(allTime.status, "unavailable");
        assert.equal(allTime.amount, null);
    }
});

test("an old order with an execution exactly at the period start cannot disappear behind the window filter", async () => {
    const source = fake(ledger().map((item) => item.id === "buy" ? { ...item,
        tradesInfo: { trades: [{ date: range.from, quantity: "20" }] } } : item));
    const result = await calculate(source);
    assert.equal(result.status, "unavailable");
    assert.match(result.warnings[0], /границе периода/);
});

test("a new holding bought in the window is absent from opening and both boundaries before the purchase", async () => {
    const source = {
        ...fake([
            operation("input", "INPUT", { at: "2026-09-01T10:00:00Z", payment: "300" }),
            trade("buy", "BUY", { at: "2026-09-10T10:00:00Z", payment: "-200", quantity: "20" }),
        ]),
        getPositions: async () => ({ money: [money("100")] }),
        getPortfolio: async () => ({ ...portfolio(), totalAmountPortfolio: money("360"), positions: [{ ...portfolio().positions![0], quantity: quote("20") }] }),
        getCandles: async () => {throw new Error("A non-existent opening holding must not be priced");},
    };
    const current = await calculate(source);
    assert.equal(current.status, "calculated");
    assert.equal(current.startValue?.units, "300");
    assert.equal(current.amount?.units, "60");
    const historical = await calculate(source, { ...range, to: "2026-09-08T12:00:00Z" });
    assert.equal(historical.status, "calculated");
    assert.equal(historical.startValue?.units, "300");
    assert.equal(historical.endValue?.units, "300");
    assert.equal(historical.amount?.units, "0");
});

test("an account opened within the requested period must still rewind to an empty opening", async () => {
    const source = { ...fake([]), getPositions: async () => ({ money: [money("100")] }),
        getPortfolio: async () => ({ accountId: "a", positions: [], totalAmountPortfolio: money("100") }) };
    const opened = { ...account, openedAt: "2026-09-10T00:00:00Z" };
    const missing = await calculate(source, range, [opened]);
    assert.equal(missing.status, "unavailable");
    assert.match(missing.warnings[0], /Полная история/);
    const complete = await calculate({ ...source, getOperationsByCursor: async () => ({ hasNext: false,
        items: [operation("first", "INPUT", { at: "2026-09-12T10:00:00Z", payment: "100" })] }) }, range, [opened]);
    assert.equal(complete.status, "calculated");
    assert.equal(complete.startValue?.units, "0");
    assert.equal(complete.deposits?.units, "100");
    assert.equal(complete.amount?.units, "0");
});

test("commission evidence outside the window verifies a parent without counting the old fee again", async () => {
    const operations = ledger().filter((item) => item.id !== "fee").map((item) => item.id === "sell" ? { ...item,
        commission: money("-2"), childOperations: [{ instrumentUid: "rub", payment: money("-2") }] } : item);
    operations.push(operation("reserve", "INPUT", { at: "2026-09-01T11:00:00Z", payment: "2" }),
        { ...operation("linked-fee", "BROKER_FEE", { at: "2026-09-02T11:00:00Z", payment: "-2" }), parentOperationId: "sell" });
    const result = await calculate({ ...fake(operations), getPositions: async () => ({ money: [money("119")] }),
        getPortfolio: async () => ({ ...portfolio(), totalAmountPortfolio: money("249") }) });
    assert.equal(result.status, "calculated");
    assert.equal(result.startValue?.units, "200");
    assert.equal(result.amount?.units, "49");
});

test("a security transfer after historical end is rewound out of both valuations, not turned into a period flow", async () => {
    const at = "2026-09-25T12:00:00Z";
    const source = { ...fake([securityMove("in", "50", at)]),
        getInstrument: async () => ({ instrument: { uid: "share", positionUid: "share-position", instrumentType: "share", currency: "RUB" } }),
        getPositions: async () => ({ money: [money("0")] }),
        getPortfolio: async () => ({ accountId: "a", positions: [{ ...portfolio().positions![0], quantity: quote("5"), positionUid: "share-position" }], totalAmountPortfolio: money("65") }) };
    const result = await calculate(source, { ...range, to: "2026-09-20T12:00:00Z" });
    assert.equal(result.status, "calculated");
    assert.equal(result.startValue?.units, "0");
    assert.equal(result.endValue?.units, "0");
    assert.equal(result.amount?.units, "0");
    assert.equal(result.deposits?.units, "0");
});

const securityMove = (id: string, payment: string, at = "2026-09-15T12:00:00Z"): RawOperation => ({
    ...operation(id, "TRANS_BS_BS", { at, payment }), instrumentUid: "share", instrumentType: "share",
    positionUid: "share-position", quantity: "5", quantityDone: "5", quantityRest: "0",
});
const transferredSource = (at?: string) => ({
    ...fake(),
    getInstrument: async () => ({ instrument: { uid: "share", positionUid: "share-position", instrumentType: "share", currency: "RUB" } }),
    getPortfolio: async (id: string) => ({ accountId: id, totalAmountPortfolio: money(id === "a" ? "182" : "65"),
        positions: [{ ...portfolio().positions![0], quantity: quote("5"), positionUid: "share-position" }] }),
    getPositions: async (id: string) => ({ accountId: id, money: [money(id === "a" ? "117" : "0")] }),
    getOperationsByCursor: async (request: TBankOperationsRequest) => ({ items: request.accountId === "a"
        ? [...ledger(), securityMove("out", "-50", at)] : [securityMove("in", "50", at)], hasNext: false }),
});

test("paired security transfers change holdings but never cash or aggregate flows", async () => {
    const source = transferredSource();
    const result = await calculate(source, range, [account, { ...account, id: "b" }]);
    assert.equal(result.status, "calculated");
    assert.equal(result.startValue?.units, "200");
    assert.equal(result.endValue?.units, "247");
    assert.equal(result.amount?.units, "47");
    assert.equal(result.deposits?.units, "0");
    assert.equal(result.withdrawals?.units, "0");
    const single = await calculate(source);
    assert.equal(single.status, "unavailable");
    assert.match(single.warnings[0], /встречной записи/);
});

test("security moves before the period are already represented in the verified boundary holdings", async () => {
    const source = transferredSource("2026-09-02T12:00:00Z");
    const incoming = await calculate(source, range, [{ ...account, id: "b" }]);
    assert.equal(incoming.status, "calculated");
    assert.equal(incoming.startValue?.units, "50");
    assert.equal(incoming.amount?.units, "15");
    const outgoing = await calculate(source);
    assert.equal(outgoing.status, "calculated");
    assert.equal(outgoing.startValue?.units, "150");
    assert.equal(outgoing.amount?.units, "32");
});

test("ambiguous or malformed security transfers cannot be accepted as an internal movement", async () => {
    for (const change of [
        { payment: money("51") }, { positionUid: "other-position" }, { quantityDone: "4" },
        { quantityRest: "1" }, { commission: money("-1") }, { positionUid: undefined },
        { tradesInfo: { trades: [{ date: "2026-09-15T12:00:00Z", quantity: "5" }] } },
    ]) {
        const source = transferredSource();
        source.getOperationsByCursor = async (request) => ({ items: request.accountId === "a"
            ? [...ledger(), securityMove("out", "-50")]
            : [{ ...securityMove("in", "50"), ...change }], hasNext: false });
        const result = await calculate(source, range, [account, { ...account, id: "b" }]);
        assert.equal(result.status, "unavailable");
        assert.equal(result.amount, null);
    }
    const source = transferredSource();
    const ambiguous = await calculate(source, range, [account, { ...account, id: "b" }, { ...account, id: "c" }]);
    assert.equal(ambiguous.status, "unavailable");
});

test("dividend withholding reduces cash and income exactly once, not withdrawals or holdings", async () => {
    const source = { ...fake([...ledger(), operation("withholding", "DIVIDEND_TRANSFER", { at: "2026-09-25T15:00:00Z", payment: "-5" })]),
        getPositions: async () => ({ money: [money("112")] }),
        getPortfolio: async () => ({ ...portfolio(), totalAmountPortfolio: money("242") }) };
    const result = await calculate(source);
    assert.equal(result.status, "calculated");
    assert.equal(result.amount?.units, "42");
    assert.equal(result.withdrawals?.units, "0");
    assert.equal(result.deposits?.units, "0");
    for (const change of [{ payment: money("5") }, { quantityDone: "1" }, { commission: money("-1") },
        { childOperations: [{ payment: money("-5") }] }]) {
        const invalid = await calculate(fake([...ledger(), { ...operation("withholding", "DIVIDEND_TRANSFER", { at: range.from, payment: "-5" }), ...change }]));
        assert.equal(invalid.status, "unavailable");
        assert.match(invalid.warnings[0], /Удержание дивидендов|Составная операция|отсутствует необходимая сумма/);
    }
});

const digitalSource = () => ({
    ...fake(ledger().map((item) => item.instrumentUid ? { ...item, instrumentType: "dfa", positionUid: "dfa-position" } : item)),
    getPositions: async () => {throw Object.assign(new Error("private provider details"), { code: "TBANK_RESOURCE_NOT_FOUND" });},
    getPortfolio: async (): Promise<RawPortfolio> => ({ accountId: "a", virtualPositions: [], totalAmountDfa: money("130"), positions: [
        { ...portfolio().positions![0], instrumentType: "debt_dfa", positionUid: "dfa-position" },
        { instrumentUid: "rub", positionUid: "rub-position", ticker: "RUB000UTSTOM", instrumentType: "currency",
            quantity: quote("117"), currentPrice: { units: "0", nano: 0, currency: "" } },
    ] }),
    getInstrument: async (id: string) => ({ instrument: id === "rub"
        ? { uid: id, figi: "RUB000UTSTOM", positionUid: "rub-position", currency: "RUB", instrumentType: "currency" }
        : { uid: id, positionUid: "dfa-position", currency: "RUB", instrumentType: "debt_dfa" } }),
});

const publicFundSource = () => ({
    ...fake(ledger().map((item) => item.instrumentUid ? { ...item, instrumentType: "etf" } : item)),
    getPortfolio: async () => ({ ...portfolio(), positions: [{ ...portfolio().positions![0], instrumentType: "etf" }] }),
    getInstrument: async (id: string) => ({ instrument: { uid: id, instrumentType: "etf", currency: "RUB", isin: "RU000TEST001" } }),
    getCandles: async () => ({ candles: [], priceCurrency: "RUB" }),
    getFundNav: async () => ({ status: "Ok" as const, payload: { funds: [{
        name: "Фонд", ticker: "TEST", isin: "RU000TEST001", currency: "RUB", metrics: [{ type: "fairPrice",
            lastClosedDay: { date: "2026-09-30", value: "11.00" }, previousClosedDay: { date: "2026-08-31", value: "10.00" } }],
    }] } }),
});

test("fund valuation falls back to official dated NAV for the same ISIN and reports its source", async () => {
    const source = publicFundSource();
    const result = await calculate(source);
    assert.equal(result.status, "calculated");
    assert.equal(result.startValue?.units, "200");
    assert.equal(result.amount?.units, "47");
    assert.match(result.warnings.join(" "), /2026-08-31.*https:\/\/t-capital-funds.ru\/statistics/);
    let requests = 0;
    const historical = await calculate({ ...source, getFundNav: async () => {requests++; return source.getFundNav();} },
        { ...range, to: "2026-09-20T21:00:00Z" });
    assert.equal(historical.status, "calculated");
    assert.equal(historical.endValue?.units, "210");
    assert.equal(requests, 1);
});

test("official fund NAV never conceals API authentication failures, quote currency mismatches or a missing ISIN", async () => {
    let requests = 0;
    const source = { ...publicFundSource(), getFundNav: async () => {requests++; return publicFundSource().getFundNav();} };
    for (const client of [
        { ...source, getCandles: async () => {throw Object.assign(new Error("private error"), { code: "TBANK_AUTH_FAILED" });} },
        { ...source, getCandles: async () => ({ candles: [], priceCurrency: "USD" }) },
        { ...source, getInstrument: async (id: string) => ({ instrument: { uid: id, instrumentType: "etf", currency: "RUB" } }) },
    ]) {
        const result = await calculate(client);
        assert.equal(result.status, "unavailable");
        assert.equal(result.amount, null);
    }
    assert.equal(requests, 0);
});

test("a second validated alias cannot bypass terminal authentication or currency errors through public NAV", async () => {
    for (const failure of ["auth", "currency"]) {
        let navRequests = 0;
        const source = publicFundSource();
        const original = source.getOperationsByCursor;
        const result = await calculate({ ...source,
            getInstrument: async (id: string) => ({ instrument: { uid: id, positionUid: "same-fund", instrumentType: "etf", currency: "RUB", isin: "RU000TEST001" } }),
            getOperationsByCursor: async (request: TBankOperationsRequest) => ({ ...await original(request),
                items: (await original(request)).items.map((item) => item.id === "sell" ? { ...item, instrumentUid: "old-fund" } : item) }),
            getCandles: async (request: TBankCandlesRequest) => {
                if (request.instrumentId === "share" && failure === "auth") {throw Object.assign(new Error("private upstream"), { code: "TBANK_AUTH_FAILED" });}
                return { candles: [], priceCurrency: request.instrumentId === "share" ? "USD" : "RUB" };
            },
            getFundNav: async () => {navRequests++; return source.getFundNav();},
        });
        assert.equal(result.status, "unavailable");
        assert.equal(result.amount, null);
        assert.equal(navRequests, 0);
    }
});

test("bond pt. quotes are percent of historical nominal, never a currency or a scale for shares", async () => {
    const source = {
        ...fake(), getPortfolio: async () => ({ accountId: "a", totalAmountPortfolio: money("10270"), positions: [{
            instrumentUid: "bond", instrumentType: "bond", quantity: quote("10"), currentPrice: money("1020"), currentNkd: money("5"),
        }] }), getPositions: async () => ({ money: [money("20")] }),
        getOperationsByCursor: async () => ({ hasNext: false, items: [] }),
        getInstrument: async () => ({ instrument: { uid: "bond", ticker: "BOND", instrumentType: "bond", currency: "RUB" } }),
        getCandles: async (request: TBankCandlesRequest) => ({ priceCurrency: "pt.", candles: [{ time: new Date(Date.parse(request.to)-3_600_000).toISOString(), close: quote("100"), isComplete: true }] }),
        getAccruedInterests: async () => ({ accruedInterests: [{ date: "2026-09-04T00:00:00Z", value: quote("5"), nominal: quote("1000") }] }),
    };
    const result = await calculate(source);
    assert.equal(result.status, "calculated");
    assert.equal(result.startValue?.units, "10070");
    assert.equal(result.amount?.units, "200");
    const share = await calculate({ ...fake(), getCandles: source.getCandles });
    assert.equal(share.status, "unavailable");
    assert.match(share.warnings[0], /Валюта исторической котировки/);
});

test("digital 404 fallback uses verified RUB quantity and real completed DFA candles, not zero cash prices", async () => {
    const result = await calculate(digitalSource(), range, [{ ...account, type: "smart" }]);
    assert.equal(result.status, "calculated");
    assert.equal(result.startValue?.units, "200");
    assert.equal(result.endValue?.units, "247");
    assert.equal(result.amount?.units, "47");
    assert.match(result.warnings.join(" "), /цифрового счёта/);
    const historical = await calculate(digitalSource(), { ...range, to: "2026-09-20T21:00:00Z" }, [{ ...account, type: "smart" }]);
    assert.equal(historical.endValue?.units, "230");
});

test("delayed DFA fills may differ in day but cannot cross a valuation boundary or look ahead", async () => {
    const source = digitalSource();
    const original = source.getOperationsByCursor;
    source.getOperationsByCursor = async (request) => {
        const result = await original(request);
        result.items = result.items.map((item) => item.id === "buy" ? { ...item,
            tradesInfo: { trades: [{ quantity: "20", date: "2026-09-02T12:00:00Z" }] } } : item);
        return result;
    };
    assert.equal((await calculate(source, range, [{ ...account, type: "smart" }])).status, "calculated");
    for (const date of [range.from, "2026-10-04T12:00:00Z"]) {
        const invalid = { ...source, getOperationsByCursor: async (request: TBankOperationsRequest) => {
            const result = await original(request);
            result.items = result.items.map((item) => item.id === "buy" ? { ...item,
                tradesInfo: { trades: [{ quantity: "20", date }] } } : item);
            return result;
        } };
        assert.equal((await calculate(invalid, range, [{ ...account, type: "smart" }])).status, "unavailable");
    }
});

test("an order exactly at inclusive historical end cannot include a later fill", async () => {
    const to = "2026-09-20T12:00:00Z";
    for (const source of [fake(), digitalSource()]) {
        const original = source.getOperationsByCursor;
        const client = { ...source, getOperationsByCursor: async (request: TBankOperationsRequest) => {
            const result = await original(request);
            result.items = result.items.map((item) => item.id === "sell" ? { ...item, date: to,
                tradesInfo: { trades: [{ quantity: "10", date: "2026-09-20T12:01:00Z" }] } } : item);
            return result;
        } };
        const result = await calculate(client, { ...range, to }, [{ ...account, type: "smart" }]);
        assert.equal(result.status, "unavailable");
        assert.match(result.warnings[0], /границе периода/);
    }
});

test("separate historical DFA NKD blocks valuation even when the position is fully sold", async () => {
    const source = digitalSource();
    const original = source.getPortfolio;
    source.getPortfolio = async () => {
        const result = await original();
        result.totalAmountDfa = money("0");
        result.positions![0].quantity = quote("0");
        result.positions![1].quantity = quote("210");
        return result;
    };
    source.getOperationsByCursor = async () => ({ hasNext: false, items: [
        operation("input", "INPUT", { at: "2026-09-01T10:00:00Z", payment: "205" }),
        { ...trade("buy", "BUY", { at: "2026-09-01T12:00:00Z", payment: "-205", quantity: "20" }),
            instrumentType: "dfa", positionUid: "dfa-position", accruedInt: money("5") },
        { ...trade("sell", "SELL", { at: "2026-09-10T12:00:00Z", payment: "210", quantity: "20" }),
            instrumentType: "dfa", positionUid: "dfa-position", accruedInt: money("10") },
    ] });
    const result = await calculate(source, range, [{ ...account, type: "smart" }]);
    assert.equal(result.status, "unavailable");
    assert.equal(result.amount, null);
    assert.match(result.warnings[0], /истории сделки ЦФА.*НКД/);
});

test("digital fallback fails closed on unproved totals, foreign cash, virtual positions, NKD and incomplete history", async () => {
    for (const change of [
        { totalAmountDfa: money("131") }, { totalAmountCurrencies: money("116") }, { totalAmountPortfolio: money("246") },
        { virtualPositions: undefined }, { virtualPositions: [{ quantity: quote("1") }] },
        { positions: [] }, { totalAmountDfa: undefined },
    ]) {
        const source = digitalSource();
        const original = source.getPortfolio;
        source.getPortfolio = async () => ({ ...await original(), ...change });
        const result = await calculate(source, range, [{ ...account, type: "smart" }]);
        assert.equal(result.status, "unavailable");
        assert.equal(result.amount, null);
    }
    for (const change of [ { instrumentType: "credit_portfolio_dfa" }, { currentNkd: money("1") }, { positionUid: "wrong" } ]) {
        const source = digitalSource();
        const original = source.getPortfolio;
        source.getPortfolio = async () => {
            const result = await original();
            result.positions![0] = { ...result.positions![0], ...change };
            return result;
        };
        assert.equal((await calculate(source, range, [{ ...account, type: "smart" }])).status, "unavailable");
    }
    for (const change of [{ ticker: "USD" }, { positionUid: "other-rub" }, { quantity: quote("-1") }]) {
        const source = digitalSource();
        const original = source.getPortfolio;
        source.getPortfolio = async () => {
            const result = await original();
            result.positions![1] = { ...result.positions![1], ...change };
            return result;
        };
        assert.equal((await calculate(source, range, [{ ...account, type: "smart" }])).status, "unavailable");
    }
    for (const source of [
        { ...digitalSource(), getCandles: async () => ({ candles: [] }) },
        { ...digitalSource(), getPositions: async () => {throw Object.assign(new Error("private provider details"), {code: "TBANK_AUTH_FAILED"});} },
        { ...digitalSource(), getOperationsByCursor: async () => ({ items: ledger().slice(1), hasNext: false }) },
    ]) {
        const result = await calculate(source, range, [{ ...account, type: "smart" }]);
        assert.equal(result.status, "unavailable");
        assert.doesNotMatch(result.warnings.join(" "), /private provider/);
    }
});

test("period income includes sold positions, dividends, fees and taxes exactly once", async () => {
    const source = fake();
    const calls: TBankOperationsRequest[] = [];
    source.getOperationsByCursor = async (request) => {calls.push(request); return { items: ledger(), hasNext: false };};
    const result = await calculate(source);
    assert.equal(result.status, "calculated");
    assert.equal(result.startValue?.units, "200");
    assert.equal(result.endValue?.units, "247");
    assert.equal(result.amount?.units, "47");
    assert.equal(result.returnPercent, null);
    assert.equal(calls[0].from, account.openedAt);
    assert.equal(calls[0].to, new Date(anchor).toISOString());
    assert.equal(calls[0].operationTypes, undefined);
    assert.equal(calls[0].state, undefined);
});

test("historical end rewinds later operations, not today's composition or cash", async () => {
    const result = await calculate(fake(), { ...range, to: "2026-09-20T21:00:00.000Z" });
    assert.equal(result.status, "calculated");
    assert.equal(result.endValue?.units, "230");
    assert.equal(result.amount?.units, "30");
});

test("cash flows at the inclusive period start and end are excluded from profit", async () => {
    const operations = [...ledger(), operation("in", "INPUT", { at: range.from, payment: "100" }), operation("out", "OUTPUT", { at: range.to, payment: "-40" })];
    const source = fake(operations);
    source.getPositions = async () => ({ money: [money("177")], limitsLoadingInProgress: false });
    source.getPortfolio = async () => ({ ...portfolio(), totalAmountPortfolio: money("307") });
    const result = await calculate(source);
    assert.equal(result.status, "calculated");
    assert.equal(result.deposits?.units, "100");
    assert.equal(result.withdrawals?.units, "40");
    assert.equal(result.amount?.units, "47");
});

test("cursor pages are fully loaded and identical overlaps are not counted twice", async () => {
    const source = fake();
    const calls: (string | undefined)[] = [];
    const paginated = { ...source, getOperationsByCursor: async (request: TBankOperationsRequest) => {
        calls.push(request.cursor);
        return request.cursor ? { items: ledger().slice(2), hasNext: false }
            : { items: ledger().slice(0, 3), hasNext: true, nextCursor: "next" };
    } };
    const result = await calculate(paginated);
    assert.equal(result.amount?.units, "47");
    assert.deepEqual(calls, [undefined, "next"]);
});

test("a missing or repeating cursor never produces income", async () => {
    for (const nextCursor of [undefined, "again"]) {
        const result = await calculate({ ...fake(), getOperationsByCursor: async () => ({ items: [], hasNext: true, nextCursor }) });
        assert.equal(result.status, "unavailable");
        assert.equal(result.amount, null);
        assert.match(result.warnings[0], /курсор/);
    }
});

test("unknown operations, unlinked transfers and partially cancelled fills are unavailable", async () => {
    for (const extra of [
        operation("unknown", "OTHER", { at: "2026-09-15T00:00:00.000Z", payment: "0" }),
        operation("transfer", "INP_MULTI", { at: "2026-09-15T00:00:00.000Z", payment: "0" }),
        { ...trade("cancelled", "BUY", { at: "2026-09-15T00:00:00.000Z", payment: "-10", quantity: "1" }), state: "OPERATION_STATE_CANCELED" },
        { ...operation("partial", "BUY", { at: "2026-09-15T00:00:00.000Z", payment: "-50" }), state: "OPERATION_STATE_CANCELED", quantity: "10", quantityRest: "5" },
    ]) {
        const result = await calculate(fake([...ledger(), extra]));
        assert.equal(result.status, "unavailable");
        assert.equal(result.amount, null);
    }
});

test("missing history still fails empty-opening reconciliation for an all-time request", async () => {
    const result = await calculate(fake(ledger().filter((item) => item.id !== "buy")), { ...range, from: account.openedAt! });
    assert.equal(result.status, "unavailable");
    assert.match(result.warnings[0], /Полная история|отрицательный/);
});

test("snapshot change, price lookahead, currency mismatch and empty history prices never become zero", async () => {
    let snapshots = 0;
    const clients = [
        { ...fake(), getPositions: async () => ({ money: [money(++snapshots === 1 ? "117" : "118")] }) },
        { ...fake(), getCandles: async () => ({ candles: [{ time: range.from, close: quote("10"), isComplete: true }] }) },
        { ...fake(), getCandles: async () => ({ candles: [], priceCurrency: "USD" }) },
        { ...fake(), getCandles: async () => ({ candles: [] }) },
        { ...fake(), getCandles: async () => ({ candles: [{ time: "2026-08-01T00:00:00.000Z", close: quote("10"), isComplete: true }] }) },
    ];
    for (const client of clients) {
        const result = await calculate(client);
        assert.equal(result.status, "unavailable");
        assert.equal(result.amount, null);
    }
});

test("an unsupported smart account prevents publishing a misleading partial aggregate", async () => {
    const source = { ...fake(), getPortfolio: async (id: string) => id === "smart"
        ? { accountId: id, totalAmountDfa: money("100") } : portfolio() };
    const result = await calculate(source, range, [account, { ...account, id: "smart", name: "Смарт-счёт", type: "smart" }]);
    assert.equal(result.status, "unavailable");
    assert.equal(result.amount, null);
    assert.match(result.warnings[0], /Смарт-счёт/);
});

test("bonds use historical percent price, historical nominal and NKD", async () => {
    const source = {
        ...fake([
            operation("input", "INPUT", { at: "2026-09-01T10:00:00.000Z", payment: "10020" }),
            { ...trade("bond-buy", "BUY", { at: "2026-09-01T12:00:00.000Z", payment: "-10000", quantity: "10" }), instrumentUid: "bond", instrumentType: "bond" },
        ]),
        getPortfolio: async () => ({ accountId: "a", totalAmountPortfolio: money("10170"), positions: [{
            instrumentUid: "bond", instrumentType: "bond", quantity: quote("10"), currentPrice: money("1010"), currentNkd: money("5"),
        }] }),
        getPositions: async () => ({ money: [money("20")] }),
        getInstrument: async () => ({ instrument: { uid: "bond", ticker: "BOND", instrumentType: "bond", currency: "RUB" } }),
        getCandles: async (request: TBankCandlesRequest) => ({ candles: [{ time: new Date(Date.parse(request.to) - 3_600_000).toISOString(), close: quote("100"), isComplete: true }] }),
        getAccruedInterests: async () => ({ accruedInterests: [{ date: "2026-09-04T00:00:00.000Z", value: quote("5"), nominal: quote("1000") }] }),
    };
    const result = await calculate(source);
    assert.equal(result.status, "calculated");
    assert.equal(result.startValue?.units, "10070");
    assert.equal(result.amount?.units, "100");
});

test("income arithmetic preserves nano precision and genuine negative results", async () => {
    const source = fake();
    source.getCandles = async (request: TBankCandlesRequest) => ({ candles: [{
        time: new Date(Date.parse(request.to) - 3_600_000).toISOString(),
        close: { ...quote("12"), nano: 356_500_000 }, isComplete: true,
    }], priceCurrency: "RUB" });
    const result = await calculate(source);
    assert.equal(result.status, "calculated");
    assert.equal(moneyToNano(result.amount!), -130_000_000n);
});

test("a current total inconsistent with cash and priced holdings is not used as income", async () => {
    const source = { ...fake(), getPortfolio: async () => ({ ...portfolio(), totalAmountPortfolio: money("9999") }) };
    const result = await calculate(source);
    assert.equal(result.amount, null);
    assert.match(result.warnings[0], /GetPortfolio/);
});

test("future period and missing account opening date are explicit unavailable results", async () => {
    const future = await calculate(fake(), { ...range, to: new Date(anchor + 1).toISOString() });
    const noOpening = await calculate(fake(), range, [{ ...account, openedAt: undefined }]);
    assert.equal(future.status, "unavailable");
    assert.equal(noOpening.status, "unavailable");
});

test("a short fully closed within the period is unavailable even when opening and boundary balances agree", async () => {
    const source = {
        ...fake([
            operation("input", "INPUT", { at: "2026-09-01T00:00:00.000Z", payment: "10" }),
            trade("short", "SELL_MARGIN", { at: "2026-09-10T00:00:00.000Z", payment: "20", quantity: "1" }),
            trade("cover", "BUY_MARGIN", { at: "2026-09-20T00:00:00.000Z", payment: "-12", quantity: "1" }),
        ]),
        getPortfolio: async () => ({ accountId: "a", positions: [], totalAmountPortfolio: money("18") }),
        getPositions: async () => ({ money: [money("18")] }),
    };
    const result = await calculate(source);
    assert.equal(result.status, "unavailable");
    assert.match(result.warnings[0], /отрицательный/);
});

test("a mismatched snapshot account is rejected", async () => {
    const result = await calculate({ ...fake(), getPortfolio: async () => ({ ...portfolio(), accountId: "other" }) });
    assert.equal(result.amount, null);
    assert.match(result.warnings[0], /другого счёта/);
});

test("commission children matching separately linked fees are accounted for exactly once", async () => {
    const operations = ledger().map((item) => item.id === "sell"
        ? { ...item, commission: money("-2"), childOperations: [{ instrumentUid: "commission-currency", payment: money("-2") }] }
        : item.id === "fee" ? { ...item, parentOperationId: "sell" } : item);
    const result = await calculate(fake(operations));
    assert.equal(result.status, "calculated");
    assert.equal(result.amount?.units, "47");
    for (const invalid of [
        operations.filter((item) => item.id !== "fee"),
        operations.map((item) => item.id === "fee" ? { ...item, payment: money("-3") } : item),
        operations.map((item) => item.id === "sell" ? { ...item, childOperations: [{ instrumentUid: "share", payment: money("-2", "USD") }] } : item),
    ]) {
        assert.equal((await calculate(fake(invalid))).status, "unavailable");
    }
});

test("trading aliases of the same position rewind together and use a real trading UID for prices", async () => {
    const operations = ledger().map((item) => item.id === "sell" ? { ...item, instrumentUid: "old-share" } : item);
    const calls: string[] = [];
    const source = { ...fake(operations),
        getInstrument: async (id: string) => ({ instrument: {
            uid: id, ticker: "TEST", positionUid: "same-position", assetUid: "same-asset", instrumentType: "share", currency: "RUB",
        } }),
        getCandles: async (request: TBankCandlesRequest) => {
            calls.push(request.instrumentId);
            return request.instrumentId === "share" ? { candles: [] } : fake().getCandles(request);
        },
    };
    const result = await calculate(source);
    assert.equal(result.status, "calculated");
    assert.equal(result.amount?.units, "47");
    assert.deepEqual(calls, ["share", "old-share"]);
});

test("same ticker is not sufficient to merge positions and conflicting metadata is rejected", async () => {
    const operations = ledger().map((item) => item.id === "sell" ? { ...item, instrumentUid: "old-share" } : item);
    for (const mismatch of ["position", "asset", "currency", "kind"]) {
        const quoted: string[] = [];
        const source = { ...fake(operations), getInstrument: async (id: string) => ({ instrument: {
            uid: id, ticker: "TEST", positionUid: mismatch === "position" ? id : "same-position",
            assetUid: mismatch === "asset" ? id : "same-asset",
            instrumentType: mismatch === "kind" && id === "old-share" ? "etf" : "share",
            currency: mismatch === "currency" && id === "old-share" ? "USD" : "RUB",
        } }), getCandles: async (request: TBankCandlesRequest) => {quoted.push(request.instrumentId); return fake().getCandles(request);} };
        const result = await calculate(source);
        if (mismatch === "position") {
            // Distinct verified positions with the same ticker must be valued separately, not merged.
            assert.equal(result.status, "calculated");
            assert.deepEqual(quoted.sort(), ["old-share", "share"]);
        } else {assert.equal(result.status, "unavailable");}
    }
    const rawMismatch = await calculate({ ...fake(), getPortfolio: async () => ({ ...portfolio(), positions: [{
        ...portfolio().positions![0], positionUid: "raw-position",
    }] }), getInstrument: async (id: string) => ({ instrument: {
        uid: id, positionUid: "metadata-position", instrumentType: "share", currency: "RUB",
    } }) });
    assert.equal(rawMismatch.status, "unavailable");
    assert.match(rawMismatch.warnings[0], /Идентификатор позиции/);
});

test("raw asset identities cannot contradict metadata or disappear behind matching position UIDs", async () => {
    const operations = ledger().map((item) => item.id === "buy" ? { ...item, date: range.from, tradesInfo: undefined, instrumentUid: "old-share", assetUid: "old-asset" }
        : item.id === "sell" ? { ...item, assetUid: "new-asset" } : item);
    const result = await calculate({ ...fake(operations), getInstrument: async (id: string) => ({ instrument: {
        uid: id, positionUid: "same-position", instrumentType: "share", currency: "RUB",
    } }) });
    assert.equal(result.status, "unavailable");
    assert.match(result.warnings[0], /противоречивые метаданные/);
    const metadataMismatch = await calculate({ ...fake(operations), getInstrument: async (id: string) => ({ instrument: {
        uid: id, positionUid: "same-position", assetUid: "metadata-asset", instrumentType: "share", currency: "RUB",
    } }) });
    assert.equal(metadataMismatch.status, "unavailable");
    assert.match(metadataMismatch.warnings[0], /Идентификатор актива/);
});

test("a position UID known from the snapshot is preserved when ledger and metadata omit it", async () => {
    const result = await calculate({ ...fake(), getPortfolio: async () => ({ ...portfolio(), positions: [{
        ...portfolio().positions![0], positionUid: "same-position", assetUid: "same-asset",
    }] }) });
    assert.equal(result.status, "calculated");
    assert.equal(result.amount?.units, "47");
});

test("missing historical instrument and unsupported smart cash endpoint have safe specific reasons", async () => {
    const notFound = Object.assign(new Error("sensitive provider body"), { code: "TBANK_RESOURCE_NOT_FOUND" });
    const instrumentMissing = await calculate({ ...fake(), getInstrument: async () => {throw notFound;} });
    assert.match(instrumentMissing.warnings[0], /GetInstrumentBy: 404/);
    assert.doesNotMatch(instrumentMissing.warnings[0], /sensitive/);
    const smartMissing = await calculate({ ...fake(), getPositions: async () => {throw notFound;} }, range, [{ ...account, type: "smart" }]);
    assert.match(smartMissing.warnings[0], /GetPortfolio цифрового счёта/);
    assert.doesNotMatch(smartMissing.warnings[0], /sensitive/);
    assert.equal(smartMissing.amount, null);
});

const fallbackSource = (change: Record<string, string | undefined> = {}, code = "TBANK_RESOURCE_NOT_FOUND") => {
    const calls: string[] = [];
    const source = {
        ...fake(ledger().map((item) => item.id === "sell" ? {
            ...item, instrumentUid: "old-share", figi: "SHARE-FIGI", positionUid: "same-position", assetUid: "same-asset",
        } : item)),
        getInstrument: async (id: string) => {
            calls.push(id);
            if (id === "old-share") {throw Object.assign(new Error("provider body"), { code });}
            return { instrument: {
                uid: "share", figi: "SHARE-FIGI", positionUid: "same-position", assetUid: "same-asset",
                instrumentType: "share", currency: "RUB", ...(id === "SHARE-FIGI" ? change : {}),
            } };
        },
    };
    return { source, calls };
};

test("a 404 trading UID falls back to FIGI only after confirming the same position and asset", async () => {
    const { source, calls } = fallbackSource();
    const result = await calculate(source);
    assert.equal(result.status, "calculated");
    assert.equal(result.startValue?.units, "200");
    assert.equal(result.amount?.units, "47");
    assert.equal(calls.filter((id) => id === "old-share").length, 1);
    assert.equal(calls.filter((id) => id === "SHARE-FIGI").length, 1);
});

test("fully sold fallback positions reuse confirmed metadata but quote the resolved trading UID", async () => {
    const ids: string[] = [];
    const quoted: string[] = [];
    const source = {
        ...fake([
            operation("input", "INPUT", { at: "2026-09-01T10:00:00.000Z", payment: "200" }),
            { ...trade("buy", "BUY", { at: "2026-09-01T12:00:00.000Z", payment: "-200", quantity: "20" }),
                instrumentUid: "old-share", figi: "SHARE-FIGI", positionUid: "same-position" },
            { ...trade("sell", "SELL", { at: "2026-09-10T12:00:00.000Z", payment: "220", quantity: "20" }),
                instrumentUid: "old-share", figi: "SHARE-FIGI", positionUid: "same-position" },
        ]),
        getPortfolio: async () => ({ accountId: "a", positions: [], totalAmountPortfolio: money("220") }),
        getPositions: async () => ({ money: [money("220")] }),
        getInstrument: async (id: string) => {
            ids.push(id);
            if (id !== "SHARE-FIGI") {throw Object.assign(new Error("404"), { code: "TBANK_RESOURCE_NOT_FOUND" });}
            return { instrument: { uid: "resolved-share", figi: id, positionUid: "same-position", instrumentType: "share", currency: "RUB" } };
        },
        getCandles: async (request: TBankCandlesRequest) => {
            quoted.push(request.instrumentId);
            return fake().getCandles(request);
        },
    };
    const result = await calculate(source);
    assert.equal(result.status, "calculated");
    assert.equal(result.amount?.units, "20");
    assert.deepEqual(ids, ["old-share", "SHARE-FIGI"]);
    assert.deepEqual(quoted, ["resolved-share"]);
});

test("cached fallback metadata still rejects contradictory references on later operations", async () => {
    for (const conflict of [{ positionUid: "other" }, { assetUid: "other" }, { instrumentType: "etf" }]) {
        const { source } = fallbackSource();
        const operations = ledger().map((item) => item.id === "buy" || item.id === "sell" ? {
            ...item, instrumentUid: "old-share", figi: "SHARE-FIGI", positionUid: "same-position", assetUid: "same-asset",
            ...(item.id === "sell" ? conflict : {}),
        } : item);
        const result = await calculate({ ...source, getOperationsByCursor: async () => ({ items: operations, hasNext: false }) });
        assert.equal(result.status, "unavailable");
        assert.equal(result.amount, null);
    }
});

test("currency cash legs cannot bypass identity checks on cached FIGI fallback metadata", async () => {
    for (const conflict of [{ positionUid: "other" }, { assetUid: "other" }, { instrumentType: "share" }]) {
        const source = {
            ...fake([
                operation("input", "INPUT", { at: "2026-09-01T10:00:00.000Z", payment: "100" }),
                { ...trade("buy", "BUY", { at: range.from, payment: "-80", quantity: "1" }),
                    instrumentUid: "old-usd", figi: "USD-FIGI", positionUid: "usd-position", assetUid: "usd-asset", instrumentType: "currency" },
                { ...trade("sell", "SELL", { at: "2026-09-10T12:00:00.000Z", payment: "85", quantity: "1" }),
                    instrumentUid: "old-usd", figi: "USD-FIGI", positionUid: "usd-position", assetUid: "usd-asset", instrumentType: "currency", ...conflict },
            ]),
            getPortfolio: async () => ({ accountId: "a", positions: [], totalAmountPortfolio: money("105") }),
            getPositions: async () => ({ money: [money("105")] }),
            getInstrument: async (id: string) => {
                if (id === "old-usd") {throw Object.assign(new Error("404"), { code: "TBANK_RESOURCE_NOT_FOUND" });}
                return { instrument: { uid: "usd", figi: "USD-FIGI", positionUid: "usd-position", assetUid: "usd-asset", instrumentType: "currency", currency: "RUB" } };
            },
            getCurrencies: async () => ({ instruments: [{ uid: "usd", currency: "RUB", nominal: money("1", "USD") }] }),
        };
        const result = await calculate(source);
        assert.equal(result.status, "unavailable");
        assert.match(result.warnings[0], /не совпал/);
        assert.equal(result.amount, null);
    }
});

test("FIGI fallback refuses a reused FIGI, missing proof, conflicting asset, kind or quote currency", async () => {
    for (const change of [
        { positionUid: "different" }, { positionUid: undefined }, { assetUid: "different" }, { assetUid: undefined },
        { instrumentType: "etf" }, { figi: "different" }, { uid: undefined }, { currency: "USD" },
    ]) {
        const { source } = fallbackSource(change);
        const result = await calculate(source);
        assert.equal(result.status, "unavailable");
        assert.equal(result.amount, null);
    }
    const { source, calls } = fallbackSource();
    const noPosition = { ...source, getOperationsByCursor: async () => ({ items: ledger().map((item) => item.id === "sell"
        ? { ...item, instrumentUid: "old-share", figi: "SHARE-FIGI" } : item), hasNext: false }) };
    assert.equal((await calculate(noPosition)).status, "unavailable");
    assert.equal(calls.includes("SHARE-FIGI"), false);
});

test("authentication and transient failures never trigger a different instrument lookup", async () => {
    for (const code of ["TBANK_AUTH_FAILED", "TBANK_RATE_LIMITED", "TBANK_UNAVAILABLE"]) {
        const { source, calls } = fallbackSource({}, code);
        assert.equal((await calculate(source)).status, "unavailable");
        assert.equal(calls.includes("SHARE-FIGI"), false);
    }
});

const transferSource = (variant = "paired") => {
    const at = "2026-09-15T10:00:00.000Z";
    const outgoing = operation("out", "OUT_MULTI", { at, payment: "-30" });
    const incoming = operation("in", "INP_MULTI", { at, payment: "30" });
    const history: Record<string, RawOperation[]> = {
        a: [operation("input-a", "INPUT", { at: "2026-09-01T00:00:00.000Z", payment: "100" }), outgoing],
        b: [operation("input-b", "INPUT", { at: "2026-09-01T00:00:00.000Z", payment: "100" }), incoming],
    };
    if (variant === "unmatched") {history.b = [history.b[0], { ...incoming, date: "2026-09-15T10:00:01.000Z" }];}
    if (variant === "ambiguous") {history.b.push({ ...incoming, id: "another" });}
    if (variant === "securities") {history.a[1] = { ...outgoing, quantity: "1" };}
    return {
        ...fake(), getPortfolio: async (id: string) => ({ accountId: id, positions: [], totalAmountPortfolio: money(id === "a" ? "70" : "130") }),
        getPositions: async (id: string) => ({ accountId: id, money: [money(id === "a" ? "70" : "130")] }),
        getOperationsByCursor: async (request: TBankOperationsRequest) => ({ items: history[request.accountId], hasNext: false }),
    };
};

test("paired cash transfers keep cash movements but are not aggregate deposits, withdrawals or profit", async () => {
    const accounts = [account, { ...account, id: "b", name: "Счёт B" }];
    const result = await calculate(transferSource(), range, accounts);
    assert.equal(result.status, "calculated");
    assert.equal(result.startValue?.units, "200");
    assert.equal(result.endValue?.units, "200");
    assert.equal(result.amount?.units, "0");
    assert.equal(result.deposits?.units, "0");
    assert.equal(result.withdrawals?.units, "0");
    const single = await calculate(transferSource());
    assert.equal(single.status, "calculated");
    assert.equal(single.withdrawals?.units, "30");
    assert.equal(single.amount?.units, "0");
});

test("unmatched, ambiguous and non-cash transfers never publish a partial aggregate", async () => {
    for (const variant of ["unmatched", "ambiguous", "securities"]) {
        const result = await calculate(transferSource(variant), range, [account, { ...account, id: "b", name: "Счёт B" }]);
        assert.equal(result.status, "unavailable");
        assert.equal(result.amount, null);
        assert.match(result.warnings[0], /перевод/);
    }
});

test("unpaired transfers outside the requested period keep boundary balances but do not block matching", async () => {
    const before = "2026-09-02T10:00:00.000Z";
    const after = "2026-09-25T10:00:00.000Z";
    const history: Record<string, RawOperation[]> = {
        a: [operation("input-a", "INPUT", { at: "2026-09-01T00:00:00.000Z", payment: "100" }),
            operation("old", "INP_MULTI", { at: before, payment: "30" }),
            operation("later", "OUT_MULTI", { at: after, payment: "-10" })],
        b: [operation("input-b", "INPUT", { at: "2026-09-01T00:00:00.000Z", payment: "100" })],
    };
    const source = { ...transferSource(),
        getPortfolio: async (id: string) => ({ accountId: id, positions: [], totalAmountPortfolio: money(id === "a" ? "120" : "100") }),
        getPositions: async (id: string) => ({ accountId: id, money: [money(id === "a" ? "120" : "100")] }),
        getOperationsByCursor: async (request: TBankOperationsRequest) => ({ items: history[request.accountId], hasNext: false }),
    };
    const accounts = [account, { ...account, id: "b", name: "Счёт B" }];
    const request = { ...range, to: "2026-09-20T21:00:00.000Z" };
    const result = await calculate(source, request, accounts);
    assert.equal(result.status, "calculated");
    assert.equal(result.startValue?.units, "230");
    assert.equal(result.endValue?.units, "230");
    assert.equal(result.deposits?.units, "0");
    assert.equal(result.withdrawals?.units, "0");
    assert.equal(result.amount?.units, "0");
    for (const boundary of [before, after]) {
        const expanded = boundary === before ? { ...request, from: before } : { ...request, to: after };
        assert.equal((await calculate(source, expanded, accounts)).status, "unavailable");
    }
    const missingHistory = { ...source, getOperationsByCursor: async (request: TBankOperationsRequest) => ({
        items: history[request.accountId].filter((item) => item.id !== "old"), hasNext: false,
    }) };
    const missing = await calculate(missingHistory, { ...request, from: account.openedAt! }, accounts);
    assert.equal(missing.status, "unavailable");
    assert.match(missing.warnings[0], /Полная история/);
});

test("currency units come from Currencies, not the generic instrument without nominal", async () => {
    const source = {
        ...fake([
            operation("input", "INPUT", { at: "2026-09-01T10:00:00.000Z", payment: "100" }),
            { ...trade("fx", "BUY", { at: "2026-09-01T12:00:00.000Z", payment: "-80", quantity: "1" }), instrumentUid: "usd", instrumentType: "currency" },
        ]),
        getPortfolio: async () => ({ accountId: "a", totalAmountPortfolio: money("105"), positions: [{
            instrumentUid: "usd", instrumentType: "currency", ticker: "USDRUB", currentPrice: money("85"), quantity: quote("1"),
        }] }),
        getPositions: async () => ({ money: [money("20"), money("1", "USD")] }),
        getInstrument: async () => ({ instrument: { uid: "usd", instrumentType: "currency", currency: "RUB" } }),
        getCurrencies: async () => ({ instruments: [{ uid: "usd", currency: "RUB", nominal: money("1", "USD") }] }),
        getCandles: async (request: TBankCandlesRequest) => ({ candles: [{
            time: new Date(Date.parse(request.to) - 3_600_000).toISOString(), close: quote("81"), isComplete: true,
        }], priceCurrency: "RUB" }),
    };
    const result = await calculate(source);
    assert.equal(result.status, "calculated");
    assert.equal(result.startValue?.units, "101");
    assert.equal(result.amount?.units, "4");
    const withoutUid = await calculate({ ...source,
        getInstrument: async () => ({ instrument: { figi: "GOOD", instrumentType: "currency", currency: "RUB" } }),
        getCurrencies: async () => ({ instruments: [
            { figi: "OTHER", currency: "RUB", nominal: money("1", "EUR") },
            { uid: "usd", figi: "GOOD", currency: "RUB", nominal: money("1", "USD") },
        ] }),
    });
    assert.equal(withoutUid.status, "calculated");
    assert.equal(withoutUid.amount?.units, "4");
});
