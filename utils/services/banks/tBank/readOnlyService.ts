import {
    Account,
    AccountScopeData,
    AccountsData,
    AllocationItem,
    AnalyticsData,
    CandleItem,
    CandlesData,
    InstrumentKind,
    LastPriceItem,
    Money,
    Operation,
    OperationsData,
    OperationStatus,
    OperationType,
    PortfolioData,
    PortfolioPosition,
} from "../../../../contracts/readOnly";
import { ApiError } from "../../../../errors/apiError";
import { getTBankConfig } from "../../../../lib/constants/env";
import { z } from "zod";
import {
    AnalyticsRequest,
    CandlesRequest,
    OperationsRequest,
    PortfolioRequest,
} from "../../../../zodSchemas/readOnlyRequests";
import { TBankClient, TBankOperationsRequest } from "./client";
import {
    addMoney,
    decimalStringToNano,
    moneyFromNano,
    moneyFromQuotation,
    moneyToNano,
    multiplyMoney,
    nanoToDecimalString,
    normalizeMoney,
    quotationToNano,
    quotationToString,
    ratioPercent,
    zeroMoney,
} from "./money";
import { RawCandle, RawMoney, RawOperation, RawPortfolio, RawPortfolioPosition } from "./schemas";
import { PeriodIncomeService } from "./periodIncome";

const operationTypes: Record<OperationType, string[]> = {
    buy: ["OPERATION_TYPE_BUY", "OPERATION_TYPE_BUY_CARD", "OPERATION_TYPE_BUY_MARGIN", "OPERATION_TYPE_DELIVERY_BUY", "OPERATION_TYPE_PRIMARY_ORDER"],
    coupon: ["OPERATION_TYPE_COUPON"],
    deposit: ["OPERATION_TYPE_INPUT", "OPERATION_TYPE_INPUT_SECURITIES", "OPERATION_TYPE_INPUT_SWIFT", "OPERATION_TYPE_INPUT_ACQUIRING", "OPERATION_TYPE_INP_MULTI"],
    dividend: ["OPERATION_TYPE_DIVIDEND", "OPERATION_TYPE_DIVIDEND_TRANSFER", "OPERATION_TYPE_DIV_EXT"],
    fee: ["OPERATION_TYPE_SERVICE_FEE", "OPERATION_TYPE_MARGIN_FEE", "OPERATION_TYPE_BROKER_FEE", "OPERATION_TYPE_SUCCESS_FEE", "OPERATION_TYPE_TRACK_MFEE", "OPERATION_TYPE_TRACK_PFEE", "OPERATION_TYPE_CASH_FEE", "OPERATION_TYPE_OUT_FEE", "OPERATION_TYPE_OUT_STAMP_DUTY", "OPERATION_TYPE_OUTPUT_PENALTY", "OPERATION_TYPE_ADVICE_FEE", "OPERATION_TYPE_OTHER_FEE"],
    other: [],
    sell: ["OPERATION_TYPE_SELL", "OPERATION_TYPE_SELL_CARD", "OPERATION_TYPE_SELL_MARGIN", "OPERATION_TYPE_DELIVERY_SELL"],
    tax: ["OPERATION_TYPE_TAX", "OPERATION_TYPE_BOND_TAX", "OPERATION_TYPE_DIVIDEND_TAX", "OPERATION_TYPE_TAX_CORRECTION", "OPERATION_TYPE_BENEFIT_TAX", "OPERATION_TYPE_TAX_PROGRESSIVE", "OPERATION_TYPE_BOND_TAX_PROGRESSIVE", "OPERATION_TYPE_DIVIDEND_TAX_PROGRESSIVE", "OPERATION_TYPE_BENEFIT_TAX_PROGRESSIVE", "OPERATION_TYPE_TAX_CORRECTION_PROGRESSIVE", "OPERATION_TYPE_TAX_REPO_PROGRESSIVE", "OPERATION_TYPE_TAX_REPO", "OPERATION_TYPE_TAX_REPO_HOLD", "OPERATION_TYPE_TAX_REPO_REFUND", "OPERATION_TYPE_TAX_REPO_HOLD_PROGRESSIVE", "OPERATION_TYPE_TAX_REPO_REFUND_PROGRESSIVE", "OPERATION_TYPE_TAX_CORRECTION_COUPON"],
    withdraw: ["OPERATION_TYPE_OUTPUT", "OPERATION_TYPE_OUTPUT_SECURITIES", "OPERATION_TYPE_OUTPUT_SWIFT", "OPERATION_TYPE_OUTPUT_ACQUIRING", "OPERATION_TYPE_OUT_MULTI"],
};

const candleIntervals = {
    day: "CANDLE_INTERVAL_DAY",
    hour: "CANDLE_INTERVAL_HOUR",
    month: "CANDLE_INTERVAL_MONTH",
    week: "CANDLE_INTERVAL_WEEK",
} as const;

const candleLimits = { day: 2400, hour: 2400, month: 120, week: 300 } as const;
const AGGREGATE_CURSOR_PREFIX = "aggregate:";
const QUOTATION_FACTOR = 1_000_000_000n;

type AggregateAccountCursor = {
    cursor?: string;
    done: boolean;
    offset: number;
};

type AggregateCursor = {
    accounts: Record<string, AggregateAccountCursor>;
    version: 1;
};

type OperationCandidate = {
    accountId: string;
    item: Operation;
    stateAfter: AggregateAccountCursor;
};

