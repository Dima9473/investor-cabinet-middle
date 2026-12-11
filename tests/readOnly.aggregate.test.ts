import assert from "node:assert/strict";
import test from "node:test";

import { TBankClient, TBankOperationsRequest } from "../utils/services/banks/tBank/client";
import { TBankReadOnlyService } from "../utils/services/banks/tBank/readOnlyService";

const rawMoney = (units: string, currency = "RUB") => ({ currency, nano: 0, units });
const rawQuotation = (units: string) => ({ nano: 0, units });

const accounts = [
    {
        accessLevel: "ACCOUNT_ACCESS_LEVEL_FULL_ACCESS",
        id: "account-a",
        name: "Счёт A",
        status: "ACCOUNT_STATUS_OPEN",
        type: "ACCOUNT_TYPE_TINKOFF",
    },
    {
        accessLevel: "ACCOUNT_ACCESS_LEVEL_FULL_ACCESS",
        id: "account-b",
        name: "Счёт B",
        status: "ACCOUNT_STATUS_OPEN",
        type: "ACCOUNT_TYPE_TINKOFF_IIS",
    },
];

test("aggregate portfolio sums accounts and merges duplicate positions", async () => {
    const client = {
        getAccounts: async () => ({ accounts }),
        getInstrument: async () => ({ instrument: { name: "Акция", ticker: "TEST" } }),
        getPortfolio: async (accountId: string) => {
            const multiplier = accountId === "account-a" ? 1 : 2;

            return {
                accountId,
                expectedYield: rawQuotation("10"),
                positions: [{
                    currentPrice: rawMoney("50"),
                    expectedYield: rawQuotation(String(10 * multiplier)),
                    instrumentType: "share",
                    instrumentUid: "instrument-1",
                    quantity: rawQuotation(String(multiplier)),
                    ticker: "TEST",
                }],
                totalAmountPortfolio: rawMoney(String(100 * multiplier)),
                totalAmountShares: rawMoney(String(100 * multiplier)),
            };
        },
        getWithdrawLimits: async (accountId: string) => ({
            blocked: [],
            blockedGuarantee: [],
            money: [rawMoney(accountId === "account-a" ? "10" : "20")],
        }),
    } as unknown as TBankClient;
    const service = new TBankReadOnlyService(client);

    const portfolio = await service.getPortfolio({ scope: "all" });

    assert.equal(portfolio.scope, "all");
    assert.deepEqual(portfolio.accountIds, ["account-a", "account-b"]);
    assert.equal(portfolio.totalValue.units, "300");
    assert.equal(portfolio.availableCash[0].units, "30");
    assert.equal(portfolio.positions.length, 1);
    assert.equal(portfolio.positions[0].quantity, "3");
    assert.equal(portfolio.positions[0].currentPrice.units, "50");
    assert.equal(portfolio.positions[0].value.units, "150");
    assert.equal(portfolio.positions[0].expectedYield.units, "30");
    assert.deepEqual(portfolio.positions[0].accountIds, ["account-a", "account-b"]);
});

test("smart accounts are normalized and included without withdraw limits", async () => {
    let withdrawLimitsRequested = false;
    const client = {
        getAccounts: async () => ({
            accounts: [{
                accessLevel: "ACCOUNT_ACCESS_LEVEL_FULL_ACCESS",
                id: "smart-account",
                name: "",
                status: "ACCOUNT_STATUS_OPEN",
                type: "ACCOUNT_TYPE_DFA",
            }],
        }),
        getPortfolio: async (accountId: string) => ({
            accountId,
            expectedYield: rawQuotation("0"),
            totalAmountDfa: rawMoney("125"),
        }),
        getWithdrawLimits: async () => {
            withdrawLimitsRequested = true;
            return { blocked: [], blockedGuarantee: [], money: [] };
        },
    } as unknown as TBankClient;
    const service = new TBankReadOnlyService(client);

    const accountData = await service.getAccounts();
    const portfolio = await service.getPortfolio({ scope: "all" });

    assert.equal(accountData.accounts[0].type, "smart");
    assert.equal(accountData.accounts[0].name, "Смарт-счёт");
    assert.deepEqual(portfolio.accountIds, ["smart-account"]);
    assert.equal(portfolio.totalValue.units, "125");
    assert.equal(portfolio.allocation[0].kind, "other");
    assert.equal(withdrawLimitsRequested, false);
});

