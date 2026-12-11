import { Account, Money, PeriodIncome } from "../../../../contracts/readOnly";
import { TBankClient } from "./client";
import { FundNavResponse, publishedFundPrice } from "./fundNav";
import { moneyFromNano, quotationToNano } from "./money";
import { RawInstrument, RawMoney, RawOperation, RawPortfolio, RawQuotation } from "./schemas";

const NANO = 1_000_000_000n;
const DAY = 86_400_000;
const CENT = 10_000_000n;
const abs = (value: bigint) => value < 0n ? -value : value;
const moscowDay = (at: number) => new Date(at + 3 * 3_600_000).toISOString().slice(0, 10);
const timestamp = (value?: string) => {
    if (!value || !Number.isFinite(Date.parse(value))) {
        throw new Error("В истории отсутствует корректная дата операции.");
    }
    return Date.parse(value);
};
const requiredNano = (value?: RawQuotation): bigint => {
    if (!value || (value.units === undefined && value.nano === undefined)) {
        throw new Error("В ответе API отсутствует необходимая сумма или количество.");
    }
    return quotationToNano(value);
};
const currencyOf = (value?: RawMoney): string => {
    if (!value?.currency) {
        throw new Error("В ответе API отсутствует валюта суммы.");
    }
    return value.currency.toUpperCase();
};
class MissingHistoricalQuote extends Error {}
class InvalidHistoricalQuote extends Error {}

const purchases = new Set(["OPERATION_TYPE_BUY", "OPERATION_TYPE_BUY_MARGIN"]);
const sales = new Set(["OPERATION_TYPE_SELL", "OPERATION_TYPE_SELL_MARGIN", "OPERATION_TYPE_BOND_REPAYMENT_FULL"]);
const inputs = new Set(["OPERATION_TYPE_INPUT", "OPERATION_TYPE_INPUT_SWIFT", "OPERATION_TYPE_INPUT_ACQUIRING"]);
const outputs = new Set(["OPERATION_TYPE_OUTPUT", "OPERATION_TYPE_OUTPUT_SWIFT", "OPERATION_TYPE_OUTPUT_ACQUIRING"]);
const transferInputs = new Set(["OPERATION_TYPE_INP_MULTI"]);
const transferOutputs = new Set(["OPERATION_TYPE_OUT_MULTI"]);
const securityTransfer = "OPERATION_TYPE_TRANS_BS_BS";
const dividendTransfer = "OPERATION_TYPE_DIVIDEND_TRANSFER";
const cashTypes = new Set([
    ...inputs, ...outputs, ...transferInputs, ...transferOutputs, dividendTransfer, "OPERATION_TYPE_DIVIDEND", "OPERATION_TYPE_COUPON", "OPERATION_TYPE_BOND_REPAYMENT",
    "OPERATION_TYPE_BOND_TAX", "OPERATION_TYPE_TAX", "OPERATION_TYPE_DIVIDEND_TAX", "OPERATION_TYPE_TAX_CORRECTION",
    "OPERATION_TYPE_SERVICE_FEE", "OPERATION_TYPE_BENEFIT_TAX", "OPERATION_TYPE_MARGIN_FEE", "OPERATION_TYPE_BROKER_FEE",
    "OPERATION_TYPE_SUCCESS_FEE", "OPERATION_TYPE_TRACK_MFEE", "OPERATION_TYPE_TRACK_PFEE", "OPERATION_TYPE_TAX_PROGRESSIVE",
    "OPERATION_TYPE_BOND_TAX_PROGRESSIVE", "OPERATION_TYPE_DIVIDEND_TAX_PROGRESSIVE", "OPERATION_TYPE_BENEFIT_TAX_PROGRESSIVE",
    "OPERATION_TYPE_TAX_CORRECTION_PROGRESSIVE", "OPERATION_TYPE_TAX_CORRECTION_COUPON", "OPERATION_TYPE_CASH_FEE",
    "OPERATION_TYPE_OUT_FEE", "OPERATION_TYPE_OUT_STAMP_DUTY", "OPERATION_TYPE_OUTPUT_PENALTY", "OPERATION_TYPE_ADVICE_FEE",
    "OPERATION_TYPE_OTHER_FEE", "OPERATION_TYPE_OVER_INCOME", "OPERATION_TYPE_OVER_COM",
]);

type State = { cash: Map<string, bigint>; holdings: Map<string, bigint>; instruments: Map<string, string[]> };
type Event = { at: number; cash: Map<string, bigint>; holding?: { id: string; delta: bigint; instrumentId: string }; flow: bigint };
type Boundaries = { from: number; to: number; anchor: number };
type InstrumentReference = { figi?: string; positionUid?: string; assetUid?: string; instrumentType?: string };
const kindMatches = (reference: InstrumentReference, instrument: RawInstrument): boolean =>
    !reference.instrumentType || reference.instrumentType === instrument.instrumentType
    || (reference.instrumentType === "dfa" && instrument.instrumentType === "debt_dfa"
        && !!reference.positionUid && reference.positionUid === instrument.positionUid);
const add = (map: Map<string, bigint>, key: string, value: bigint) => map.set(key, (map.get(key) ?? 0n) + value);
const clone = (state: State): State => ({ cash: new Map(state.cash), holdings: new Map(state.holdings),
    instruments: new Map([...state.instruments].map(([id, aliases]) => [id, [...aliases]])) });
const rewind = (state: State, event: Event) => {
    for (const [currency, delta] of event.cash) {add(state.cash, currency, -delta);}
    if (event.holding) {
        add(state.holdings, event.holding.id, -event.holding.delta);
        const aliases = state.instruments.get(event.holding.id) ?? [];
        if (!aliases.includes(event.holding.instrumentId)) {aliases.push(event.holding.instrumentId);}
        state.instruments.set(event.holding.id, aliases);
    }
};

