import { z } from "zod";

import { moneyValueSchema } from "./schemas";

const timestamp = z.string().datetime({ offset: true }).optional();
export const marketInstrumentSchema = z.object({
    uid: z.string().min(1),
    name: z.string().min(1),
    ticker: z.string().min(1),
    figi: z.string().optional(),
    isin: z.string().optional(),
    currency: z.string().optional(),
    instrumentType: z.string().optional(),
    instrumentKind: z.string().optional(),
    lot: z.number().int().nonnegative().optional(),
    sector: z.string().optional(),
    exchange: z.string().optional(),
    countryOfRiskName: z.string().optional(),
    maturityDate: timestamp,
    nominal: moneyValueSchema.optional(),
    aciValue: moneyValueSchema.optional(),
    assetUid: z.string().optional(),
    riskLevel: z.string().optional(),
    couponQuantityPerYear: z.number().int().nonnegative().optional(),
    floatingCouponFlag: z.boolean().optional(),
    perpetualFlag: z.boolean().optional(),
    amortizationFlag: z.boolean().optional(),
    focusType: z.string().optional(),
}).passthrough();
export const marketInstrumentResponseSchema = z.object({ instrument: marketInstrumentSchema });
export const catalogResponseSchema = z.object({ instruments: z.array(marketInstrumentSchema).max(25000).default([]) });
export const dividendsResponseSchema = z.object({ dividends: z.array(z.object({
    dividendNet: moneyValueSchema.optional(),
    recordDate: timestamp,
    paymentDate: timestamp,
    lastBuyDate: timestamp,
    declaredDate: timestamp,
    dividendType: z.string().optional(),
})).default([]) });
export const couponsResponseSchema = z.object({ events: z.array(z.object({
    couponDate: timestamp,
    couponNumber: z.union([z.string(), z.number()]).optional(),
    fixDate: timestamp,
    payOneBond: moneyValueSchema.optional(),
    couponType: z.string().optional(),
})).default([]) });
export const bondEventsResponseSchema = z.object({ events: z.array(z.object({
    eventDate: timestamp,
    eventNumber: z.union([z.string(), z.number()]).optional(),
    eventType: z.string().optional(),
    payDate: timestamp,
    fixDate: timestamp,
    payOneBond: moneyValueSchema.optional(),
})).default([]) });
export const reportsResponseSchema = z.object({ events: z.array(z.object({
    instrumentId: z.string().optional(),
    reportDate: timestamp,
    periodYear: z.number().int().optional(),
    periodNum: z.number().int().optional(),
    periodType: z.string().optional(),
})).default([]) });
export type RawMarketInstrument = z.infer<typeof marketInstrumentSchema>;

const metric = z.number().finite().optional();
export const fundamentalsResponseSchema = z.object({
    fundamentals: z.array(z.object({
        assetUid: z.string().min(1),
        currency: z.string().optional(),
        fiscalPeriodStartDate: timestamp,
        fiscalPeriodEndDate: timestamp,
        marketCapitalization: metric, revenueTtm: metric, ebitdaTtm: metric,
        netIncomeTtm: metric, epsTtm: metric, peRatioTtm: metric,
        priceToSalesTtm: metric, priceToBookTtm: metric, evToEbitdaMrq: metric,
        totalDebtToEbitdaMrq: metric, dividendYieldDailyTtm: metric,
        roe: metric, roa: metric,
    })).default([]),
});