test("aggregate portfolio values rubles from a smart account at one ruble", async () => {
    const client = {
        getAccounts: async () => ({
            accounts: [
                accounts[0],
                {
                    accessLevel: "ACCOUNT_ACCESS_LEVEL_FULL_ACCESS",
                    id: "smart-account",
                    name: "Цифровой счет",
                    status: "ACCOUNT_STATUS_OPEN",
                    type: "ACCOUNT_TYPE_DFA",
                },
            ],
        }),
        getInstrument: async () => ({ instrument: { name: "Российский рубль", ticker: "RUB000UTSTOM" } }),
        getPortfolio: async (accountId: string) => ({
            accountId,
            expectedYield: rawQuotation("0"),
            positions: [{
                currentPrice: accountId === "smart-account"
                    ? rawMoney("0", "")
                    : rawMoney("1"),
                expectedYield: rawQuotation("0"),
                instrumentType: "currency",
                instrumentUid: "rub-position",
                quantity: accountId === "smart-account"
                    ? { nano: 370_000_000, units: "812" }
                    : { nano: 700_000_000, units: "841" },
                ticker: "RUB000UTSTOM",
            }],
            totalAmountCurrencies: rawMoney(accountId === "smart-account" ? "0" : "841"),
            totalAmountDfa: accountId === "smart-account" ? rawMoney("100") : undefined,
            totalAmountPortfolio: accountId === "smart-account" ? undefined : rawMoney("841"),
        }),
        getWithdrawLimits: async () => ({
            blocked: [],
            blockedGuarantee: [],
            money: [{ currency: "RUB", nano: 700_000_000, units: "841" }],
        }),
    } as unknown as TBankClient;
    const service = new TBankReadOnlyService(client);

    const portfolio = await service.getPortfolio({ scope: "all" });
    const rubles = portfolio.positions[0];

    assert.equal(rubles.quantity, "1654.07");
    assert.equal(rubles.currentPrice.currency, "RUB");
    assert.equal(rubles.currentPrice.units, "1");
    assert.equal(rubles.currentPrice.nano, 0);
    assert.equal(rubles.value.units, "1654");
    assert.equal(rubles.value.nano, 70_000_000);
    assert.deepEqual(rubles.accountIds, ["account-a", "smart-account"]);
    assert.equal(portfolio.availableCash[0].currency, "RUB");
    assert.equal(portfolio.availableCash[0].units, "1654");
    assert.equal(portfolio.availableCash[0].nano, 70_000_000);
});

test("aggregate operations cursor paginates globally without duplicates", async () => {
    const operationDates: Record<string, string[]> = {
        "account-a": [
            "2026-09-06T12:00:00.000Z",
            "2026-09-04T12:00:00.000Z",
            "2026-09-02T12:00:00.000Z",
        ],
        "account-b": [
            "2026-09-05T12:00:00.000Z",
            "2026-09-03T12:00:00.000Z",
            "2026-09-01T12:00:00.000Z",
        ],
    };
    const client = {
        getAccounts: async () => ({ accounts }),
        getOperationsByCursor: async (request: TBankOperationsRequest) => {
            const source = operationDates[request.accountId];
            const offset = request.cursor ? Number(request.cursor) : 0;
            const limit = request.limit ?? 100;
            const dates = source.slice(offset, offset + limit);
            const nextOffset = offset + dates.length;

            return {
                hasNext: nextOffset < source.length,
                items: dates.map((date, index) => ({
                    date,
                    description: "Операция",
                    id: `${offset + index + 1}`,
                    payment: rawMoney("1"),
                    state: "OPERATION_STATE_EXECUTED",
                    type: "OPERATION_TYPE_DIVIDEND",
                })),
                nextCursor: nextOffset < source.length ? String(nextOffset) : undefined,
            };
        },
    } as unknown as TBankClient;
    const service = new TBankReadOnlyService(client);

    const first = await service.getOperations({ limit: 3, scope: "all" });
    const second = await service.getOperations({
        cursor: first.nextCursor ?? undefined,
        limit: 3,
        scope: "all",
    });
    const dates = [...first.items, ...second.items].map((item) => item.occurredAt);

    assert.equal(first.hasNext, true);
    assert.equal(second.hasNext, false);
    assert.deepEqual(dates, [
        "2026-09-06T12:00:00.000Z",
        "2026-09-05T12:00:00.000Z",
        "2026-09-04T12:00:00.000Z",
        "2026-09-03T12:00:00.000Z",
        "2026-09-02T12:00:00.000Z",
        "2026-09-01T12:00:00.000Z",
    ]);
    assert.equal(new Set([...first.items, ...second.items].map((item) => item.id)).size, 6);
});
