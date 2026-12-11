import { Money } from "./readOnly";

export type CatalogKind = "share" | "bond" | "etf" | "index";
export type InstrumentKind = CatalogKind | "currency" | "future" | "other";
export type PriceUnit = "currency" | "percent-nominal" | "points";

export type Instrument = {
    uid: string;
    name: string;
    ticker: string;
    kind: InstrumentKind;
    currency: string | null;
    figi?: string;
    isin?: string;
    lot: number | null;
    sector?: string;
    exchange?: string;
    country?: string;
    maturityDate?: string;
    nominal: Money | null;
    accruedInterest: Money | null;
    assetUid?: string;
    riskLevel?: "low" | "moderate" | "high";
    couponPaymentsPerYear?: number;
    floatingCoupon?: boolean;
    amortization?: boolean;
    perpetual?: boolean;
    focusType?: string;
};

export type Quote = {
    value: string;
    unit: PriceUnit;
    currency: string | null;
    observedAt: string | null;
};

export type CatalogItem = Instrument & { quote: Quote | null };
export type FundamentalMetric = "marketCapitalization" | "revenueTtm" | "ebitdaTtm" | "netIncomeTtm" | "epsTtm" | "peRatioTtm" | "priceToSalesTtm" | "priceToBookTtm" | "evToEbitdaMrq" | "totalDebtToEbitdaMrq" | "dividendYieldDailyTtm" | "roe" | "roa";
export type FundamentalSnapshot = {
    assetUid: string;
    fetchedAt: string;
    currency: string | null;
    fiscalPeriodStart: string | null;
    fiscalPeriodEnd: string | null;
    metrics: Record<FundamentalMetric, number | null>;
};
export type FundamentalsData = DataQuality & {
    instrumentUid: string;
    snapshot: FundamentalSnapshot | null;
    fetchedAt: string;
};
export type ScreenedItem = CatalogItem & { fundamentals?: FundamentalSnapshot | null };
export type DataQuality = { warnings: string[]; status: "complete" | "partial" };
export type CatalogData = DataQuality & {
    items: ScreenedItem[];
    total: number;
    page: number;
    limit: number;
    facets?: { currencies: string[]; sectors: string[]; focusTypes: string[] };
    fundamentalsFetchedAt?: string;
};
export type InstrumentData = DataQuality & { instrument: CatalogItem };
export type PriceHistoryData = DataQuality & {
    instrument: Instrument;
    points: { at: string; value: string }[];
    unit: PriceUnit;
};

export type CalendarEvent = {
    id: string;
    instrumentUid: string;
    name: string;
    ticker: string;
    kind: "dividend" | "coupon" | "redemption" | "report";
    date: string;
    dateKind: "record" | "payment" | "report" | "event";
    paymentDate: string | null;
    recordDate: string | null;
    lastBuyDate: string | null;
    amountPerSecurity: Money | null;
    status: "announced" | "cancelled";
    // Current holdings are not proof of entitlement on the record date.
    holding: { quantity: string; accountIds: string[] } | null;
};

export type CalendarData = DataQuality & {
    events: CalendarEvent[];
    requestedInstruments: number;
    loadedInstruments: number;
    holdingsAsOf: string | null;
};

export type MarketOverviewData = DataQuality & {
    items: (CatalogItem & { changePercent: number | null; changeFrom: string | null })[];
};

export type MacroIndicator = {
    id: "keyRate" | "ruonia" | "inflation";
    value: number | null;
    unit: "percent";
    observedDate: string | null;
    period: string | null;
    sourceUrl: string;
};
export type MacroData = DataQuality & {
    fetchedAt: string;
    indicators: MacroIndicator[];
};

export type CompanyComparisonData = DataQuality & {
    companies: {
        requestedId: string;
        instrument: Instrument | null;
        snapshot: FundamentalSnapshot | null;
        warnings: string[];
    }[];
};
export type ReportPublication = {
    id: string;
    reportDate: string;
    periodYear: number | null;
    periodNumber: number | null;
    periodType: "annual" | "quarter" | "semiannual" | "unknown";
};
export type ReportHistoryData = DataQuality & {
    instrumentUid: string;
    from: string;
    to: string;
    events: ReportPublication[];
};