export const unavailablePeriodIncome = (range: { from: string; to: string }, warnings: string[]): PeriodIncome => ({
    ...range, amount: null, deposits: null, endValue: null, estimated: true, methodology: "operations-reconstruction",
    returnPercent: null, startValue: null, status: "unavailable", warnings, withdrawals: null,
});

// Request-local caches never retain an account ledger or token beyond the request.
export class PeriodIncomeService {
    private readonly instruments = new Map<string, Promise<RawInstrument>>();
    private readonly prices = new Map<string, Promise<bigint>>();
    private readonly ledgers = new Map<string, Promise<RawOperation[]>>();
    private readonly identities = new Map<string, { kind: string; currency: string; assetUid?: string }>();
    private readonly tradingIdentities = new Map<string, string>();
    private readonly internalTransfers = new Set<string>();
    private readonly internalSecurityTransfers = new Set<string>();
    private readonly transferFailures = new Map<string, string>();
    private currencies?: Promise<RawInstrument[]>;
    private fundNav?: Promise<FundNavResponse>;
    private readonly valuationWarnings = new Set<string>();

    constructor(private readonly client: TBankClient) {}

    private instrument(id: string, reference?: InstrumentReference): Promise<RawInstrument> {
        let promise = this.instruments.get(id);
        if (!promise) {
            promise = this.client.getInstrument(id).catch(async (error: unknown) => {
                if (error instanceof Error && "code" in error && error.code === "TBANK_RESOURCE_NOT_FOUND") {
                    if (!reference?.figi || reference.figi === id || !reference.positionUid) {
                        throw new Error("T-Invest API не нашёл инструмент из истории (GetInstrumentBy: 404): для резервного поиска нужны FIGI и идентификатор позиции.");
                    }
                    const response = await this.client.getInstrument(reference.figi);
                    const candidate = response.instrument;
                    if (!candidate.uid || candidate.figi !== reference.figi || candidate.positionUid !== reference.positionUid
                        || (reference.assetUid && candidate.assetUid !== reference.assetUid)
                        || !kindMatches(reference, candidate)) {
                        throw new Error("Резервный поиск по FIGI не подтвердил идентичность исторического инструмента: расчёт остановлен.");
                    }
                    return response;
                }
                throw error;
            }).then(async ({ instrument }) => {
                if (!instrument.currency || !["share", "etf", "bond", "currency", "debt_dfa"].includes(instrument.instrumentType ?? "")) {
                    throw new Error(`Историческая оценка инструмента ${instrument.ticker || id} не поддерживается.`);
                }
                if (instrument.instrumentType === "currency") {
                    // RUB cash has no exchange rate; its canonical FIGI denotes one ruble.
                    if (instrument.figi === "RUB000UTSTOM" && instrument.currency.toUpperCase() === "RUB") {
                        return { ...instrument, nominal: { currency: "RUB", units: "1", nano: 0 } };
                    }
                    const currency = (await this.currencyCatalog()).find((item) => (item.uid && instrument.uid && item.uid === instrument.uid)
                        || (item.figi && item.figi === instrument.figi));
                    if (!currency?.nominal || currency.currency?.toUpperCase() !== instrument.currency.toUpperCase()) {
                        throw new Error("Не подтверждены единицы валютного инструмента.");
                    }
                    return { ...instrument, nominal: currency.nominal };
                }
                return instrument;
            });
            this.instruments.set(id, promise);
        }
        return promise.then((instrument) => {
            if (reference?.positionUid && instrument.positionUid && reference.positionUid !== instrument.positionUid) {
                throw new Error("Идентификатор позиции не совпал с метаданными торгового инструмента.");
            }
            if (reference?.assetUid && instrument.assetUid && reference.assetUid !== instrument.assetUid) {
                throw new Error("Идентификатор актива не совпал с метаданными торгового инструмента.");
            }
            if (reference && !kindMatches(reference, instrument)) {
                throw new Error("Тип позиции не совпал с метаданными торгового инструмента.");
            }
            return instrument;
        });
    }

    private currencyCatalog(): Promise<RawInstrument[]> {
        this.currencies ??= this.client.getCurrencies().then(({ instruments }) => instruments);
        return this.currencies;
    }

    private async currencyInstrument(currency: string): Promise<RawInstrument> {
        const instrument = (await this.currencyCatalog()).find((item) => item.uid && item.currency?.toUpperCase() === "RUB"
            && item.nominal?.currency?.toUpperCase() === currency && requiredNano(item.nominal) === NANO);
        if (!instrument?.uid) {throw new Error(`Не найден однозначный курс ${currency}/RUB для исторической оценки.`);}
        return instrument;
    }

    private async holdingIdentity(id: string, reference: InstrumentReference = {}): Promise<{ id: string; instrumentId: string }> {
        const instrument = await this.instrument(id, reference);
        const { positionUid, assetUid } = reference;
        const identity = positionUid || instrument.positionUid;
        const tradingId = instrument.uid || id;
        const known = this.tradingIdentities.get(tradingId);
        const key = identity ? `position:${identity}` : known || `instrument:${tradingId}`;
        if (known && known !== key) {
            throw new Error("Торговый UID сопоставлен разным позициям: идентичность актива не подтверждена.");
        }
        const signature = { kind: instrument.instrumentType!, currency: instrument.currency!.toUpperCase(), assetUid: assetUid || instrument.assetUid };
        const previous = this.identities.get(key);
        if (previous && (previous.kind !== signature.kind || previous.currency !== signature.currency
            || (previous.assetUid && signature.assetUid && previous.assetUid !== signature.assetUid))) {
            throw new Error("Одна позиция имеет противоречивые метаданные: объединение торговых UID остановлено.");
        }
        this.identities.set(key, { ...signature, assetUid: signature.assetUid || previous?.assetUid });
        this.tradingIdentities.set(tradingId, key);
        // Keep the validated lookup key; a replacement UID need not support another metadata lookup.
        return { id: key, instrumentId: id };
    }

