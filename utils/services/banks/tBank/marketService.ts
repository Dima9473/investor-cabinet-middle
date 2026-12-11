import {
    CalendarData, CalendarEvent, CatalogData, CatalogItem, CatalogKind, DataQuality,
    Instrument, InstrumentData, InstrumentKind, MarketOverviewData, PriceHistoryData, PriceUnit, Quote, FundamentalsData,
    CompanyComparisonData, ReportHistoryData, ReportPublication,
} from "../../../../contracts/market";
import { ApiError } from "../../../../errors/apiError";
import { Money, PortfolioPosition } from "../../../../contracts/readOnly";
import { getTBankConfig } from "../../../../lib/constants/env";
import { CalendarRequest, CatalogRequest, PriceHistoryRequest, ReportHistoryRequest } from "../../../../zodSchemas/marketRequests";
import { TBankClient } from "./client";
import { FundamentalsStore } from "./fundamentals";
import { filterInstruments, screenByMetrics, sortScreened } from "./screener";
import { RawMarketInstrument } from "./marketSchemas";
import { decimalStringToNano, moneyToNano, nanoToDecimalString, normalizeMoney, quotationToNano, quotationToString } from "./money";
import { TBankReadOnlyService } from "./readOnlyService";
import { RawMoney } from "./schemas";

const TTL = 5 * 60_000;
const date = (value?: string): string | null => (
    value && Number.isFinite(Date.parse(value)) && !value.startsWith("1970-") ? new Date(value).toISOString() : null
);
const knownMoney = (value?: RawMoney): Money | null => value?.currency ? normalizeMoney(value) : null;
const positiveMoney = (value?: RawMoney): Money | null => {
    const amount = knownMoney(value);
    return amount && moneyToNano(amount) > 0n ? amount : null;
};
const kindOf = (raw: RawMarketInstrument, fallback: InstrumentKind = "other"): InstrumentKind => {
    const key = (raw.instrumentType || raw.instrumentKind || "").toLowerCase().replace("instrument_type_", "");
    if (key === "futures") {return "future";}
    return ["share", "bond", "etf", "index", "currency", "future"].includes(key) ? key as InstrumentKind : fallback;
};
export const priceUnit = (kind: InstrumentKind): PriceUnit => (
    kind === "bond" ? "percent-nominal" : ["index", "future", "other"].includes(kind) ? "points" : "currency"
);
const normalizeInstrument = (raw: RawMarketInstrument, fallback?: InstrumentKind): Instrument => ({
    uid: raw.uid,
    name: raw.name,
    ticker: raw.ticker,
    kind: kindOf(raw, fallback),
    currency: raw.currency?.toUpperCase() || null,
    figi: raw.figi || undefined,
    isin: raw.isin || undefined,
    lot: raw.lot || null,
    sector: raw.sector || undefined,
    exchange: raw.exchange || undefined,
    country: raw.countryOfRiskName || undefined,
    maturityDate: date(raw.maturityDate) ?? undefined,
    nominal: knownMoney(raw.nominal),
    accruedInterest: knownMoney(raw.aciValue),
    assetUid: raw.assetUid || undefined,
    riskLevel: ({ RISK_LEVEL_LOW: "low", RISK_LEVEL_MODERATE: "moderate", RISK_LEVEL_HIGH: "high" } as const)[raw.riskLevel as "RISK_LEVEL_LOW"],
    couponPaymentsPerYear: raw.couponQuantityPerYear,
    floatingCoupon: raw.floatingCouponFlag,
    amortization: raw.amortizationFlag,
    perpetual: raw.perpetualFlag,
    focusType: raw.focusType || undefined,
});
const quality = (warnings: string[]): DataQuality => ({ warnings: [...new Set(warnings)], status: warnings.length ? "partial" : "complete" });

async function mapLimited<T, U>(items: T[], mapper: (item: T) => Promise<U>): Promise<U[]> {
    const results: U[] = new Array(items.length);
    let index = 0;
    await Promise.all(Array.from({ length: Math.min(4, items.length) }, async () => {
        while (index < items.length) {
            const current = index++;
            results[current] = await mapper(items[current]);
        }
    }));
    return results;
}