const aggregateCursorSchema = z.object({
    accounts: z.record(z.string(), z.object({
        cursor: z.string().min(1).max(4096).optional(),
        done: z.boolean(),
        offset: z.number().int().min(0).max(1000),
    }).strict()),
    version: z.literal(1),
}).strict();

const mapAccountType = (value?: string): Account["type"] => {
    if (value === "ACCOUNT_TYPE_TINKOFF") {
        return "broker";
    }

    if (value === "ACCOUNT_TYPE_TINKOFF_IIS") {
        return "iis";
    }

    if (value === "ACCOUNT_TYPE_INVEST_BOX") {
        return "invest-box";
    }

    if (value === "ACCOUNT_TYPE_DFA") {
        return "smart";
    }

    return "unknown";
};

const mapAccountStatus = (value?: string): Account["status"] => {
    if (value === "ACCOUNT_STATUS_OPEN") {
        return "open";
    }

    if (value === "ACCOUNT_STATUS_CLOSED") {
        return "closed";
    }

    return "unknown";
};

const mapInstrumentKind = (value?: string): InstrumentKind => {
    const normalized = value?.toLowerCase();

    if (normalized === "share" || normalized === "shares") {
        return "share";
    }

    if (normalized === "bond" || normalized === "bonds") {
        return "bond";
    }

    if (normalized === "etf") {
        return "etf";
    }

    if (normalized === "currency" || normalized === "currencies") {
        return "currency";
    }

    if (normalized === "future" || normalized === "futures") {
        return "future";
    }

    return "other";
};

const mapOperationType = (value?: string): OperationType => {
    for (const [type, providerTypes] of Object.entries(operationTypes)) {
        if (providerTypes.includes(value ?? "")) {
            return type as OperationType;
        }
    }

    return "other";
};

const mapOperationStatus = (value?: string): OperationStatus => {
    if (value === "OPERATION_STATE_EXECUTED") {
        return "done";
    }

    if (value === "OPERATION_STATE_CANCELED") {
        return "cancelled";
    }

    if (value === "OPERATION_STATE_PROGRESS") {
        return "pending";
    }

    return "unknown";
};

const getOperationTypes = (types?: OperationType[]): string[] | undefined => {
    if (!types || types.includes("other")) {
        return undefined;
    }

    return [...new Set(types.flatMap((type) => operationTypes[type]))];
};

const mapOperation = (operation: RawOperation): Operation => {
    const currency = operation.payment?.currency || operation.price?.currency || "RUB";

    return {
        description: operation.description || operation.name || "Операция",
        figi: operation.figi || undefined,
        id: operation.id || `${operation.date ?? "unknown"}:${operation.type ?? "unknown"}`,
        instrumentName: operation.name || undefined,
        instrumentUid: operation.instrumentUid || undefined,
        occurredAt: operation.date || new Date(0).toISOString(),
        payment: normalizeMoney(operation.payment, currency),
        price: operation.price ? normalizeMoney(operation.price, currency) : undefined,
        providerState: operation.state,
        providerType: operation.type,
        quantity: operation.quantity,
        status: mapOperationStatus(operation.state),
        ticker: operation.ticker || undefined,
        type: mapOperationType(operation.type),
    };
};

const sumCash = (items: Money[], currency: string): Money => items
    .filter((item) => item.currency === currency)
    .reduce(addMoney, zeroMoney(currency));

const moneyPercent = (amount: Money, total: Money): number => ratioPercent(moneyToNano(amount), moneyToNano(total));

const portfolioYield = (portfolio: RawPortfolio, totalValue: Money): Money => {
    const yieldPercentNano = quotationToNano(portfolio.expectedYield);
    const denominator = (100n * 1_000_000_000n) + yieldPercentNano;

    if (denominator === 0n) {
        return zeroMoney(totalValue.currency);
    }

    return moneyFromNano(totalValue.currency, (moneyToNano(totalValue) * yieldPercentNano) / denominator);
};

const portfolioTotalValue = (portfolio: RawPortfolio): Money => {
    if (portfolio.totalAmountPortfolio) {
        return normalizeMoney(portfolio.totalAmountPortfolio, "RUB");
    }

    const components = [
        portfolio.totalAmountShares,
        portfolio.totalAmountBonds,
        portfolio.totalAmountEtf,
        portfolio.totalAmountCurrencies,
        portfolio.totalAmountFutures,
        portfolio.totalAmountOptions,
        portfolio.totalAmountSp,
        portfolio.totalAmountDfa,
    ].filter((item): item is RawMoney => Boolean(item));
    const currency = components.find((item) => item.currency)?.currency || "RUB";

    return components
        .map((item) => normalizeMoney(item, currency))
        .reduce(addMoney, zeroMoney(currency));
};

const getIncomeMonth = (date: string): string => new Date(date).toISOString().slice(0, 7);

const calculateVolatility = (values: bigint[], annualPeriods: number): number | null => {
    if (values.length < 3) {
        return null;
    }

    const returns = values.slice(1).map((value, index) => ratioPercent(value - values[index], values[index]) / 100);
    const average = returns.reduce((sum, value) => sum + value, 0) / returns.length;
    const variance = returns.reduce((sum, value) => sum + ((value - average) ** 2), 0) / returns.length;

    return Math.sqrt(variance * annualPeriods) * 100;
};