    private validateChildren(operations: RawOperation[], ledger = operations): void {
        for (const item of operations) {
            if (item.state !== "OPERATION_STATE_EXECUTED" || !item.childOperations?.length) {continue;}
            const commission = requiredNano(item.commission);
            const currency = currencyOf(item.commission);
            if ((!purchases.has(item.type ?? "") && !sales.has(item.type ?? "")) || commission >= 0n
                || item.childOperations.some((child) => currencyOf(child.payment) !== currency || requiredNano(child.payment) >= 0n)
                || item.childOperations.reduce((sum, child) => sum + requiredNano(child.payment), 0n) !== commission) {
                throw new Error("Составная операция не соответствует подтверждённой комиссии сделки.");
            }
            const fees = ledger.filter((fee) => fee.parentOperationId === item.id && fee.state === "OPERATION_STATE_EXECUTED"
                && fee.type === "OPERATION_TYPE_BROKER_FEE");
            if (!fees.length || fees.some((fee) => currencyOf(fee.payment) !== currency || requiredNano(fee.payment) >= 0n)
                || fees.reduce((sum, fee) => sum + requiredNano(fee.payment), 0n) !== commission) {
                throw new Error("Комиссия дочерней операции не совпала с отдельными списаниями: расчёт остановлен во избежание двойного учёта.");
            }
        }
    }

    private async candlePrice(id: string, at: number, { currency, bondPercent = false }: { currency: string; bondPercent?: boolean }): Promise<bigint> {
        const key = `${id}:${at}:${currency}:${bondPercent}`;
        let promise = this.prices.get(key);
        if (!promise) {
            promise = this.client.getCandles({
                from: new Date(at - 8 * DAY).toISOString(), to: new Date(at).toISOString(),
                instrumentId: id, interval: "CANDLE_INTERVAL_HOUR", limit: 2400,
            }).then((response) => {
                if (response.priceCurrency && response.priceCurrency.toUpperCase() !== currency
                    && !(bondPercent && response.priceCurrency.toLowerCase() === "pt.")) {
                    throw new InvalidHistoricalQuote(`Валюта исторической котировки ${id} не совпала с валютой инструмента.`);
                }
                const candle = response.candles.filter((item) => item.isComplete === true && item.time && item.close
                    && timestamp(item.time) >= at - 8 * DAY && timestamp(item.time) + 3_600_000 <= at)
                    .sort((a, b) => timestamp(b.time) - timestamp(a.time))[0];
                if (!candle?.close || requiredNano(candle.close) <= 0n) {
                    throw new MissingHistoricalQuote(`Нет завершённой котировки ${id} перед ${new Date(at).toISOString()} (поиск за 8 дней).`);
                }
                return requiredNano(candle.close);
            });
            this.prices.set(key, promise);
        }
        return promise;
    }

    private async fx(currency: string, at: number): Promise<bigint> {
        if (currency === "RUB") {return NANO;}
        const instrument = await this.currencyInstrument(currency);
        return this.candlePrice(instrument.uid!, at, { currency: "RUB" });
    }

    private async historicUnitPrice(id: string, at: number): Promise<bigint> {
        const instrument = await this.instrument(id);
        const tradingId = instrument.uid || id;
        const currency = instrument.currency!.toUpperCase();
        let close: bigint;
        try {
            close = await this.candlePrice(tradingId, at, { currency, bondPercent: instrument.instrumentType === "bond" });
        } catch (error) {
            if (!(error instanceof MissingHistoricalQuote) || instrument.instrumentType !== "etf" || !instrument.isin || currency !== "RUB") {throw error;}
            this.fundNav ??= this.client.getFundNav();
            const value = publishedFundPrice(await this.fundNav, { isin: instrument.isin, currency, at });
            this.valuationWarnings.add(`Для ${value.ticker} (${value.isin}) использована опубликованная расчётная стоимость пая Т-Капитала на ${value.date}; источник: https://t-capital-funds.ru/statistics/. Это не биржевая свеча; оценка может обновляться раз в месяц.`);
            return value.nano;
        }
        let nativePrice = close;
        if (instrument.instrumentType === "bond") {
            const day = `${moscowDay(at)}T00:00:00.000Z`;
            const response = await this.client.getAccruedInterests(tradingId, day, new Date(Date.parse(day) + DAY - 1).toISOString());
            const accrued = response.accruedInterests?.find((item) => moscowDay(timestamp(item.date)) === moscowDay(at));
            if (!accrued || requiredNano(accrued.nominal) <= 0n) {
                throw new Error(`Нет исторического НКД и номинала ${instrument.ticker || id} на ${moscowDay(at)}.`);
            }
            nativePrice = close * requiredNano(accrued.nominal) / (100n * NANO) + requiredNano(accrued.value);
        }
        return nativePrice * await this.fx(currency, at) / NANO;
    }

    private operations(account: Account, anchor: number): Promise<RawOperation[]> {
        let ledger = this.ledgers.get(account.id);
        if (!ledger) {
            ledger = this.loadOperations(account, anchor);
            this.ledgers.set(account.id, ledger);
        }
        return ledger;
    }