export class TBankMarketService {
    private readonly catalogs = new Map<CatalogKind, { expires: number; promise: Promise<Instrument[]> }>();
    private readonly client: TBankClient;
    private readonly fundamentals: FundamentalsStore;

    constructor(client = new TBankClient(getTBankConfig())) {
        this.client = client;
        this.fundamentals = new FundamentalsStore(client);
    }

    private catalog(kind: CatalogKind): Promise<Instrument[]> {
        const cached = this.catalogs.get(kind);
        if (cached && cached.expires > Date.now()) {return cached.promise;}
        const promise = this.client.getCatalog(kind).then(({ instruments }) => {
            const unique = new Map<string, Instrument>();
            for (const raw of instruments) {
                const item = normalizeInstrument(raw, kind === "index" ? "other" : kind);
                if (kind !== "index" || item.kind === "index") {unique.set(item.uid, item);}
            }
            return [...unique.values()].sort((a, b) => a.name.localeCompare(b.name, "ru") || a.uid.localeCompare(b.uid));
        }).catch((error: unknown) => {
            this.catalogs.delete(kind);
            throw error;
        });
        this.catalogs.set(kind, { expires: Date.now() + TTL, promise });
        return promise;
    }

    private async quotes(items: Instrument[], warnings: string[]): Promise<CatalogItem[]> {
        if (!items.length) {return [];}
        try {
            const { lastPrices } = await this.client.getLastPrices(items.map((item) => item.uid));
            return items.map((item) => {
                const raw = lastPrices.find((value) => value.instrumentUid === item.uid || (item.figi && value.figi === item.figi));
                const usablePrice = raw?.price && (raw.price.units !== undefined || raw.price.nano !== undefined)
                    && (item.kind === "future" || quotationToNano(raw.price) > 0n);
                const quote: Quote | null = usablePrice ? {
                    value: quotationToString(raw?.price), unit: priceUnit(item.kind),
                    currency: item.currency, observedAt: date(raw.time),
                } : null;
                if (!quote) {warnings.push(`Нет котировки для ${item.ticker}.`);}
                return { ...item, quote };
            });
        } catch {
            warnings.push("Котировки временно недоступны. Справочные данные сохранены.");
            return items.map((item) => ({ ...item, quote: null }));
        }
    }

    async getCatalog(request: CatalogRequest): Promise<CatalogData> {
        const source = await this.catalog(request.kind);
        let filtered = filterInstruments(source, request);
        const warnings: string[] = [];
        const metricsRequired = request.maxPe !== undefined || request.minDividendYield !== undefined || request.maxDebtEbitda !== undefined || (request.sort && request.sort !== "name");
        if (metricsRequired && filtered.length > 1000) {
            throw new ApiError({ code: "SCREENER_TOO_BROAD", message: "Для фильтрации по мультипликаторам сузьте выборку до 1000 бумаг: выберите валюту, сектор или поисковый запрос.", status: 400 });
        }
        const enriched = await this.fundamentals.load(metricsRequired ? filtered.flatMap((item) => item.assetUid ? [item.assetUid] : []) : [], warnings);
        if (metricsRequired) {
            const withoutAsset = filtered.filter((item) => !item.assetUid).length;
            if (withoutAsset) {warnings.push(`Для ${withoutAsset} бумаг не известен UID актива; они исключены из фильтрации по метрикам.`);}
            filtered = sortScreened(screenByMetrics(filtered, request, enriched), request, enriched);
        } else if (request.direction === "desc") {filtered = [...filtered].reverse();}
        const offset = (request.page - 1) * request.limit;
        const page = filtered.slice(offset, offset + request.limit);
        if (request.fundamentals && !metricsRequired) {
            const data = await this.fundamentals.load(page.flatMap((item) => item.assetUid ? [item.assetUid] : []), warnings);
            for (const [id, snapshot] of data) {enriched.set(id, snapshot);}
            if (page.some((item) => !item.assetUid)) {warnings.push("Для части бумаг не известен UID актива; их фундаментальные показатели недоступны.");}
        }
        const items = (await this.quotes(page, warnings)).map((item) => ({ ...item,
            ...(request.kind === "share" && (request.fundamentals || metricsRequired) ? { fundamentals: enriched.get(item.assetUid ?? "") ?? null } : {}),
        }));
        return { items, total: filtered.length, page: request.page, limit: request.limit,
            facets: {
                currencies: [...new Set(source.flatMap((item) => item.currency ? [item.currency] : []))].sort(),
                sectors: [...new Set(source.flatMap((item) => item.sector ? [item.sector] : []))].sort(),
                focusTypes: [...new Set(source.flatMap((item) => item.focusType ? [item.focusType] : []))].sort(),
            }, ...quality(warnings) };
    }