const calculateMaxDrawdown = (values: bigint[]): number | null => {
    if (values.length < 2) {
        return null;
    }

    let peak = values[0];
    let drawdown = 0;

    for (const value of values) {
        if (value > peak) {
            peak = value;
        }

        drawdown = Math.min(drawdown, ratioPercent(value - peak, peak));
    }

    return Math.abs(drawdown);
};

const scopeData = (accounts: Account[], aggregate: boolean): AccountScopeData => {
    const accountIds = accounts.map((account) => account.id);

    return aggregate
        ? { accountIds, scope: "all" }
        : { accountId: accounts[0].id, accountIds, scope: "account" };
};

const mergeMoneyByCurrency = (items: Money[]): Money[] => {
    const totals = new Map<string, bigint>();

    for (const item of items) {
        const currency = item.currency.toUpperCase();
        totals.set(currency, (totals.get(currency) ?? 0n) + moneyToNano(item));
    }

    return [...totals.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([currency, value]) => moneyFromNano(currency, value));
};

const mergePositions = (portfolios: PortfolioData[]): PortfolioPosition[] => {
    const groups = new Map<string, PortfolioPosition[]>();

    for (const position of portfolios.flatMap((portfolio) => portfolio.positions)) {
        const key = `${position.instrumentUid}:${position.value.currency.toUpperCase()}`;
        const group = groups.get(key) ?? [];
        group.push(position);
        groups.set(key, group);
    }

    return [...groups.values()].map((group) => {
        const first = group[0];
        const quantityNano = group.reduce(
            (sum, position) => sum + decimalStringToNano(position.quantity),
            0n,
        );
        const valueNano = group.reduce((sum, position) => sum + moneyToNano(position.value), 0n);
        const yieldNano = group.reduce((sum, position) => sum + moneyToNano(position.expectedYield), 0n);
        const costNano = valueNano - yieldNano;

        return {
            ...first,
            accountIds: [...new Set(group.flatMap((position) => position.accountIds))],
            averagePrice: quantityNano === 0n
                ? undefined
                : moneyFromNano(first.value.currency, (costNano * QUOTATION_FACTOR) / quantityNano),
            currentPrice: quantityNano === 0n
                ? first.currentPrice
                : moneyFromNano(first.value.currency, (valueNano * QUOTATION_FACTOR) / quantityNano),
            expectedYield: moneyFromNano(first.expectedYield.currency, yieldNano),
            expectedYieldPercent: ratioPercent(yieldNano, costNano),
            quantity: nanoToDecimalString(quantityNano),
            value: moneyFromNano(first.value.currency, valueNano),
        };
    });
};

const compareOperations = (left: OperationCandidate, right: OperationCandidate): number => {
    const byDate = Date.parse(right.item.occurredAt) - Date.parse(left.item.occurredAt);

    return byDate || left.item.id.localeCompare(right.item.id);
};

const encodeAggregateCursor = (cursor: AggregateCursor): string => {
    const encoded = `${AGGREGATE_CURSOR_PREFIX}${Buffer.from(JSON.stringify(cursor)).toString("base64url")}`;

    if (encoded.length > 4096) {
        throw new ApiError({
            code: "OPERATIONS_CURSOR_TOO_LARGE",
            message: "The aggregate operations cursor is too large",
            status: 422,
        });
    }

    return encoded;
};

const decodeAggregateCursor = (value: string | undefined, accountIds: string[]): AggregateCursor => {
    const initial = (): AggregateCursor => ({
        accounts: Object.fromEntries(accountIds.map((accountId) => [
            accountId,
            { done: false, offset: 0 },
        ])),
        version: 1,
    });

    if (!value) {
        return initial();
    }

    if (!value.startsWith(AGGREGATE_CURSOR_PREFIX)) {
        throw new ApiError({
            code: "OPERATIONS_CURSOR_INVALID",
            message: "The aggregate operations cursor is invalid",
            status: 400,
        });
    }

    try {
        const parsed = aggregateCursorSchema.parse(JSON.parse(
            Buffer.from(value.slice(AGGREGATE_CURSOR_PREFIX.length), "base64url").toString("utf8"),
        ));
        const cursorAccountIds = Object.keys(parsed.accounts).sort();
        const currentAccountIds = [...accountIds].sort();

        if (cursorAccountIds.join("\u0000") !== currentAccountIds.join("\u0000")) {
            throw new ApiError({
                code: "OPERATIONS_CURSOR_STALE",
                message: "The investment account set changed; restart pagination",
                status: 409,
            });
        }

        return parsed;
    } catch (error) {
        if (error instanceof ApiError) {
            throw error;
        }

        throw new ApiError({
            code: "OPERATIONS_CURSOR_INVALID",
            message: "The aggregate operations cursor is invalid",
            status: 400,
        });
    }
};

type InstrumentMetadata = {
    currency?: string;
    name?: string;
    ticker?: string;
};

export class TBankReadOnlyService {
    private readonly client: TBankClient;
    private readonly instrumentCache = new Map<string, Promise<InstrumentMetadata | undefined>>();

    constructor(client = new TBankClient(getTBankConfig())) {
        this.client = client;
    }

    private async getInstrument(instrumentUid: string): Promise<InstrumentMetadata | undefined> {
        const cached = this.instrumentCache.get(instrumentUid);

        if (cached) {
            return cached;
        }

        const request = this.client.getInstrument(instrumentUid)
            .then((response) => response.instrument)
            .catch(() => undefined);
        this.instrumentCache.set(instrumentUid, request);

        return request;
    }