    private async loadOperations(account: Account, anchor: number): Promise<RawOperation[]> {
        const opened = timestamp(account.openedAt);
        const items = new Map<string, RawOperation>();
        const cursors = new Set<string>();
        let cursor: string | undefined;
        for (let page = 0; page < 20; page++) {
            const response = await this.client.getOperationsByCursor({
                accountId: account.id, cursor, from: new Date(opened).toISOString(), to: new Date(anchor).toISOString(),
                limit: 1000, withoutCommissions: false, withoutOvernights: false, withoutTrades: false,
            });
            if (response.hasNext === undefined) {throw new Error("API не подтвердил полноту истории операций.");}
            for (const item of response.items) {
                if (!item.id) {throw new Error("Операция без идентификатора: невозможно исключить дубли.");}
                const previous = items.get(item.id);
                if (previous && JSON.stringify(previous) !== JSON.stringify(item)) {
                    throw new Error("История изменилась во время загрузки: повторная операция имеет другой состав.");
                }
                items.set(item.id, item);
            }
            if (!response.hasNext) {return [...items.values()];}
            if (!response.nextCursor || cursors.has(response.nextCursor)) {
                throw new Error("История операций неполная: отсутствует или повторяется курсор следующей страницы.");
            }
            cursors.add(response.nextCursor);
            cursor = response.nextCursor;
        }
        throw new Error("История превышает 20 000 операций: полный расчёт не выполнен.");
    }

    private validateCashTransfer(item: RawOperation): void {
        const payment = requiredNano(item.payment);
        const input = transferInputs.has(item.type ?? "");
        if ((input && payment <= 0n) || (!input && payment >= 0n)
            || [item.quantity, item.quantityDone, item.quantityRest].some((quantity) => quantity !== undefined && BigInt(quantity) !== 0n)
            || (item.tradesInfo?.trades?.length ?? 0) > 0 || (item.childOperations?.length ?? 0) > 0) {
            throw new Error("Межсчётный перевод не подтверждён как чистое денежное движение.");
        }
    }

    private async matchTransfers(accounts: Account[], range: Boundaries): Promise<void> {
        const groups = new Map<string, Array<{ accountId: string; operation: RawOperation }>>();
        for (const account of accounts) {
            try {
                for (const operation of await this.operations(account, range.anchor)) {
                    if (operation.state !== "OPERATION_STATE_EXECUTED"
                        || (!transferInputs.has(operation.type ?? "") && !transferOutputs.has(operation.type ?? ""))) {continue;}
                    const at = timestamp(operation.date);
                    if (at < range.from || at > range.to) {continue;}
                    this.validateCashTransfer(operation);
                    const key = `${at}:${currencyOf(operation.payment)}:${abs(requiredNano(operation.payment))}`;
                    const group = groups.get(key) ?? [];
                    group.push({ accountId: account.id, operation });
                    groups.set(key, group);
                }
            } catch (error) {
                this.transferFailures.set(account.id, error instanceof Error && !("code" in error)
                    ? error.message : "Не удалось загрузить полную историю для сверки межсчётных переводов.");
            }
        }
        for (const group of groups.values()) {
            const incoming = group.filter((item) => transferInputs.has(item.operation.type ?? ""));
            const outgoing = group.filter((item) => transferOutputs.has(item.operation.type ?? ""));
            if (incoming.length === 1 && outgoing.length === 1 && incoming[0].accountId !== outgoing[0].accountId) {
                for (const item of group) {this.internalTransfers.add(`${item.accountId}:${item.operation.id}`);}
            } else {
                for (const item of group) {
                    this.transferFailures.set(item.accountId, "Нет однозначной пары межсчётного перевода среди выбранных счетов: общий денежный поток не подтверждён.");
                }
            }
        }
    }

    private async securityHolding(item: RawOperation): Promise<NonNullable<Event["holding"]>> {
        const id = item.instrumentUid || item.figi;
        const quantity = BigInt(item.quantity ?? "0");
        const payment = requiredNano(item.payment);
        if (!id || !item.positionUid || quantity <= 0n || BigInt(item.quantityDone ?? "0") !== quantity
            || BigInt(item.quantityRest ?? "0") !== 0n || payment === 0n
            || (item.childOperations?.length ?? 0) > 0 || (item.tradesInfo?.trades?.length ?? 0) > 0
            || (item.commission && requiredNano(item.commission) !== 0n)) {
            throw new Error("Перевод бумаг не подтвердил количество, направление или отсутствие денежной сделки.");
        }
        const instrument = await this.instrument(id, item);
        if (!["share", "bond", "etf"].includes(instrument.instrumentType ?? "")
            || instrument.currency?.toUpperCase() !== currencyOf(item.payment)) {
            throw new Error("Идентичность или валюта перевода бумаг не подтверждена.");
        }
        return { ...await this.holdingIdentity(id, item), delta: quantity * NANO * (payment > 0n ? 1n : -1n) };
    }

