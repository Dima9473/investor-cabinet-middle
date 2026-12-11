import { Agent } from "node:https";
import { rootCertificates } from "node:tls";

import axios from "axios";
import { z } from "zod";

import { ApiError } from "../../../../errors/apiError";
import { TBankConfig } from "../../../../lib/constants/env";
import { CatalogKind } from "../../../../contracts/market";
import { fundNavResponseSchema } from "./fundNav";
import {
    bondEventsResponseSchema,
    catalogResponseSchema,
    couponsResponseSchema,
    dividendsResponseSchema,
    fundamentalsResponseSchema,
    marketInstrumentResponseSchema,
    reportsResponseSchema,
} from "./marketSchemas";
import {
    accountsResponseSchema,
    candlesResponseSchema,
    instrumentResponseSchema,
    lastPricesResponseSchema,
    operationsByCursorResponseSchema,
    portfolioResponseSchema,
    positionsResponseSchema,
    accruedInterestsResponseSchema,
    currenciesResponseSchema,
    withdrawLimitsResponseSchema,
} from "./schemas";

type PostOptions<TSchema extends z.ZodTypeAny> = {
    body: unknown;
    endpoint: TBankEndpoint;
    schema: TSchema;
    maxResponseBytes?: number;
};

type TBankEndpoint =
    | "InstrumentsService/Shares"
    | "InstrumentsService/Bonds"
    | "InstrumentsService/Etfs"
    | "InstrumentsService/Indicatives"
    | "InstrumentsService/ShareBy"
    | "InstrumentsService/BondBy"
    | "InstrumentsService/EtfBy"
    | "InstrumentsService/GetDividends"
    | "InstrumentsService/GetBondCoupons"
    | "InstrumentsService/GetBondEvents"
    | "InstrumentsService/GetAssetReports"
    | "InstrumentsService/GetAssetFundamentals"
    | "InstrumentsService/GetInstrumentBy"
    | "InstrumentsService/GetAccruedInterests"
    | "InstrumentsService/Currencies"
    | "MarketDataService/GetCandles"
    | "MarketDataService/GetLastPrices"
    | "OperationsService/GetOperationsByCursor"
    | "OperationsService/GetPortfolio"
    | "OperationsService/GetPositions"
    | "OperationsService/GetWithdrawLimits"
    | "UsersService/GetAccounts";

export type TBankOperationsRequest = {
    accountId: string;
    cursor?: string;
    from?: string;
    limit?: number;
    operationTypes?: string[];
    state?: string;
    to?: string;
    withoutCommissions?: boolean;
    withoutOvernights?: boolean;
    withoutTrades?: boolean;
};

export type TBankCandlesRequest = {
    from: string;
    instrumentId: string;
    interval: string;
    limit?: number;
    to: string;
};

const mapUpstreamError = (error: unknown): ApiError => {
    if (!axios.isAxiosError(error)) {
        return new ApiError({
            code: "TBANK_UNAVAILABLE",
            message: "T-Bank API is unavailable",
            status: 502,
        });
    }

    const upstreamStatus = error.response?.status;

    if (upstreamStatus === 400) {
        return new ApiError({ code: "TBANK_BAD_REQUEST", message: "T-Bank rejected the request", status: 400 });
    }

    if (upstreamStatus === 401 || upstreamStatus === 403) {
        return new ApiError({ code: "TBANK_AUTH_FAILED", message: "T-Bank authentication failed", status: 502 });
    }

    if (upstreamStatus === 404) {
        return new ApiError({ code: "TBANK_RESOURCE_NOT_FOUND", message: "T-Bank resource was not found", status: 404 });
    }

    if (upstreamStatus === 429) {
        return new ApiError({ code: "TBANK_RATE_LIMITED", message: "T-Bank request limit was reached", status: 503 });
    }

    return new ApiError({ code: "TBANK_UNAVAILABLE", message: "T-Bank API is unavailable", status: 502 });
};

export class TBankClient {
    private readonly config: TBankConfig;
    private readonly httpsAgent?: Agent;

    constructor(config: TBankConfig) {
        this.config = config;
        this.httpsAgent = config.caCertificate
            ? new Agent({
                ca: [...rootCertificates, config.caCertificate],
                rejectUnauthorized: true,
            })
            : undefined;
    }

    private async post<TSchema extends z.ZodTypeAny>(options: PostOptions<TSchema>): Promise<z.output<TSchema>> {
        const headers: Record<string, string> = {
            Accept: "application/json",
            Authorization: `Bearer ${this.config.token}`,
            "Content-Type": "application/json",
        };

        if (this.config.appName) {
            headers["x-app-name"] = this.config.appName;
        }

        try {
            const [service, method] = options.endpoint.split("/");
            const response = await axios.post(
                `${this.config.apiBaseUrl}.${service}/${method}`,
                options.body,
                {
                    headers,
                    httpsAgent: this.httpsAgent,
                    maxBodyLength: 1_048_576,
                    maxContentLength: options.maxResponseBytes ?? 10_485_760,
                    maxRedirects: 0,
                    proxy: false,
                    responseType: "json",
                    timeout: this.config.timeoutMs,
                },
            );
            const parsed = options.schema.safeParse(response.data);

            if (!parsed.success) {
                throw new ApiError({
                    code: "TBANK_INVALID_RESPONSE",
                    details: parsed.error.issues.map((issue) => ({ message: issue.message, path: issue.path })),
                    message: "T-Bank returned an unexpected response",
                    status: 502,
                });
            }

            return parsed.data;
        } catch (error) {
            if (error instanceof ApiError) {
                throw error;
            }

            throw mapUpstreamError(error);
        }
    }