    private async getAccount(accountId: string): Promise<Account> {
        const accounts = await this.getAccounts();
        const account = accounts.accounts.find((item) => item.id === accountId);

        if (!account) {
            throw new ApiError({ code: "ACCOUNT_NOT_FOUND", message: "Investment account was not found", status: 404 });
        }

        return account;
    }

    private async getAccountsForRequest(
        request: AnalyticsRequest | OperationsRequest | PortfolioRequest,
    ): Promise<{ accounts: Account[]; aggregate: boolean }> {
        if ("scope" in request) {
            const { accounts } = await this.getAccounts();
            const supportedAccounts = accounts.filter(
                (account) => account.status === "open"
                    && (account.type === "broker" || account.type === "iis" || account.type === "smart"),
            );

            if (supportedAccounts.length === 0) {
                throw new ApiError({
                    code: "SUPPORTED_ACCOUNTS_NOT_FOUND",
                    message: "No open investment accounts support aggregate data",
                    status: 404,
                });
            }

            return { accounts: supportedAccounts, aggregate: true };
        }

        return { accounts: [await this.getAccount(request.accountId)], aggregate: false };
    }

    async getAccounts(): Promise<AccountsData> {
        const response = await this.client.getAccounts();
        const accounts = (response.accounts ?? [])
            .filter((account) => Boolean(account.id) && account.accessLevel !== "ACCOUNT_ACCESS_LEVEL_NO_ACCESS")
            .map<Account>((account) => {
                const type = mapAccountType(account.type);

                return {
                    closedAt: account.closedDate || undefined,
                    id: account.id ?? "",
                    name: account.name || (type === "smart" ? "Смарт-счёт" : "Инвестиционный счёт"),
                    openedAt: account.openedDate || undefined,
                    providerStatus: account.status,
                    providerType: account.type,
                    status: mapAccountStatus(account.status),
                    type,
                };
            });

        return { accounts };
    }

    private async mapPosition(
        position: RawPortfolioPosition,
        accountId: string,
    ): Promise<PortfolioPosition | null> {
        const instrumentUid = position.instrumentUid || position.positionUid || position.figi;

        if (!instrumentUid || !position.currentPrice) {
            return null;
        }

        const metadata = await this.getInstrument(instrumentUid);
        const normalizedCurrentPrice = normalizeMoney(position.currentPrice);
        const isRubCashPosition = position.instrumentType === "currency"
            && position.ticker === "RUB000UTSTOM";
        const currentPrice = isRubCashPosition && moneyToNano(normalizedCurrentPrice) === 0n
            ? moneyFromNano("RUB", QUOTATION_FACTOR)
            : normalizedCurrentPrice;
        const value = multiplyMoney(currentPrice, position.quantity);
        const expectedYield = moneyFromQuotation(position.expectedYield, currentPrice.currency);
        const cost = moneyToNano(value) - moneyToNano(expectedYield);

        return {
            accountIds: [accountId],
            averagePrice: position.averagePositionPrice ? normalizeMoney(position.averagePositionPrice, currentPrice.currency) : undefined,
            currentPrice,
            expectedYield,
            expectedYieldPercent: ratioPercent(moneyToNano(expectedYield), cost),
            figi: position.figi || undefined,
            instrumentType: mapInstrumentKind(position.instrumentType),
            instrumentUid,
            name: metadata?.name || position.ticker || position.figi || "Инструмент",
            providerInstrumentType: position.instrumentType,
            quantity: quotationToString(position.quantity),
            ticker: position.ticker || metadata?.ticker || position.figi || "—",
            value,
        };
    }

    private getAllocation(portfolio: RawPortfolio, totalValue: Money): AllocationItem[] {
        const baseCurrency = totalValue.currency;
        const values: Array<[InstrumentKind, RawMoney | undefined]> = [
            ["share", portfolio.totalAmountShares],
            ["bond", portfolio.totalAmountBonds],
            ["etf", portfolio.totalAmountEtf],
            ["currency", portfolio.totalAmountCurrencies],
            ["future", portfolio.totalAmountFutures],
        ];
        const other = [portfolio.totalAmountOptions, portfolio.totalAmountSp, portfolio.totalAmountDfa]
            .filter((item): item is RawMoney => Boolean(item))
            .map((item) => normalizeMoney(item, baseCurrency))
            .reduce(addMoney, zeroMoney(baseCurrency));
        values.push(["other", other]);

        return values
            .map(([kind, rawValue]) => {
                const value = rawValue
                    ? normalizeMoney(rawValue as RawMoney, baseCurrency)
                    : zeroMoney(baseCurrency);

                return { kind, percent: moneyPercent(value, totalValue), value };
            })
            .filter((item) => moneyToNano(item.value) !== 0n);
    }