    private async matchSecurityTransfers(accounts: Account[], range: Boundaries): Promise<void> {
        const groups = new Map<string, Array<{ accountId: string; operation: RawOperation }>>();
        for (const account of accounts) {
            try {
                for (const operation of await this.operations(account, range.anchor)) {
                    if (operation.state !== "OPERATION_STATE_EXECUTED" || operation.type !== securityTransfer) {continue;}
                    if (timestamp(operation.date) < range.from) {continue;}
                    const holding = await this.securityHolding(operation);
                    const key = `${timestamp(operation.date)}:${holding.id}:${abs(holding.delta)}:${currencyOf(operation.payment)}:${abs(requiredNano(operation.payment))}`;
                    const group = groups.get(key) ?? [];
                    group.push({ accountId: account.id, operation });
                    groups.set(key, group);
                }
            } catch (error) {
                this.transferFailures.set(account.id, error instanceof Error && !("code" in error)
                    ? error.message : "Не удалось подтвердить историю переводов бумаг.");
            }
        }
        for (const group of groups.values()) {
            if (group.length === 2 && group[0].accountId !== group[1].accountId
                && requiredNano(group[0].operation.payment) === -requiredNano(group[1].operation.payment)) {
                for (const item of group) {this.internalSecurityTransfers.add(`${item.accountId}:${item.operation.id}`);}
            } else {
                const at = timestamp(group[0].operation.date);
                if (group.length === 1 && (at < range.from || at > range.to)) {continue;}
                for (const item of group) {
                    this.transferFailures.set(item.accountId, "Нет однозначной встречной записи перевода бумаг: стоимость внешнего пополнения/вывода бумагами не подтверждена.");
                }
            }
        }
    }

    private async event(item: RawOperation, range: Boundaries, accountId = ""): Promise<Event | null> {
        if (item.state !== "OPERATION_STATE_EXECUTED") {
            const done = item.quantityDone ?? (item.quantity !== undefined
                ? String(BigInt(item.quantity) - BigInt(item.quantityRest ?? "0")) : "0");
            if (BigInt(done) > 0n || (item.tradesInfo?.trades?.length ?? 0) > 0) {
                throw new Error("Есть частично исполненная незавершённая/отменённая операция: требуется сверка исполнений.");
            }
            if (!["OPERATION_STATE_CANCELED", "OPERATION_STATE_PROGRESS"].includes(item.state ?? "")) {
                throw new Error("Неизвестный статус операции в истории.");
            }
            return null;
        }
        const at = timestamp(item.date);
        if (at > range.anchor) {throw new Error("Операция выходит за время снимка портфеля.");}
        const type = item.type ?? "";
        if (type === securityTransfer) {
            const holding = await this.securityHolding(item);
            if (at >= range.from && at <= range.to && !this.internalSecurityTransfers.has(`${accountId}:${item.id}`)) {
                throw new Error("Внешний перевод бумаг в периоде требует подтверждённой стоимости пополнения/вывода.");
            }
            // The reported transfer valuation is not a cash payment or a trade.
            return { at, holding, cash: new Map(), flow: 0n };
        }
        if (!cashTypes.has(type) && !purchases.has(type) && !sales.has(type)) {
            throw new Error(`Операция ${type || "без типа"} требует отдельного учёта (перевод бумаг, корпоративное действие или неподдерживаемый актив).`);
        }
        // Commission children are checked against standalone fees before normalizing the ledger.
        const paymentCurrency = currencyOf(item.payment);
        const payment = requiredNano(item.payment);
        if (type === dividendTransfer && (payment >= 0n
            || [item.quantity, item.quantityDone, item.quantityRest].some((quantity) => quantity !== undefined && BigInt(quantity) !== 0n)
            || (item.childOperations?.length ?? 0) > 0 || (item.tradesInfo?.trades?.length ?? 0) > 0
            || (item.commission && requiredNano(item.commission) !== 0n))) {
            throw new Error("Удержание дивидендов не подтверждено как отдельное денежное списание без движения бумаг.");
        }
        const transfer = transferInputs.has(type) || transferOutputs.has(type);
        if (transfer) {this.validateCashTransfer(item);}
        const cash = new Map([[paymentCurrency, payment]]);
        let holding: Event["holding"];
        const trades = item.tradesInfo?.trades ?? [];
        if (purchases.has(type) || sales.has(type)) {
            const id = item.instrumentUid || item.figi;
            if (!id) {throw new Error("В сделке нет идентификатора инструмента.");}
            const done = item.quantityDone ?? (item.quantity !== undefined
                ? String(BigInt(item.quantity) - BigInt(item.quantityRest ?? "0")) : undefined);
            if (done === undefined || BigInt(done) <= 0n) {throw new Error("В сделке нет подтверждённого исполненного количества.");}
            if (trades.length && trades.reduce((sum, trade) => sum + BigInt(trade.quantity), 0n) !== BigInt(done)) {
                throw new Error("Количество исполнений не совпало с исполненным количеством операции.");
            }
            const instrument = await this.instrument(id, item);
            if (instrument.instrumentType === "debt_dfa" && item.accruedInt && requiredNano(item.accruedInt) !== 0n) {
                throw new Error("В истории сделки ЦФА есть отдельный НКД: исторический ряд НКД пока не подключён.");
            }
            for (const trade of trades) {
                const tradeAt = timestamp(trade.date);
                // DFA may settle the following day. Accept only when both dates are on the same side of every valuation boundary.
                if ((instrument.instrumentType !== "debt_dfa" && moscowDay(tradeAt) !== moscowDay(at))
                    || tradeAt > range.anchor || (tradeAt < range.from) !== (at < range.from)
                    || (tradeAt <= range.to) !== (at <= range.to)) {
                    throw new Error("Дата поручения и исполнения расходятся на границе периода: требуется посделочная сверка.");
                }
            }
            const delta = BigInt(done) * NANO * (purchases.has(type) ? 1n : -1n);
            if ((purchases.has(type) && payment >= 0n) || (sales.has(type) && payment <= 0n)) {
                throw new Error("Направление денежного движения сделки не подтверждено.");
            }
            if (instrument.instrumentType === "currency") {
                const nominalCurrency = currencyOf(instrument.nominal);
                if (requiredNano(instrument.nominal) !== NANO || nominalCurrency === paymentCurrency) {
                    throw new Error("Неоднозначные единицы или денежные ноги валютной сделки.");
                }
                add(cash, nominalCurrency, delta);
            } else {holding = { ...await this.holdingIdentity(id, item), delta };}
        }
        if ((inputs.has(type) && payment < 0n) || (outputs.has(type) && payment > 0n)) {
            throw new Error("Направление пополнения/вывода не подтверждено.");
        }
        const external = inputs.has(type) || outputs.has(type) || (transfer && !this.internalTransfers.has(`${accountId}:${item.id}`));
        const flow = external && at >= range.from && at <= range.to
            ? payment * await this.fx(paymentCurrency, at) / NANO : 0n;
        return { at, cash, holding, flow };
    }

