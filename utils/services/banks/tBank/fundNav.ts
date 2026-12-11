import { z } from "zod";

const DAY = 86_400_000;
const observation = z.object({
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    value: z.string().max(64),
});

export const fundNavResponseSchema = z.object({
    status: z.literal("Ok"),
    payload: z.object({ funds: z.array(z.object({
        isin: z.string(),
        name: z.string(),
        ticker: z.string(),
        currency: z.string(),
        metrics: z.array(z.object({
            type: z.string(),
            lastClosedDay: observation,
            previousClosedDay: observation,
        })),
    })) }),
});

export type FundNavResponse = z.infer<typeof fundNavResponseSchema>;

// No interpolation or current-price substitution: only a published, closed valuation day.
export const publishedFundPrice = (response: FundNavResponse, { isin, currency, at }: { isin: string; currency: string; at: number }) => {
    const funds = response.payload.funds.filter((fund) => fund.isin === isin);
    if (funds.length !== 1 || funds[0].currency.toUpperCase() !== currency) {
        throw new Error("УК не подтвердила однозначный ISIN и валюту расчётной стоимости фонда.");
    }
    const fund = funds[0];
    const metrics = fund.metrics.filter((metric) => metric.type === "fairPrice");
    if (metrics.length !== 1) {throw new Error("УК не вернула однозначную расчётную стоимость пая.");}
    const points = [metrics[0].lastClosedDay, metrics[0].previousClosedDay].map((point) => {
        const day = Date.parse(`${point.date}T00:00:00.000Z`);
        if (!Number.isFinite(day) || new Date(day).toISOString().slice(0, 10) !== point.date) {
            throw new Error("УК вернула некорректную дату расчётной стоимости.");
        }
        const numeric = point.value.replace(/ /g, "");
        if (!/^\d{1,18}(?:\.\d{1,9})?$/.test(numeric)) {throw new Error("Некорректная расчётная цена пая.");}
        const [units, decimals = ""] = numeric.split(".");
        const nano = BigInt(units) * 1_000_000_000n + BigInt(decimals.padEnd(9, "0"));
        return { ...point, nano, closedAt: day - 3 * 3_600_000 + DAY };
    });
    if (points[0].date === points[1].date && points[0].nano !== points[1].nano) {
        throw new Error("УК вернула противоречивые цены на одну дату.");
    }
    const point = points.filter((point) => point.nano > 0n && point.closedAt <= at && at - point.closedAt <= 45 * DAY)
        .sort((a, b) => b.closedAt - a.closedAt)[0];
    if (!point) {throw new Error("Нет опубликованной расчётной стоимости фонда перед границей периода (не старше 45 дней).");}
    return { nano: point.nano, date: point.date, ticker: fund.ticker, isin: fund.isin };
};