    private async getPortfolioForAccount(account: Account): Promise<PortfolioData> {
        if (account.type === "invest-box") {
            throw new ApiError({
                code: "PORTFOLIO_NOT_SUPPORTED",
                message: "T-Bank does not provide GetPortfolio for invest-box accounts",
                status: 422,
            });
        }

        const portfolioPromise = this.client.getPortfolio(account.id);
        const withdrawLimitsPromise = account.type === "smart"
            ? Promise.resolve({ blocked: [], blockedGuarantee: [], money: [] })
            : this.client.getWithdrawLimits(account.id);
        const [portfolio, withdrawLimits] = await Promise.all([portfolioPromise, withdrawLimitsPromise]);
        const totalValue = portfolioTotalValue(portfolio);
        const positions = (await Promise.all(
            (portfolio.positions ?? []).map((position) => this.mapPosition(position, account.id)),
        ))
            .filter((position): position is PortfolioPosition => Boolean(position));
        const availableCash = account.type === "smart"
            ? mergeMoneyByCurrency(
                positions
                    .filter((position) => position.instrumentType === "currency")
                    .map((position) => position.value),
            )
            : (withdrawLimits.money ?? []).map((item) => normalizeMoney(item));

        return {
            ...scopeData([account], false),
            allocation: this.getAllocation(portfolio, totalValue),
            asOf: new Date().toISOString(),
            availableCash,
            baseCurrency: totalValue.currency,
            blockedCash: [...(withdrawLimits.blocked ?? []), ...(withdrawLimits.blockedGuarantee ?? [])]
                .map((item) => normalizeMoney(item)),
            expectedYield: portfolioYield(portfolio, totalValue),
            expectedYieldPercent: Number(quotationToString(portfolio.expectedYield)),
            positions,
            totalValue,
        };
    }

    private mergePortfolios(accounts: Account[], portfolios: PortfolioData[]): PortfolioData {
        const baseCurrency = portfolios[0]?.baseCurrency ?? "RUB";

        if (portfolios.some((portfolio) => portfolio.baseCurrency !== baseCurrency)) {
            throw new ApiError({
                code: "PORTFOLIO_CURRENCY_MISMATCH",
                message: "Investment accounts use incompatible portfolio currencies",
                status: 502,
            });
        }

        const totalValueNano = portfolios.reduce(
            (sum, portfolio) => sum + moneyToNano(portfolio.totalValue),
            0n,
        );
        const expectedYieldNano = portfolios.reduce(
            (sum, portfolio) => sum + moneyToNano(portfolio.expectedYield),
            0n,
        );
        const totalValue = moneyFromNano(baseCurrency, totalValueNano);
        const expectedYield = moneyFromNano(baseCurrency, expectedYieldNano);
        const allocationTotals = new Map<InstrumentKind, bigint>();

        for (const item of portfolios.flatMap((portfolio) => portfolio.allocation)) {
            if (item.value.currency === baseCurrency) {
                allocationTotals.set(
                    item.kind,
                    (allocationTotals.get(item.kind) ?? 0n) + moneyToNano(item.value),
                );
            }
        }

        return {
            ...scopeData(accounts, true),
            allocation: [...allocationTotals.entries()].map(([kind, valueNano]) => ({
                kind,
                percent: ratioPercent(valueNano, totalValueNano),
                value: moneyFromNano(baseCurrency, valueNano),
            })),
            asOf: new Date().toISOString(),
            availableCash: mergeMoneyByCurrency(portfolios.flatMap((portfolio) => portfolio.availableCash)),
            baseCurrency,
            blockedCash: mergeMoneyByCurrency(portfolios.flatMap((portfolio) => portfolio.blockedCash)),
            expectedYield,
            expectedYieldPercent: ratioPercent(expectedYieldNano, totalValueNano - expectedYieldNano),
            positions: mergePositions(portfolios),
            totalValue,
        };
    }

    async getPortfolio(request: PortfolioRequest): Promise<PortfolioData> {
        const selection = await this.getAccountsForRequest(request);
        const portfolios = await Promise.all(
            selection.accounts.map((account) => this.getPortfolioForAccount(account)),
        );

        return selection.aggregate
            ? this.mergePortfolios(selection.accounts, portfolios)
            : portfolios[0];
    }

    private async getOperationsForAccount(
        account: Account,
        request: OperationsRequest,
    ): Promise<OperationsData> {
        const providerRequest: TBankOperationsRequest = {
            accountId: account.id,
            cursor: request.cursor,
            from: request.from,
            limit: request.limit,
            operationTypes: getOperationTypes(request.types),
            to: request.to,
        };
        const response = await this.client.getOperationsByCursor(providerRequest);
        let items = (response.items ?? []).map((item) => ({
            ...mapOperation(item),
            accountId: account.id,
        }));

        if (request.types) {
            items = items.filter((item) => request.types?.includes(item.type));
        }

        return {
            ...scopeData([account], false),
            hasNext: response.hasNext === true,
            items,
            nextCursor: response.hasNext && response.nextCursor ? response.nextCursor : null,
        };
    }