    private async snapshot(portfolio: RawPortfolio, cash: RawMoney[]): Promise<State> {
        if ([portfolio.totalAmountFutures, portfolio.totalAmountOptions, portfolio.totalAmountSp]
            .some((value) => value && quotationToNano(value) !== 0n)) {
            throw new Error("Историческая оценка фьючерсов, опционов или структурных нот пока не поддерживается.");
        }
        if (portfolio.virtualPositions?.some((position) => requiredNano(position.quantity) !== 0n)) {
            throw new Error("Виртуальные позиции не поддерживаются исторической реконструкцией.");
        }
        const state: State = { cash: new Map(), holdings: new Map(), instruments: new Map() };
        for (const value of cash) {add(state.cash, currencyOf(value), requiredNano(value));}
        for (const position of portfolio.positions ?? []) {
            const quantity = requiredNano(position.quantity);
            if (quantity === 0n) {continue;}
            if (position.instrumentType === "currency") {continue;}
            if (!["share", "etf", "bond", "debt_dfa"].includes(position.instrumentType ?? "")) {
                throw new Error(`Историческая оценка позиции ${position.ticker || position.instrumentType} не поддерживается.`);
            }
            const id = position.instrumentUid || position.figi;
            if (!id) {throw new Error("В портфеле есть позиция без идентификатора.");}
            const identity = await this.holdingIdentity(id, position);
            if (position.instrumentType === "debt_dfa" && position.currentNkd && requiredNano(position.currentNkd) !== 0n) {
                throw new Error("Для ЦФА с отдельным НКД требуется исторический НКД: текущий НКД не перенесён в прошлое.");
            }
            add(state.holdings, identity.id, quantity);
            const aliases = state.instruments.get(identity.id) ?? [];
            if (!aliases.includes(identity.instrumentId)) {aliases.push(identity.instrumentId);}
            state.instruments.set(identity.id, aliases);
        }
        this.assertLongOnly(state);
        return state;
    }

    private assertLongOnly(state: State, at?: number): void {
        if ([...state.holdings.values(), ...state.cash.values()].some((value) => value < 0n)) {
            const context = at === undefined ? "" : ` После восстановления операций на ${new Date(at).toISOString()}.`;
            throw new Error(`Есть отрицательный исторический остаток: шорт, кредит или неполная история не поддерживаются.${context}`);
        }
    }

    private async value(state: State, at: number): Promise<bigint> {
        this.assertLongOnly(state, at);
        let value = 0n;
        for (const [currency, quantity] of state.cash) {
            if (quantity !== 0n) {value += quantity * await this.fx(currency, at) / NANO;}
        }
        for (const [id, quantity] of state.holdings) {
            if (quantity === 0n) {continue;}
            let price: bigint | undefined;
            let failure: unknown;
            for (const instrumentId of state.instruments.get(id) ?? []) {
                try {price = await this.historicUnitPrice(instrumentId, at); break;} catch (error) {
                    if (error instanceof InvalidHistoricalQuote || (error instanceof Error && "code" in error
                        && error.code !== "TBANK_RESOURCE_NOT_FOUND")) {throw error;}
                    failure = error;
                }
            }
            if (price === undefined) {throw failure ?? new Error("Нет торгового инструмента для оценки позиции.");}
            value += quantity * price / NANO;
        }
        return value;
    }

    private balancesKey(cash: RawMoney[]): string {
        return JSON.stringify(cash.map((item) => [currencyOf(item), requiredNano(item).toString()]).sort());
    }

    private async reconcileValue(portfolio: RawPortfolio, state: State): Promise<void> {
        const fx = new Map([["RUB", NANO]]);
        for (const position of portfolio.positions ?? []) {
            if (position.instrumentType !== "currency" || !position.instrumentUid || !position.currentPrice) {continue;}
            if (position.ticker === "RUB000UTSTOM") {continue;}
            const instrument = await this.instrument(position.instrumentUid);
            if (instrument.nominal && requiredNano(instrument.nominal) === NANO
                && currencyOf(position.currentPrice) === "RUB") {
                fx.set(currencyOf(instrument.nominal), requiredNano(position.currentPrice));
            }
        }
        const convert = (value: bigint, currency: string): bigint => {
            const rate = fx.get(currency);
            if (!rate || rate <= 0n) {throw new Error(`Не подтверждён текущий курс ${currency}/RUB для сверки снимка.`);}
            return value * rate / NANO;
        };
        let total = 0n;
        for (const [currency, quantity] of state.cash) {
            if (quantity !== 0n) {total += convert(quantity, currency);}
        }
        for (const position of portfolio.positions ?? []) {
            if (position.instrumentType === "currency") {continue;}
            const quantity = requiredNano(position.quantity);
            if (quantity === 0n) {continue;}
            const currency = currencyOf(position.currentPrice);
            let price = requiredNano(position.currentPrice);
            if (position.instrumentType === "bond") {
                if (currencyOf(position.currentNkd) !== currency) {throw new Error("Не подтверждён текущий НКД облигации.");}
                price += requiredNano(position.currentNkd);
            }
            total += convert(quantity * price / NANO, currency);
        }
        if (currencyOf(portfolio.totalAmountPortfolio) !== "RUB" || abs(requiredNano(portfolio.totalAmountPortfolio) - total)
            > CENT * BigInt(Math.max(1, state.cash.size + state.holdings.size))) {
            throw new Error("Стоимость текущих позиций с НКД и всех денег не сходится с итогом GetPortfolio: снимок не подтверждён.");
        }
    }

