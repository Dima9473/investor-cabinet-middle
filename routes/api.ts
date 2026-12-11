import Router from "@koa/router";
import { Context } from "koa";

import { createAuthHandlers } from "../controllers/auth";
import { compareCompanies, getCalendar, getCatalog, getFundamentals, getInstrument, getMacroOverview, getMarketOverview, getPriceHistory, getReportHistory } from "../controllers/market";
import {
    getAccounts,
    getAnalytics,
    getCandles,
    getLastPrices,
    getLegacyAccounts,
    getLegacyOperations,
    getOperations,
    getPortfolio,
} from "../controllers/readOnly";
import { SecurityConfig, YandexOAuthConfig } from "../lib/constants/env";
import { CabinetAuth } from "../security/auth";
import { YandexIdentityProvider } from "../utils/services/identity/yandex/client";

type ApiRoutesOptions = {
    auth: CabinetAuth;
    securityConfig: SecurityConfig;
    yandexOAuthConfig: YandexOAuthConfig;
    yandexIdentityProvider: YandexIdentityProvider;
};

const notFound = (ctx: Context): void => {
    ctx.status = 404;
    ctx.body = { error: { code: "NOT_FOUND", message: "Route was not found" } };
};

export default function apiRoutes(options: ApiRoutesOptions): Router {
    const router = new Router();
    const authHandlers = createAuthHandlers({
        auth: options.auth,
        config: options.securityConfig,
        provider: options.yandexIdentityProvider,
        yandexConfig: options.yandexOAuthConfig,
    });

    router.get("/health", (ctx) => {
        ctx.status = 200;
        ctx.body = { status: "ok" };
    });
    router.post("/auth/yandex/start", authHandlers.start);

    if (options.yandexOAuthConfig.flow === "callback") {
        router.get("/auth/yandex/callback", authHandlers.callback);
        router.post("/auth/yandex/complete", notFound);
    } else {
        router.get("/auth/yandex/callback", notFound);
        router.post("/auth/yandex/complete", authHandlers.complete);
    }
    router.post("/auth/login", notFound);
    router.get("/auth/session", authHandlers.session);
    router.post("/auth/logout", authHandlers.logout);
    router.post("/accounts/:bankName", getAccounts);
    router.post("/portfolio/:bankName", getPortfolio);
    router.post("/operations/:bankName", getOperations);
    router.post("/analytics/:bankName", getAnalytics);
    router.post("/market-data/:bankName/last-prices", getLastPrices);
    router.post("/market-data/:bankName/candles", getCandles);
    router.post("/instruments/:bankName/catalog", getCatalog);
    router.post("/instruments/:bankName/detail", getInstrument);
    router.post("/instruments/:bankName/fundamentals", getFundamentals);
    router.post("/instruments/:bankName/compare", compareCompanies);
    router.post("/instruments/:bankName/reports", getReportHistory);
    router.post("/instruments/:bankName/history", getPriceHistory);
    router.post("/calendar/:bankName", getCalendar);
    router.post("/market/:bankName/overview", getMarketOverview);
    router.post("/market/macro", getMacroOverview);
    router.post("/legacy/accounts/:bankName", getLegacyAccounts);
    router.post("/legacy/operations/:bankName", getLegacyOperations);

    return router;
}
