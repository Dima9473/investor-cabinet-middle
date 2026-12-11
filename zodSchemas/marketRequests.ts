import { z } from "zod";

const instrumentId = z.string().trim().min(1).max(128).regex(/^[\w.-]+$/);
const timestamp = z.string().datetime().endsWith("Z");
const periodFields = { from: timestamp, to: timestamp };
const validPeriod = (value: { from: string; to: string }, ctx: z.RefinementCtx) => {
    const days = (Date.parse(value.to) - Date.parse(value.from)) / 86_400_000;
    if (days < 0 || days > 365) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Period must be ordered and no longer than 365 days", path: ["to"] });
    }
};

export const catalogRequestSchema = z.object({
    kind: z.enum(["share", "bond", "etf", "index"]),
    query: z.string().trim().max(100).default(""),
    page: z.number().int().min(1).max(1000).default(1),
    limit: z.number().int().min(1).max(50).default(20),
    currency: z.string().regex(/^[A-Z]{3}$/).optional(),
    sector: z.string().trim().min(1).max(100).optional(),
    focusType: z.string().trim().min(1).max(100).optional(),
    riskLevel: z.enum(["low", "moderate", "high"]).optional(),
    couponType: z.enum(["fixed", "floating"]).optional(),
    maturityBefore: z.string().date().optional(),
    maxPe: z.number().finite().positive().max(10000).optional(),
    minDividendYield: z.number().finite().min(0).max(1000).optional(),
    maxDebtEbitda: z.number().finite().positive().max(1000).optional(),
    fundamentals: z.boolean().optional(),
    sort: z.enum(["name", "pe", "dividendYield", "debtEbitda"]).optional(),
    direction: z.enum(["asc", "desc"]).optional(),
}).strict().superRefine((value, ctx) => {
    const stockOnly = value.fundamentals || value.maxPe !== undefined || value.minDividendYield !== undefined || value.maxDebtEbitda !== undefined || (value.sort && value.sort !== "name");
    const bondOnly = value.riskLevel || value.couponType || value.maturityBefore;
    if ((stockOnly && value.kind !== "share") || (bondOnly && value.kind !== "bond") || (value.focusType && value.kind !== "etf")) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Filters do not apply to the selected instrument kind" });
    }
});
export const instrumentRequestSchema = z.object({ instrumentId }).strict();
export const priceHistoryRequestSchema = z.object({ instrumentId, ...periodFields }).strict().superRefine(validPeriod);
export const calendarRequestSchema = z.union([
    z.object({ mode: z.literal("portfolio"), accountId: z.string().trim().min(1).max(128), ...periodFields }).strict(),
    z.object({ mode: z.literal("portfolio"), scope: z.literal("all"), ...periodFields }).strict(),
    z.object({ mode: z.literal("instruments"), instrumentIds: z.array(instrumentId).min(1).max(20), ...periodFields }).strict(),
]).superRefine(validPeriod);
export const marketOverviewRequestSchema = z.object({}).strict();
export const companyComparisonRequestSchema = z.object({
    instrumentIds: z.array(instrumentId).min(2).max(4).refine((ids) => new Set(ids).size === ids.length, "Choose distinct instruments"),
}).strict();
export const reportHistoryRequestSchema = z.object({ instrumentId, ...periodFields }).strict().superRefine((value, ctx) => {
    const days = (Date.parse(value.to) - Date.parse(value.from)) / 86_400_000;
    if (days < 0 || days > 1830 || Date.parse(value.to) > Date.now() + 60_000) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Historical period must be ordered, not in the future, and at most five years", path: ["to"] });
    }
});

export type CatalogRequest = z.infer<typeof catalogRequestSchema>;
export type CalendarRequest = z.infer<typeof calendarRequestSchema>;
export type PriceHistoryRequest = z.infer<typeof priceHistoryRequestSchema>;
export type ReportHistoryRequest = z.infer<typeof reportHistoryRequestSchema>;