    private async getOperationCandidates(
        account: Account,
        initialState: AggregateAccountCursor,
        request: OperationsRequest,
    ): Promise<{ candidates: OperationCandidate[]; terminalState: AggregateAccountCursor }> {
        let state = { ...initialState };
        const candidates: OperationCandidate[] = [];

        for (let page = 0; page < 20 && candidates.length < request.limit && !state.done; page += 1) {
            const response = await this.client.getOperationsByCursor({
                accountId: account.id,
                cursor: state.cursor,
                from: request.from,
                limit: Math.min(request.limit + state.offset, 1000),
                operationTypes: getOperationTypes(request.types),
                to: request.to,
            });
            let items = (response.items ?? [])
                .map(mapOperation)
                .sort((left, right) => (
                    Date.parse(right.occurredAt) - Date.parse(left.occurredAt)
                    || left.id.localeCompare(right.id)
                ));

            if (request.types) {
                items = items.filter((item) => request.types?.includes(item.type));
            }

            if (state.offset > items.length) {
                throw new ApiError({
                    code: "OPERATIONS_CURSOR_STALE",
                    message: "The operations page changed; restart pagination",
                    status: 409,
                });
            }

            const pageItems = items.slice(state.offset);
            for (let index = 0; index < pageItems.length && candidates.length < request.limit; index += 1) {
                const item = pageItems[index];
                const absoluteIndex = state.offset + index;
                const hasMoreOnPage = absoluteIndex + 1 < items.length;
                const stateAfter: AggregateAccountCursor = hasMoreOnPage
                    ? { ...state, offset: absoluteIndex + 1 }
                    : response.hasNext === true && response.nextCursor
                        ? { cursor: response.nextCursor, done: false, offset: 0 }
                        : { done: true, offset: 0 };

                candidates.push({
                    accountId: account.id,
                    item: {
                        ...item,
                        accountId: account.id,
                        id: `${account.id}:${item.id}`,
                    },
                    stateAfter,
                });
            }

            if (candidates.length >= request.limit) {
                break;
            }

            if (pageItems.length === 0 || state.offset + pageItems.length >= items.length) {
                state = response.hasNext === true && response.nextCursor
                    ? { cursor: response.nextCursor, done: false, offset: 0 }
                    : { done: true, offset: 0 };
            }
        }

        return { candidates, terminalState: state };
    }

    private async getAggregateOperations(
        accounts: Account[],
        request: OperationsRequest,
    ): Promise<OperationsData> {
        const accountIds = accounts.map((account) => account.id);
        const cursor = decodeAggregateCursor(request.cursor, accountIds);
        const batches = await Promise.all(accounts.map((account) => this.getOperationCandidates(
            account,
            cursor.accounts[account.id],
            request,
        )));
        const selected = batches
            .flatMap((batch) => batch.candidates)
            .sort(compareOperations)
            .slice(0, request.limit);
        const consumedByAccount = new Map<string, number>();

        for (const candidate of selected) {
            consumedByAccount.set(
                candidate.accountId,
                (consumedByAccount.get(candidate.accountId) ?? 0) + 1,
            );
        }

        const nextAccounts = Object.fromEntries(accounts.map((account, index) => {
            const consumed = consumedByAccount.get(account.id) ?? 0;
            const batch = batches[index];
            const nextState = consumed > 0
                ? batch.candidates[consumed - 1].stateAfter
                : batch.candidates.length === 0
                    ? batch.terminalState
                    : cursor.accounts[account.id];

            return [account.id, nextState];
        }));
        const hasNext = accounts.some((account, index) => {
            const consumed = consumedByAccount.get(account.id) ?? 0;
            const batch = batches[index];
            const state = nextAccounts[account.id];

            return consumed < batch.candidates.length || !state.done;
        });

        return {
            ...scopeData(accounts, true),
            hasNext,
            items: selected.map((candidate) => candidate.item),
            nextCursor: hasNext
                ? encodeAggregateCursor({ accounts: nextAccounts, version: 1 })
                : null,
        };
    }

    async getOperations(request: OperationsRequest): Promise<OperationsData> {
        const selection = await this.getAccountsForRequest(request);

        return selection.aggregate
            ? this.getAggregateOperations(selection.accounts, request)
            : this.getOperationsForAccount(selection.accounts[0], request);
    }

    private async getAllIncomeOperationsForAccount(
        accountId: string,
        request: AnalyticsRequest,
    ): Promise<Operation[]> {
        const items: Operation[] = [];
        let cursor: string | undefined;

        for (let page = 0; page < 20; page += 1) {
            const response = await this.client.getOperationsByCursor({
                accountId,
                cursor,
                from: request.from,
                limit: 1000,
                operationTypes: [...operationTypes.dividend, ...operationTypes.coupon],
                state: "OPERATION_STATE_EXECUTED",
                to: request.to,
            });
            items.push(...(response.items ?? [])
                .map((item) => ({ ...mapOperation(item), accountId }))
                .filter((item) => item.status === "done"));

            if (response.hasNext !== true || !response.nextCursor) {
                return items;
            }

            cursor = response.nextCursor;
        }

        throw new ApiError({
            code: "ANALYTICS_RANGE_TOO_LARGE",
            message: "The analytics period contains too many income operations; use a narrower range",
            status: 422,
        });
    }

    private getIncome(items: Operation[], currency: string) {
        const periods = new Map<string, { coupons: Money; dividends: Money }>();

        for (const operation of items) {
            if (operation.payment.currency !== currency) {
                continue;
            }

            const period = getIncomeMonth(operation.occurredAt);
            const current = periods.get(period) ?? { coupons: zeroMoney(currency), dividends: zeroMoney(currency) };

            if (operation.type === "coupon") {
                current.coupons = addMoney(current.coupons, operation.payment);
            } else if (operation.type === "dividend") {
                current.dividends = addMoney(current.dividends, operation.payment);
            }

            periods.set(period, current);
        }

        return [...periods.entries()]
            .sort(([left], [right]) => left.localeCompare(right))
            .map(([period, value]) => ({ period, ...value }));
    }