    async getFundamentals(instrumentId: string): Promise<FundamentalsData> {
        const warnings: string[] = [];
        const item = await this.instrument(instrumentId, warnings);
        let snapshot = null;
        if (item.kind === "share" && item.assetUid) {
            snapshot = (await this.fundamentals.load([item.assetUid], warnings)).get(item.assetUid) ?? null;
        } else {warnings.push("Фундаментальные показатели доступны только для акций с подтверждённым UID актива.");}
        if (snapshot && Object.values(snapshot.metrics).some((value) => value === null)) {warnings.push("Часть показателей отсутствует или равна неотличимому от отсутствующего нулю провайдера.");}
        if (snapshot && (!snapshot.currency || !snapshot.fiscalPeriodEnd)) {warnings.push("Валюта или граница фискального периода не предоставлены провайдером.");}
        return { instrumentUid: item.uid, snapshot, fetchedAt: snapshot?.fetchedAt ?? new Date().toISOString(), ...quality(warnings) };
    }

    async compareCompanies(ids: string[]): Promise<CompanyComparisonData> {
        const companies: CompanyComparisonData["companies"] = [];
        const warnings: string[] = [];
        // At most four requested companies; no portfolio or account identifiers are used.
        for (const requestedId of ids) {
            const ownWarnings: string[] = [];
            let instrument: Instrument | null = null;
            try {
                const item = await this.instrument(requestedId, ownWarnings);
                if (item.kind !== "share") {ownWarnings.push("Для сравнения компаний выберите акцию, а не фонд или облигацию.");}
                else {instrument = item;}
            } catch {ownWarnings.push("Не удалось загрузить сведения об акции. Повторите запрос.");}
            companies.push({ requestedId, instrument, snapshot: null, warnings: ownWarnings });
        }
        const known = companies.flatMap((item) => item.instrument?.assetUid ? [item.instrument.assetUid] : []);
        if (new Set(known).size !== known.length) {
            throw new ApiError({ code: "SAME_COMPANY", message: "Выбраны разные классы акций одной компании. Оставьте одну бумагу на компанию.", status: 400 });
        }
        const snapshots = await this.fundamentals.load(known, warnings);
        for (const company of companies) {
            company.snapshot = snapshots.get(company.instrument?.assetUid ?? "") ?? null;
            if (!company.snapshot) {company.warnings.push("Фундаментальные показатели компании недоступны; это не нулевые значения.");}
            if (company.snapshot && (!company.snapshot.currency || !company.snapshot.fiscalPeriodEnd)) {company.warnings.push("Валюта или дата фискального периода не подтверждены провайдером.");}
            warnings.push(...company.warnings.map((message) => `${company.instrument?.ticker ?? "Акция"}: ${message}`));
        }
        const currencies = new Set(companies.flatMap((item) => item.snapshot?.currency ? [item.snapshot.currency] : []));
        if (currencies.size > 1) {warnings.push("Абсолютные показатели имеют разные валюты: конвертация не выполняется, сравнивать денежные суммы напрямую нельзя.");}
        return { companies, ...quality(warnings) };
    }