    private async digitalSnapshot(portfolio: RawPortfolio): Promise<{ portfolio: RawPortfolio; money: RawMoney[] }> {
        if (!portfolio.positions || !portfolio.virtualPositions || portfolio.virtualPositions.length
            || [portfolio.totalAmountShares, portfolio.totalAmountBonds, portfolio.totalAmountEtf,
                portfolio.totalAmountFutures, portfolio.totalAmountOptions, portfolio.totalAmountSp]
                .some((value) => value && requiredNano(value) !== 0n)
            || portfolio.positions.some((position) => !["currency", "debt_dfa"].includes(position.instrumentType ?? ""))) {
            throw new Error("GetPortfolio цифрового счёта не подтвердил полный поддерживаемый состав без виртуальных позиций.");
        }
        const cashPositions = portfolio.positions.filter((position) => position.instrumentType === "currency");
        const rub = cashPositions[0];
        if (cashPositions.length !== 1 || rub.ticker !== "RUB000UTSTOM" || !rub.instrumentUid || !rub.positionUid) {
            throw new Error("GetPortfolio цифрового счёта не подтвердил единственный рублёвый денежный остаток.");
        }
        const metadata = await this.instrument(rub.instrumentUid, rub);
        if (metadata.figi !== "RUB000UTSTOM" || metadata.positionUid !== rub.positionUid
            || metadata.currency?.toUpperCase() !== "RUB") {
            throw new Error("Рублёвый остаток цифрового счёта не прошёл проверку идентичности.");
        }
        const cash = requiredNano(rub.quantity);
        let dfa = 0n;
        for (const position of portfolio.positions.filter((position) => position.instrumentType === "debt_dfa")) {
            if (currencyOf(position.currentPrice) !== "RUB" || requiredNano(position.currentPrice) <= 0n
                || requiredNano(position.quantity) < 0n) {
                throw new Error("Текущая стоимость долгового ЦФА не подтверждена в рублях.");
            }
            dfa += requiredNano(position.quantity) * requiredNano(position.currentPrice) / NANO;
        }
        if (cash < 0n || currencyOf(portfolio.totalAmountDfa) !== "RUB"
            || abs(dfa - requiredNano(portfolio.totalAmountDfa)) > CENT
            || (portfolio.totalAmountCurrencies && (currencyOf(portfolio.totalAmountCurrencies) !== "RUB"
                || abs(cash - requiredNano(portfolio.totalAmountCurrencies)) > CENT))
            || (portfolio.totalAmountPortfolio && (currencyOf(portfolio.totalAmountPortfolio) !== "RUB"
                || abs(dfa + cash - requiredNano(portfolio.totalAmountPortfolio)) > CENT))) {
            throw new Error("Долговые ЦФА и рублёвый остаток не сходятся с итогами GetPortfolio цифрового счёта.");
        }
        return { portfolio: { ...portfolio, totalAmountPortfolio: { currency: "RUB", units: ((dfa + cash) / NANO).toString(), nano: Number((dfa + cash) % NANO) } },
            money: [{ currency: "RUB", units: (cash / NANO).toString(), nano: Number(cash % NANO) }] };
    }

    private async loadSnapshot(account: Account) {
        const portfolio = await this.client.getPortfolio(account.id);
        if (portfolio.accountId !== account.id) {throw new Error("API вернул снимок другого счёта.");}
        try {
            return { portfolio, positions: await this.client.getPositions(account.id) };
        } catch (error) {
            if (account.type !== "smart" || !(error instanceof Error) || !("code" in error) || error.code !== "TBANK_RESOURCE_NOT_FOUND") {throw error;}
            const fallback = await this.digitalSnapshot(portfolio);
            return { portfolio: fallback.portfolio, positions: { accountId: account.id, money: fallback.money, limitsLoadingInProgress: false } };
        }
    }

