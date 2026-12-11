import { Context } from "koa";

import { ApiError } from "../errors/apiError";
import { TBankMarketService } from "../utils/services/banks/tBank/marketService";
import { CbrMacroService } from "../utils/services/macro/cbr";
import {
    calendarRequestSchema, catalogRequestSchema, instrumentRequestSchema,
    marketOverviewRequestSchema, priceHistoryRequestSchema, companyComparisonRequestSchema, reportHistoryRequestSchema,
} from "../zodSchemas/marketRequests";
import { parseBody, respond } from "./readOnly";

// Only public instrument metadata is cached; portfolios are read per request.
let marketService: TBankMarketService | undefined;
const macroService = new CbrMacroService();
const service = (ctx: Context) => {
    if (ctx.params.bankName !== "t-bank") {throw new ApiError({ code: "BANK_NOT_SUPPORTED", message: "Bank is not supported", status: 501 });}
    marketService ??= new TBankMarketService();
    return marketService;
};
export const getCatalog = async (ctx: Context) => {
    const request = parseBody(ctx, catalogRequestSchema);
    respond(ctx, await service(ctx).getCatalog(request));
};
export const getInstrument = async (ctx: Context) => {
    const request = parseBody(ctx, instrumentRequestSchema);
    respond(ctx, await service(ctx).getInstrument(request.instrumentId));
};
export const getFundamentals = async (ctx: Context) => {
    const request = parseBody(ctx, instrumentRequestSchema);
    respond(ctx, await service(ctx).getFundamentals(request.instrumentId));
};
export const compareCompanies = async (ctx: Context) => {
    const request = parseBody(ctx, companyComparisonRequestSchema);
    respond(ctx, await service(ctx).compareCompanies(request.instrumentIds));
};
export const getReportHistory = async (ctx: Context) => {
    const request = parseBody(ctx, reportHistoryRequestSchema);
    respond(ctx, await service(ctx).getReportHistory(request));
};
export const getMacroOverview = async (ctx: Context) => {
    parseBody(ctx, marketOverviewRequestSchema);
    respond(ctx, await macroService.getOverview(), "cbr");
};
export const getPriceHistory = async (ctx: Context) => {
    const request = parseBody(ctx, priceHistoryRequestSchema);
    respond(ctx, await service(ctx).getHistory(request));
};
export const getCalendar = async (ctx: Context) => {
    const request = parseBody(ctx, calendarRequestSchema);
    respond(ctx, await service(ctx).getCalendar(request));
};
export const getMarketOverview = async (ctx: Context) => {
    parseBody(ctx, marketOverviewRequestSchema);
    respond(ctx, await service(ctx).getOverview());
};
