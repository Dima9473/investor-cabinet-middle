import { z } from "zod";

import { FundamentalMetric, FundamentalSnapshot } from "../../../../contracts/market";
import { TBankClient } from "./client";
import { fundamentalsResponseSchema } from "./marketSchemas";

export const fundamentalMetrics: FundamentalMetric[] = [
    "marketCapitalization", "revenueTtm", "ebitdaTtm", "netIncomeTtm", "epsTtm",
    "peRatioTtm", "priceToSalesTtm", "priceToBookTtm", "evToEbitdaMrq",
    "totalDebtToEbitdaMrq", "dividendYieldDailyTtm", "roe", "roa",
];
type RawFundamental = z.infer<typeof fundamentalsResponseSchema>["fundamentals"][number];
export const normalizeFundamental = (raw: RawFundamental): FundamentalSnapshot => ({
    assetUid: raw.assetUid,
    fetchedAt: new Date().toISOString(),
    currency: raw.currency?.toUpperCase() || null,
    fiscalPeriodStart: raw.fiscalPeriodStartDate && !raw.fiscalPeriodStartDate.startsWith("1970-") ? raw.fiscalPeriodStartDate : null,
    fiscalPeriodEnd: raw.fiscalPeriodEndDate && !raw.fiscalPeriodEndDate.startsWith("1970-") ? raw.fiscalPeriodEndDate : null,
    // Proto3 numeric defaults cannot distinguish unavailable data from a financial zero.
    metrics: Object.fromEntries(fundamentalMetrics.map((key) => [key, raw[key] === undefined || raw[key] === 0 ? null : raw[key]])) as FundamentalSnapshot["metrics"],
});

export class FundamentalsStore {
    private readonly cache = new Map<string, { expires: number; promise: Promise<FundamentalSnapshot | null> }>();
    private active = 0;
    private readonly waiting: (() => void)[] = [];
    constructor(private readonly client: TBankClient) {}

    private async batch(ids: string[]) {
        if (this.active >= 2) {await new Promise<void>((resolve) => this.waiting.push(resolve));}
        else {this.active++;}
        try {
            const response = await this.client.getAssetFundamentals(ids);
            const allowed = new Set(ids);
            return new Map(response.fundamentals.filter((row) => allowed.has(row.assetUid)).map((row) => [row.assetUid, normalizeFundamental(row)]));
        } finally {
            const next = this.waiting.shift();
            if (next) {next();} else {this.active--;}
        }
    }

    async load(assetIds: string[], warnings: string[]): Promise<Map<string, FundamentalSnapshot | null>> {
        const ids = [...new Set(assetIds)];
        const missing = ids.filter((id) => !this.cache.has(id) || this.cache.get(id)!.expires <= Date.now());
        for (let offset = 0; offset < missing.length; offset += 100) {
            const group = missing.slice(offset, offset + 100);
            const pending = this.batch(group);
            for (const id of group) {
                const entry = {
                    expires: Date.now() + 15 * 60_000,
                    promise: pending.then((data) => data.get(id) ?? null).catch(() => {
                        if (this.cache.get(id) === entry) {this.cache.delete(id);}
                        return null;
                    }),
                };
                this.cache.set(id, entry);
            }
        }
        const result = new Map(await Promise.all(ids.map(async (id) => [id, await this.cache.get(id)!.promise] as const)));
        // Only public asset metrics are retained; keep memory bounded across catalogs.
        while (this.cache.size > 2000) {this.cache.delete(this.cache.keys().next().value!);}
        const absent = [...result.values()].filter((value) => value === null).length;
        if (absent) {warnings.push(`Нет фундаментальных данных для ${absent} активов. При фильтрации по метрикам они исключены; число совпадений может быть неполным.`);}
        return result;
    }
}