    private async getPerformance(portfolio: PortfolioData, request: AnalyticsRequest) {
        const to = request.to ?? new Date().toISOString();
        const from = request.from ?? new Date(Date.parse(to) - (365 * 24 * 60 * 60 * 1000)).toISOString();
        const eligible = portfolio.positions
            .filter((position) => ["share", "etf", "currency"].includes(position.instrumentType))
            .filter((position) => position.currentPrice.currency === portfolio.baseCurrency)
            .sort((left, right) => moneyToNano(right.value) > moneyToNano(left.value) ? 1 : -1)
            .slice(0, 20);
        const series = await Promise.all(eligible.map(async (position) => {
            try {
                if (request.period === "all") {
                    // Monthly windows stay well below the provider's 120-candle cap; no silent truncation.
                    const candles: RawCandle[] = [];
                    let start = Date.parse(from);
                    const end = Date.parse(to);
                    for (let window = 0; start < end; window++) {
                        if (window >= 20) {throw new Error("All-time chart exceeds the supported history window count");}
                        const stop = Math.min(start + 5 * 365 * 86_400_000, end);
                        const response = await this.client.getCandles({ from: new Date(start).toISOString(), to: new Date(stop).toISOString(),
                            instrumentId: position.instrumentUid, interval: "CANDLE_INTERVAL_MONTH", limit: candleLimits.month });
                        candles.push(...(response.candles ?? []).filter((candle) => candle.time
                            && Date.parse(candle.time) >= Date.parse(from) && Date.parse(candle.time) <= end));
                        start = stop;
                    }
                    return { candles, position, warning: undefined as string | undefined };
                }
                const response = await this.client.getCandles({
                    from,
                    instrumentId: position.instrumentUid,
                    interval: candleIntervals[request.interval],
                    limit: candleLimits[request.interval],
                    to,
                });

                return { candles: response.candles ?? [], position, warning: undefined as string | undefined };
            } catch {
                return { candles: [] as RawCandle[], position, warning: request.period === "all"
                    ? `Не удалось загрузить полную историю ${position.ticker || position.instrumentUid}. Ряд исключён из графика целиком; обновите данные для повторной загрузки.`
                    : undefined };
            }
        }));
        const warnings = series.flatMap((item) => item.warning ? [item.warning] : []);
        const coveredSeries = series
            .filter((item) => item.candles.length > 0)
            .map((item) => ({
                ...item,
                candlesByTime: new Map(item.candles
                    .filter((candle) => Boolean(candle.time))
                    .map((candle) => [candle.time ?? "", candle])),
            }));
        const coveredValueNano = coveredSeries.reduce(
            (sum, item) => sum + moneyToNano(item.position.value),
            0n,
        );
        const cashNano = moneyToNano(sumCash(portfolio.availableCash, portfolio.baseCurrency));
        const coveragePercent = ratioPercent(coveredValueNano + cashNano, moneyToNano(portfolio.totalValue));
        const timestamps = [...new Set(coveredSeries.flatMap((item) => [...item.candlesByTime.keys()]))]
            .sort();
        const latestByInstrument = new Map<string, RawCandle>();
        const values: Array<{ at: string; valueNano: bigint }> = [];

        for (const at of timestamps) {
            for (const item of coveredSeries) {
                const candle = item.candlesByTime.get(at);

                if (candle) {
                    latestByInstrument.set(item.position.instrumentUid, candle);
                }
            }

            let valueNano = cashNano;

            for (const item of coveredSeries) {
                const candle = latestByInstrument.get(item.position.instrumentUid);

                if (candle?.close) {
                    const close = moneyFromQuotation(candle.close, portfolio.baseCurrency);
                    const quantityNano = decimalStringToNano(item.position.quantity);
                    valueNano += (moneyToNano(close) * quantityNano) / 1_000_000_000n;
                }
            }

            values.push({ at, valueNano });
        }

        if (values.length === 0) {
            return {
                coveragePercent,
                performance: [],
                values: [] as bigint[],
                warnings,
            };
        }

        const firstValue = values[0].valueNano;
        const performance = values.map(({ at, valueNano }) => ({
            absoluteReturn: moneyFromNano(portfolio.baseCurrency, valueNano - firstValue),
            at,
            returnPercent: ratioPercent(valueNano - firstValue, firstValue),
            value: moneyFromNano(portfolio.baseCurrency, valueNano),
        }));

        return { coveragePercent, performance, values: values.map((item) => item.valueNano), warnings };
    }