    async getReportHistory(request: ReportHistoryRequest): Promise<ReportHistoryData> {
        const warnings: string[] = [];
        const instrument = await this.instrument(request.instrumentId, warnings);
        if (instrument.kind !== "share") {throw new ApiError({ code: "REPORTS_NOT_SUPPORTED", message: "История отчётности доступна для акций компаний.", status: 400 });}
        const events = new Map<string, ReportPublication>();
        let start = Date.parse(request.from);
        const end = Date.parse(request.to);
        while (start <= end) {
            const boundary = Math.min(start + 365 * 86_400_000 - 1, end);
            try {
                const response = await this.client.getAssetReports(instrument.uid, new Date(start).toISOString(), new Date(boundary).toISOString());
                for (const row of response.events) {
                    if (row.instrumentId && row.instrumentId !== instrument.uid) {warnings.push("Провайдер вернул отчёт для другой бумаги; событие исключено."); continue;}
                    const reportDate = date(row.reportDate);
                    if (!reportDate) {warnings.push("Часть событий не содержит подтверждённой даты; они не включены в историю."); continue;}
                    if (Date.parse(reportDate) < start || Date.parse(reportDate) > boundary) {continue;}
                    const periodYear = row.periodYear && row.periodYear >= 1900 && row.periodYear <= 2200 ? row.periodYear : null;
                    const periodNumber = row.periodNum && row.periodNum > 0 && row.periodNum <= 4 ? row.periodNum : null;
                    const types = { PERIOD_TYPE_ANNUAL: "annual", PERIOD_TYPE_QUARTER: "quarter", PERIOD_TYPE_SEMIANNUAL: "semiannual" } as const;
                    const periodType = types[row.periodType as keyof typeof types] ?? "unknown";
                    const id = [instrument.uid, reportDate, periodYear, periodNumber, periodType].join(":");
                    events.set(id, { id, reportDate, periodYear, periodNumber, periodType });
                }
            } catch {warnings.push(`Не удалось загрузить календарь отчётностей за ${new Date(start).toISOString().slice(0, 10)} — ${new Date(boundary).toISOString().slice(0, 10)}. История неполная.`);}
            start = boundary + 1;
        }
        return { instrumentUid: instrument.uid, from: request.from, to: request.to,
            events: [...events.values()].sort((a, b) => b.reportDate.localeCompare(a.reportDate) || a.id.localeCompare(b.id)), ...quality(warnings) };
    }

    private async instrument(instrumentId: string, warnings: string[]): Promise<Instrument> {
        const { instrument: raw } = await this.client.getMarketInstrument(instrumentId);
        const kind = kindOf(raw);
        if (kind === "bond" || kind === "share" || kind === "etf") {
            try {
                const profile = await this.client.getInstrumentProfile(raw.uid, kind);
                return normalizeInstrument({ ...raw, ...profile.instrument }, kind);
            } catch {
                warnings.push("Дополнительные параметры инструмента временно недоступны.");
            }
        }
        return normalizeInstrument(raw);
    }

    async getInstrument(instrumentId: string): Promise<InstrumentData> {
        const warnings: string[] = [];
        const item = await this.instrument(instrumentId, warnings);
        const [instrument] = await this.quotes([item], warnings);
        return { instrument, ...quality(warnings) };
    }

    async getHistory(request: PriceHistoryRequest): Promise<PriceHistoryData> {
        const warnings: string[] = [];
        const instrument = await this.instrument(request.instrumentId, warnings);
        const points = await this.history(instrument.uid, request.from, request.to);
        if (points.length < 2) {warnings.push("Недостаточно дневных свечей для графика.");}
        return { instrument, points, unit: priceUnit(instrument.kind), ...quality(warnings) };
    }