    private async account(account: Account, range: Boundaries) {
        if (this.transferFailures.has(account.id)) {throw new Error(this.transferFailures.get(account.id));}
        const { portfolio, positions } = await this.loadSnapshot(account);
        if (portfolio.accountId !== account.id || (positions.accountId && positions.accountId !== account.id)) {
            throw new Error("API вернул снимок другого счёта.");
        }
        if (!positions.money || positions.limitsLoadingInProgress) {throw new Error("Денежные остатки ещё загружаются или отсутствуют.");}
        const state = await this.snapshot(portfolio, positions.money);
        await this.reconcileValue(portfolio, state);
        const opened = timestamp(account.openedAt);
        const ledger = await this.operations(account, range.anchor);
        const operations = ledger.filter((operation) =>
            timestamp(operation.date) >= range.from || operation.tradesInfo?.trades?.some((trade) => timestamp(trade.date) >= range.from));
        this.validateChildren(operations, ledger);
        const events: Event[] = [];
        for (const operation of operations) {
            if (timestamp(operation.date) < opened) {throw new Error("API вернул операцию раньше открытия счёта.");}
            const event = await this.event(operation, range, account.id);
            if (event) {
                events.push(event);
                if (event.holding) {
                    const aliases = state.instruments.get(event.holding.id) ?? [];
                    if (!aliases.includes(event.holding.instrumentId)) {aliases.push(event.holding.instrumentId);}
                    state.instruments.set(event.holding.id, aliases);
                }
            }
        }
        events.sort((a, b) => b.at - a.at);
        const closingCheck = clone(state);
        for (let index = 0; index < events.length;) {
            const at = events[index].at;
            do {rewind(closingCheck, events[index++]);} while (index < events.length && events[index].at === at);
            this.assertLongOnly(closingCheck, at);
        }
        // A later requested start already has invested assets/cash. Only an actual account opening must rewind to zero.
        if (range.from <= opened && ([...closingCheck.holdings.values()].some((value) => value !== 0n)
            || [...closingCheck.cash.values()].some((value) => abs(value) > CENT))) {
            throw new Error("Полная история от открытия не сходится с текущими бумагами/деньгами (пропуск, корпоративное действие или задержка API).");
        }
        const { positions: check, portfolio: repeatedPortfolio } = await this.loadSnapshot(account);
        if (repeatedPortfolio.accountId !== account.id || (check.accountId && check.accountId !== account.id)) {
            throw new Error("API вернул повторный снимок другого счёта.");
        }
        const repeatedState = await this.snapshot(repeatedPortfolio, check.money ?? []);
        await this.reconcileValue(repeatedPortfolio, repeatedState);
        const holdingsKey = (book: State) => JSON.stringify([...book.holdings].map(([id, quantity]) => [id, quantity.toString()]).sort());
        if (check.limitsLoadingInProgress || !check.money || this.balancesKey(check.money) !== this.balancesKey(positions.money)
            || holdingsKey(state) !== holdingsKey(repeatedState)) {
            throw new Error("Остатки изменились во время загрузки: обновите данные после завершения операций.");
        }
        const start = clone(state);
        const end = clone(state);
        let deposits = 0n;
        let withdrawals = 0n;
        for (const event of events) {
            if (event.at >= range.from) {rewind(start, event);}
            if (event.at > range.to) {rewind(end, event);}
            if (event.at >= range.from && event.at <= range.to) {
                if (event.flow > 0n) {deposits += event.flow;} else {withdrawals -= event.flow;}
            }
        }
        const startValue = await this.value(start, range.from);
        // Current end uses the bank's portfolio valuation; historical ends use closing quotes.
        const endValue = range.to === range.anchor
            ? requiredNano(portfolio.totalAmountPortfolio) : await this.value(end, range.to);
        if (range.to === range.anchor && currencyOf(portfolio.totalAmountPortfolio) !== "RUB") {
            throw new Error("Текущая стоимость портфеля не в RUB.");
        }
        return { startValue, endValue, deposits, withdrawals };
    }

    async calculate(accounts: Account[], request: { from: string; to: string }, anchor: number): Promise<PeriodIncome> {
        const range = { from: timestamp(request.from), to: timestamp(request.to), anchor };
        const warnings: string[] = [];
        if (!accounts.length) {return unavailablePeriodIncome(request, ["Нет счетов для расчёта."]);}
        if (range.to > anchor || range.from >= range.to) {
            return unavailablePeriodIncome(request, ["Период должен закончиться не позднее текущего снимка и иметь положительную длительность."]);
        }
        if (accounts.length > 1) {await this.matchTransfers(accounts, range);}
        await this.matchSecurityTransfers(accounts, range);
        let startValue = 0n; let endValue = 0n; let deposits = 0n; let withdrawals = 0n;
        for (const account of accounts) {
            try {
                const value = await this.account(account, range);
                startValue += value.startValue; endValue += value.endValue;
                deposits += value.deposits; withdrawals += value.withdrawals;
            } catch (error) {
                warnings.push(`${account.name}: ${error instanceof Error && !("code" in error) ? error.message : "Не удалось загрузить необходимые данные T-Invest API."}`);
            }
        }
        if (warnings.length) {return unavailablePeriodIncome(request, warnings);}
        const money = (value: bigint): Money => moneyFromNano("RUB", value);
        return {
            ...request, amount: money(endValue - startValue - deposits + withdrawals),
            startValue: money(startValue), endValue: money(endValue), deposits: money(deposits), withdrawals: money(withdrawals),
            estimated: true, methodology: "operations-reconstruction", status: "calculated", returnPercent: null,
            warnings: [
                "Историческая стоимость восстановлена по операциям и завершённым часовым котировкам. Для конца периода, совпадающего с текущим снимком, использован GetPortfolio. Это не готовая аналитика банка; требуется сверка корпоративных действий и оценок активов.",
                "Начальные остатки восстановлены обратным учётом операций от текущего снимка до начала периода. Более ранние операции не меняют результат периода; независимого банковского снимка на его начало API не предоставляет.",
                ...this.valuationWarnings,
                "Дивиденды, купоны, комиссии и налоги учтены через денежные движения и повторно к доходу не прибавляются.",
                "Процент не рассчитан: методика процентной доходности Т-Инвестиций пока не подтверждена.",
                "Переводы бумаг между выбранными счетами сверены по встречным записям и не считаются денежным доходом. Удержание дивидендов учтено как списание, не как вывод.",
                ...(accounts.some((account) => account.type === "smart") ? ["Для цифрового счёта при GetPositions 404 проверены рублёвые остатки и стоимость долговых ЦФА из GetPortfolio; историческая цена взята из завершённых свечей API, не из текущей цены."] : []),
            ],
        };
    }
}