    async getAnalytics(request: AnalyticsRequest): Promise<AnalyticsData> {
        const anchor = Date.now();
        const to = request.to ?? new Date(anchor).toISOString();
        const selection = await this.getAccountsForRequest(request);
        let from = request.from ?? new Date(Date.parse(to) - (365 * 24 * 60 * 60 * 1000)).toISOString();
        if (request.period === "all") {
            const opened = selection.accounts.map((account) => Date.parse(account.openedAt ?? ""));
            if (opened.some((date) => !Number.isFinite(date) || date >= Date.parse(to))) {
                throw new ApiError({ code: "ACCOUNT_OPENING_DATE_UNAVAILABLE", status: 422,
                    message: "All-time analytics requires a valid opening date before the period end for every selected account" });
            }
            from = new Date(Math.min(...opened)).toISOString();
        }
        const effectiveRequest: AnalyticsRequest = {
            ...request,
            from,
            interval: request.period === "all" ? "month" : request.interval,
            to,
        };
        const [portfolio, incomeByAccount, periodIncome] = await Promise.all([
            this.getPortfolio("scope" in request ? { scope: "all" } : { accountId: request.accountId }),
            Promise.all(selection.accounts.map((account) => (
                this.getAllIncomeOperationsForAccount(account.id, effectiveRequest)
            ))),
            new PeriodIncomeService(this.client).calculate(selection.accounts, { from: effectiveRequest.from!, to }, anchor),
        ]);
        const incomeOperations = incomeByAccount.flat();
        const performance = await this.getPerformance(portfolio, effectiveRequest);
        const contributionMap = new Map<InstrumentKind, Money>();

        for (const position of portfolio.positions) {
            if (position.expectedYield.currency !== portfolio.baseCurrency) {
                continue;
            }

            const current = contributionMap.get(position.instrumentType) ?? zeroMoney(portfolio.baseCurrency);
            contributionMap.set(position.instrumentType, addMoney(current, position.expectedYield));
        }

        const contributionTotal = [...contributionMap.values()]
            .reduce((sum, item) => sum + (moneyToNano(item) < 0n ? -moneyToNano(item) : moneyToNano(item)), 0n);
        const contribution = [...contributionMap.entries()].map(([kind, amount]) => ({
            amount,
            kind,
            percent: ratioPercent(moneyToNano(amount) < 0n ? -moneyToNano(amount) : moneyToNano(amount), contributionTotal),
        }));
        const largestPositionNano = portfolio.positions
            .filter((position) => position.value.currency === portfolio.baseCurrency)
            .reduce((largest, position) => moneyToNano(position.value) > largest ? moneyToNano(position.value) : largest, 0n);
        const concentration = portfolio.allocation.reduce((sum, item) => sum + ((item.percent / 100) ** 2), 0);
        const annualPeriods = effectiveRequest.interval === "day" ? 252 : effectiveRequest.interval === "week" ? 52 : 12;
        const warnings = [
            ...performance.warnings,
            "Performance is an estimate based on current eligible holdings and historical candles; it is not the historical account value.",
            "Bonds, futures, options, unsupported currencies, and instruments without candles are excluded from performance.",
            "Income totals include only operations denominated in the portfolio base currency.",
        ];

        return {
            ...scopeData(selection.accounts, selection.aggregate),
            asOf: new Date().toISOString(),
            baseCurrency: portfolio.baseCurrency,
            contribution,
            income: this.getIncome(incomeOperations, portfolio.baseCurrency),
            periodIncome,
            performance: performance.performance,
            quality: {
                coveragePercent: performance.coveragePercent,
                estimated: performance.performance.length > 0,
                methodology: performance.performance.length > 0 ? "current-holdings-backcast" : "unavailable",
                warnings,
            },
            risk: {
                diversificationScore: portfolio.allocation.length > 1 ? (1 - concentration) * 100 : null,
                largestPositionPercent: moneyToNano(portfolio.totalValue) === 0n
                    ? null
                    : ratioPercent(largestPositionNano, moneyToNano(portfolio.totalValue)),
                maxDrawdownPercent: calculateMaxDrawdown(performance.values),
                volatilityPercent: calculateVolatility(performance.values, annualPeriods),
            },
        };
    }

    async getLastPrices(instrumentIds: string[]): Promise<LastPriceItem[]> {
        const response = await this.client.getLastPrices(instrumentIds);

        return Promise.all((response.lastPrices ?? []).filter((item) => item.price && item.time).map(async (item) => {
            const metadata = item.instrumentUid ? await this.getInstrument(item.instrumentUid) : undefined;

            return {
                at: item.time ?? new Date(0).toISOString(),
                figi: item.figi || "",
                instrumentUid: item.instrumentUid || undefined,
                price: moneyFromQuotation(item.price, metadata?.currency || "UNKNOWN"),
                ticker: item.ticker || metadata?.ticker || undefined,
            };
        }));
    }

    async getCandles(request: CandlesRequest): Promise<CandlesData> {
        const [response, metadata] = await Promise.all([
            this.client.getCandles({
                from: request.from,
                instrumentId: request.instrumentId,
                interval: candleIntervals[request.interval],
                limit: candleLimits[request.interval],
                to: request.to,
            }),
            this.getInstrument(request.instrumentId),
        ]);
        const currency = response.priceCurrency || metadata?.currency || "UNKNOWN";
        const candles: CandleItem[] = (response.candles ?? [])
            .filter((item) => item.time && item.open && item.high && item.low && item.close)
            .map((item) => ({
                at: item.time ?? new Date(0).toISOString(),
                close: moneyFromQuotation(item.close, currency),
                high: moneyFromQuotation(item.high, currency),
                isComplete: item.isComplete === true,
                low: moneyFromQuotation(item.low, currency),
                open: moneyFromQuotation(item.open, currency),
                volume: item.volume ?? "0",
            }));

        return { candles, instrumentId: request.instrumentId, interval: request.interval };
    }

    async getLegacyOperations(request: OperationsRequest) {
        if ("scope" in request) {
            throw new ApiError({
                code: "INVALID_REQUEST",
                message: "Legacy operations require a specific accountId",
                status: 400,
            });
        }

        await this.getAccount(request.accountId);
        const response = await this.client.getOperationsByCursor({
            accountId: request.accountId,
            cursor: request.cursor,
            from: request.from,
            limit: request.limit,
            operationTypes: getOperationTypes(request.types),
            to: request.to,
        });

        return { accountId: request.accountId, bankName: "t-bank", operations: response.items ?? [] };
    }
}
