import { FundamentalSnapshot, Instrument } from "../../../../contracts/market";
import { CatalogRequest } from "../../../../zodSchemas/marketRequests";

export const filterInstruments = (items: Instrument[], request: CatalogRequest): Instrument[] => items.filter((item) => {
    if (!`${item.name} ${item.ticker} ${item.isin ?? ""}`.toLocaleLowerCase("ru").includes(request.query.toLocaleLowerCase("ru"))) {return false;}
    if (request.currency && item.currency !== request.currency) {return false;}
    if (request.sector && item.sector !== request.sector) {return false;}
    if (request.focusType && item.focusType !== request.focusType) {return false;}
    if (request.riskLevel && item.riskLevel !== request.riskLevel) {return false;}
    if (request.couponType && item.floatingCoupon !== (request.couponType === "floating")) {return false;}
    if (request.maturityBefore && (!item.maturityDate || item.perpetual || item.maturityDate.slice(0, 10) > request.maturityBefore)) {return false;}
    return true;
});

export const screenByMetrics = (items: Instrument[], request: CatalogRequest, data: Map<string, FundamentalSnapshot | null>) => items.filter((item) => {
    const metrics = data.get(item.assetUid ?? "")?.metrics;
    if (request.maxPe !== undefined && !(metrics?.peRatioTtm != null && metrics.peRatioTtm > 0 && metrics.peRatioTtm <= request.maxPe)) {return false;}
    if (request.minDividendYield !== undefined && !(metrics?.dividendYieldDailyTtm != null && metrics.dividendYieldDailyTtm >= request.minDividendYield)) {return false;}
    if (request.maxDebtEbitda !== undefined && !(metrics?.totalDebtToEbitdaMrq != null && metrics.totalDebtToEbitdaMrq > 0 && metrics.totalDebtToEbitdaMrq <= request.maxDebtEbitda)) {return false;}
    return true;
});

export const sortScreened = (items: Instrument[], request: CatalogRequest, data: Map<string, FundamentalSnapshot | null>) => {
    const key = request.sort === "pe" ? "peRatioTtm" : request.sort === "dividendYield" ? "dividendYieldDailyTtm" : request.sort === "debtEbitda" ? "totalDebtToEbitdaMrq" : null;
    return [...items].sort((a, b) => {
        if (key) {
            const x = data.get(a.assetUid ?? "")?.metrics[key] ?? null;
            const y = data.get(b.assetUid ?? "")?.metrics[key] ?? null;
            if (x === null && y !== null) {return 1;}
            if (y === null && x !== null) {return -1;}
            if (x !== null && y !== null && x !== y) {return (x - y) * (request.direction === "desc" ? -1 : 1);}
        }
        const named = a.name.localeCompare(b.name, "ru") || a.uid.localeCompare(b.uid);
        return named * (!key && request.direction === "desc" ? -1 : 1);
    });
};