    private async history(instrumentId: string, from: string, to: string) {
        const { candles } = await this.client.getCandles({ instrumentId, from, to, interval: "CANDLE_INTERVAL_DAY" });
        const unique = new Map<string, { at: string; value: string }>();
        for (const candle of candles) {
            const at = date(candle.time);
            if (at && candle.close && candle.isComplete === true && Date.parse(at) >= Date.parse(from) && Date.parse(at) <= Date.parse(to)) {unique.set(at, { at, value: quotationToString(candle.close) });}
        }
        return [...unique.values()].sort((a, b) => a.at.localeCompare(b.at));
    }

    async getOverview(): Promise<MarketOverviewData> {
        const warnings: string[] = [];
        const indices = await this.catalog("index");
        const preferred = ["IMOEX", "RTSI", "RGBI", "RVI", "RGBITR", "RUCBTRNS"];
        const ordered = [...indices].sort((a, b) => {
            const rank = (ticker: string) => preferred.includes(ticker) ? preferred.indexOf(ticker) : preferred.length;
            return rank(a.ticker) - rank(b.ticker) || a.name.localeCompare(b.name, "ru");
        }).slice(0, 8);
        if (!ordered.length) {warnings.push("Провайдер не вернул доступные индексы.");}
        const quotes = await this.quotes(ordered, warnings);
        const to = new Date().toISOString();
        const from = new Date(Date.now() - 7 * 86_400_000).toISOString();
        const items = await mapLimited(quotes, async (item) => {
            try {
                const points = await this.history(item.uid, from, to);
                const first = points[0];
                const last = points.at(-1);
                const base = Number(first?.value);
                const latest = Number(last?.value);
                return {
                    ...item,
                    changePercent: points.length > 1 && base > 0 && Number.isFinite(latest) ? (latest / base - 1) * 100 : null,
                    changeFrom: points.length > 1 ? first.at : null,
                };
            } catch {
                warnings.push(`История ${item.ticker} недоступна.`);
                return { ...item, changePercent: null, changeFrom: null };
            }
        });
        return { items, ...quality(warnings) };
    }