    getAccounts() {
        return this.post({
            body: { status: "ACCOUNT_STATUS_ALL" },
            endpoint: "UsersService/GetAccounts",
            schema: accountsResponseSchema,
        });
    }

    getPortfolio(accountId: string) {
        return this.post({
            body: { accountId, currency: "RUB" },
            endpoint: "OperationsService/GetPortfolio",
            schema: portfolioResponseSchema,
        });
    }

    getWithdrawLimits(accountId: string) {
        return this.post({
            body: { accountId },
            endpoint: "OperationsService/GetWithdrawLimits",
            schema: withdrawLimitsResponseSchema,
        });
    }

    getPositions(accountId: string) {
        return this.post({ body: { accountId }, endpoint: "OperationsService/GetPositions", schema: positionsResponseSchema });
    }

    getAccruedInterests(instrumentId: string, from: string, to: string) {
        return this.post({ body: { instrumentId, from, to }, endpoint: "InstrumentsService/GetAccruedInterests", schema: accruedInterestsResponseSchema });
    }

    getCurrencies() {
        return this.post({ body: { instrumentStatus: "INSTRUMENT_STATUS_ALL" }, endpoint: "InstrumentsService/Currencies", schema: currenciesResponseSchema });
    }

    async getFundNav() {
        try {
            // Public fund-wide data only. Never forward the investment token or account/session information.
            const response = await axios.get("https://api-invest-gw.tinkoff.ru/capital/funds/v1/portfolio/dynamic", {
                headers: { Accept: "application/json", Authorization: undefined, Cookie: undefined },
                httpsAgent: this.httpsAgent,
                maxContentLength: 2_097_152,
                maxRedirects: 0,
                proxy: false,
                responseType: "json",
                timeout: this.config.timeoutMs,
            });
            const parsed = fundNavResponseSchema.safeParse(response.data);
            if (!parsed.success) {throw new Error("invalid fund data");}
            return parsed.data;
        } catch {
            throw new Error("Не удалось подтвердить опубликованные расчётные стоимости паёв на официальном API Т-Капитала.");
        }
    }

    getOperationsByCursor(request: TBankOperationsRequest) {
        return this.post({
            body: request,
            endpoint: "OperationsService/GetOperationsByCursor",
            schema: operationsByCursorResponseSchema,
        });
    }

    getCandles(request: TBankCandlesRequest) {
        return this.post({
            body: request,
            endpoint: "MarketDataService/GetCandles",
            schema: candlesResponseSchema,
        });
    }

    getLastPrices(instrumentIds: string[]) {
        return this.post({
            body: { instrumentId: instrumentIds },
            endpoint: "MarketDataService/GetLastPrices",
            schema: lastPricesResponseSchema,
        });
    }

    getInstrument(instrumentId: string) {
        return this.post({
            body: { classCode: "", id: instrumentId, idType: "INSTRUMENT_ID_TYPE_ID" },
            endpoint: "InstrumentsService/GetInstrumentBy",
            schema: instrumentResponseSchema,
        });
    }

    getCatalog(kind: CatalogKind) {
        const endpoints = {
            bond: "InstrumentsService/Bonds",
            etf: "InstrumentsService/Etfs",
            index: "InstrumentsService/Indicatives",
            share: "InstrumentsService/Shares",
        } as const;
        return this.post({
            body: kind === "index" ? {} : { instrumentStatus: "INSTRUMENT_STATUS_ALL" },
            endpoint: endpoints[kind],
            schema: catalogResponseSchema,
            maxResponseBytes: 33_554_432,
        });
    }

    getInstrumentProfile(instrumentId: string, kind: "share" | "bond" | "etf") {
        const endpoints = { bond: "InstrumentsService/BondBy", etf: "InstrumentsService/EtfBy", share: "InstrumentsService/ShareBy" } as const;
        return this.post({
            body: { id: instrumentId, idType: "INSTRUMENT_ID_TYPE_UID" },
            endpoint: endpoints[kind],
            schema: marketInstrumentResponseSchema,
        });
    }

    getMarketInstrument(instrumentId: string) {
        return this.post({
            body: { id: instrumentId, idType: "INSTRUMENT_ID_TYPE_UID" },
            endpoint: "InstrumentsService/GetInstrumentBy",
            schema: marketInstrumentResponseSchema,
        });
    }

    getDividends(instrumentId: string, from: string, to: string) {
        return this.post({ body: { instrumentId, from, to }, endpoint: "InstrumentsService/GetDividends", schema: dividendsResponseSchema });
    }

    getBondCoupons(instrumentId: string, from: string, to: string) {
        return this.post({ body: { instrumentId, from, to }, endpoint: "InstrumentsService/GetBondCoupons", schema: couponsResponseSchema });
    }

    getBondEvents(instrumentId: string, from: string, to: string) {
        return this.post({ body: { instrumentId, from, to, type: "EVENT_TYPE_MTY" }, endpoint: "InstrumentsService/GetBondEvents", schema: bondEventsResponseSchema });
    }

    getAssetReports(instrumentId: string, from: string, to: string) {
        return this.post({ body: { instrumentId, from, to }, endpoint: "InstrumentsService/GetAssetReports", schema: reportsResponseSchema });
    }

    getAssetFundamentals(assets: string[]) {
        return this.post({ body: { assets }, endpoint: "InstrumentsService/GetAssetFundamentals", schema: fundamentalsResponseSchema });
    }
}