    async getCalendar(request: CalendarRequest): Promise<CalendarData> {
        const warnings: string[] = [];
        let holdingsAsOf: string | null = null;
        let positions: PortfolioPosition[] = [];
        let instruments: Instrument[];
        if (request.mode === "portfolio") {
            const portfolio = await new TBankReadOnlyService(this.client).getPortfolio("scope" in request ? { scope: "all" } : { accountId: request.accountId });
            holdingsAsOf = portfolio.asOf;
            const uniquePositions = new Map<string, PortfolioPosition>();
            for (const item of portfolio.positions.filter((position) => ["share", "bond", "etf"].includes(position.instrumentType))) {
                const previous = uniquePositions.get(item.instrumentUid);
                uniquePositions.set(item.instrumentUid, previous ? {
                    ...previous,
                    quantity: nanoToDecimalString(decimalStringToNano(previous.quantity) + decimalStringToNano(item.quantity)),
                    accountIds: [...new Set([...previous.accountIds, ...item.accountIds])],
                } : item);
            }
            positions = [...uniquePositions.values()];
            instruments = positions.slice(0, 100).map((item) => ({
                uid: item.instrumentUid, name: item.name, ticker: item.ticker, kind: item.instrumentType,
                figi: item.figi, currency: item.currentPrice.currency, lot: null, nominal: null, accruedInterest: null,
            }));
            if (positions.length > 100) {warnings.push("Календарь ограничен первыми 100 инструментами портфеля.");}
        } else {
            instruments = (await mapLimited([...new Set(request.instrumentIds)], async (id) => {
                try { return await this.instrument(id, warnings); }
                catch { warnings.push(`Не удалось получить инструмент ${id}.`); return null; }
            })).filter((item): item is Instrument => item !== null);
        }
        let loadedInstruments = 0;
        const groups = await mapLimited(instruments, async (instrument) => {
            const events: CalendarEvent[] = [];
            let failed = false;
            const holding = positions.find((item) => item.instrumentUid === instrument.uid);
            const base = {
                instrumentUid: instrument.uid, name: instrument.name, ticker: instrument.ticker,
                holding: holding ? { quantity: holding.quantity, accountIds: holding.accountIds } : null,
            };
            const add = (event: Omit<CalendarEvent, keyof typeof base | "id">, number?: string | number) => {
                if (Date.parse(event.date) < Date.parse(request.from) || Date.parse(event.date) > Date.parse(request.to)) {return;}
                events.push({ ...base, ...event, id: `${instrument.uid}:${event.kind}:${event.date}:${number ?? ""}` });
            };
            const attempt = async (label: string, action: () => Promise<void>) => {
                try { await action(); }
                catch { failed = true; warnings.push(`${instrument.ticker}: не удалось загрузить ${label}.`); }
            };
            if (instrument.kind === "share" || instrument.kind === "etf") {
                await attempt("дивиденды", async () => {
                    const { dividends } = await this.client.getDividends(instrument.uid, request.from, request.to);
                    for (const item of dividends) {
                        const recordDate = date(item.recordDate);
                        if (!recordDate) { warnings.push(`${instrument.ticker}: дивиденд без даты реестра пропущен.`); continue; }
                        add({ kind: "dividend", date: recordDate, dateKind: "record", recordDate,
                            paymentDate: date(item.paymentDate), lastBuyDate: date(item.lastBuyDate),
                            amountPerSecurity: positiveMoney(item.dividendNet),
                            status: item.dividendType?.toLowerCase().includes("cancelled") ? "cancelled" : "announced" },
                        `${item.dividendType ?? ""}:${date(item.declaredDate) ?? ""}`);
                    }
                });
                if (instrument.kind === "share") {await attempt("отчётности", async () => {
                    const { events } = await this.client.getAssetReports(instrument.uid, request.from, request.to);
                    for (const item of events) {
                        const at = date(item.reportDate);
                        if (at) {add({ kind: "report", date: at, dateKind: "report", paymentDate: null, recordDate: null,
                            lastBuyDate: null, amountPerSecurity: null, status: "announced" },
                        `${item.periodYear ?? ""}:${item.periodNum ?? ""}:${item.periodType ?? ""}`);}
                        else {warnings.push(`${instrument.ticker}: отчёт без даты пропущен.`);}
                    }
                });}
            } else if (instrument.kind === "bond") {
                await attempt("купоны", async () => {
                    const { events } = await this.client.getBondCoupons(instrument.uid, request.from, request.to);
                    for (const item of events) {
                        const at = date(item.couponDate);
                        if (at) {add({ kind: "coupon", date: at, dateKind: "payment", paymentDate: at,
                            recordDate: date(item.fixDate), lastBuyDate: null, amountPerSecurity: positiveMoney(item.payOneBond),
                            status: "announced" }, item.couponNumber);}
                        else {warnings.push(`${instrument.ticker}: купон без даты пропущен.`);}
                    }
                });
                await attempt("погашения", async () => {
                    const { events } = await this.client.getBondEvents(instrument.uid, request.from, request.to);
                    for (const item of events) {
                        const at = date(item.payDate) ?? date(item.eventDate);
                        if (at && (!item.eventType || item.eventType === "EVENT_TYPE_MTY")) {add({ kind: "redemption", date: at,
                            dateKind: date(item.payDate) ? "payment" : "event", paymentDate: date(item.payDate), recordDate: date(item.fixDate),
                            lastBuyDate: null, amountPerSecurity: positiveMoney(item.payOneBond), status: "announced" }, item.eventNumber);}
                        else if (!at) {warnings.push(`${instrument.ticker}: погашение без даты пропущено.`);}
                    }
                });
            } else {
                failed = true;
                warnings.push(`${instrument.ticker}: календарь этого типа инструмента не поддерживается.`);
            }
            if (!failed) {loadedInstruments++;}
            return events;
        });
        const events = [...new Map(groups.flat().map((item) => [item.id, item])).values()]
            .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
        return { events, holdingsAsOf, requestedInstruments: request.mode === "portfolio" ? positions.length : new Set(request.instrumentIds).size,
            loadedInstruments, ...quality(warnings) };
    }
}
