import { bodyParser } from "@koa/bodyparser";
import Koa, { Middleware } from "koa";

import { ApiError } from "./errors/apiError";
import { getRuntimeConfig, RuntimeConfig, SecurityConfig } from "./lib/constants/env";
import apiRoutes from "./routes/api";
import { CabinetAuth } from "./security/auth";
import { createTransportSecurityMiddleware } from "./security/network";
import { YandexIdentityProvider, YandexOAuthClient } from "./utils/services/identity/yandex/client";

const unsafeMethods = new Set(["DELETE", "PATCH", "POST", "PUT"]);

export type AppDependencies = {
    yandexIdentityProvider?: YandexIdentityProvider;
};

const createSecurityHeadersMiddleware = (config: SecurityConfig): Middleware => async (ctx, next) => {
    ctx.set("Cache-Control", "no-store, private");
    ctx.set("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    ctx.set("Expires", "0");
    ctx.set("Pragma", "no-cache");
    ctx.set("Referrer-Policy", "no-referrer");
    ctx.set("X-Content-Type-Options", "nosniff");
    ctx.set("X-Frame-Options", "DENY");

    if (config.mode === "production") {
        ctx.set("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    }

    await next();
};

const errorMiddleware: Middleware = async (ctx, next) => {
    try {
        await next();

        if (ctx.status === 404 && !ctx.body) {
            ctx.body = { error: { code: "NOT_FOUND", message: "Route was not found" } };
        }
    } catch (error) {
        const status = typeof error === "object" && error !== null && "status" in error && typeof error.status === "number"
            ? error.status
            : 500;
        const apiError = error instanceof ApiError
            ? error
            : new ApiError({
                code: status >= 400 && status < 500 ? "INVALID_REQUEST" : "INTERNAL_ERROR",
                message: status >= 400 && status < 500 ? "Request is invalid" : "Internal server error",
                status,
            });
        ctx.status = apiError.status;
        ctx.body = {
            error: {
                code: apiError.code,
                ...(apiError.details === undefined ? {} : { details: apiError.details }),
                message: apiError.message,
            },
        };
    }
};

const safeLogger: Middleware = async (ctx, next) => {
    const startedAt = Date.now();
    await next();
    console.info(`${ctx.method} ${ctx.path} ${ctx.status} ${Date.now() - startedAt}ms`);
};

const createOriginMiddleware = (config: SecurityConfig): Middleware => async (ctx, next) => {
    const origin = ctx.get("Origin");
    const fetchSite = ctx.get("Sec-Fetch-Site");
    const unsafeRequest = unsafeMethods.has(ctx.method);
    const preflight = ctx.method === "OPTIONS";
    const yandexCallback = ctx.method === "GET" && ctx.path === "/auth/yandex/callback";
    ctx.vary("Origin");
    ctx.vary("Sec-Fetch-Site");

    if (
        (!yandexCallback && fetchSite === "cross-site")
        || (!yandexCallback && origin && origin !== config.publicOrigin)
        || ((unsafeRequest || preflight) && (!origin || origin === "null"))
    ) {
        throw new ApiError({
            code: "ORIGIN_NOT_ALLOWED",
            message: "Request origin is not allowed",
            status: 403,
        });
    }

    if (origin === config.publicOrigin) {
        ctx.set("Access-Control-Allow-Credentials", "true");
        ctx.set("Access-Control-Allow-Origin", config.publicOrigin);
    }

    if (preflight) {
        const requestedMethod = ctx.get("Access-Control-Request-Method");
        const requestedHeaders = ctx.get("Access-Control-Request-Headers")
            .split(",")
            .map((header) => header.trim().toLowerCase())
            .filter(Boolean);
        const allowedHeaders = new Set(["content-type", "x-csrf-token"]);

        if (!new Set(["GET", "HEAD", "POST"]).has(requestedMethod) || requestedHeaders.some((header) => !allowedHeaders.has(header))) {
            throw new ApiError({
                code: "ORIGIN_NOT_ALLOWED",
                message: "CORS preflight is not allowed",
                status: 403,
            });
        }

        ctx.set("Access-Control-Allow-Headers", "Content-Type, X-CSRF-Token");
        ctx.set("Access-Control-Allow-Methods", "GET, HEAD, POST, OPTIONS");
        ctx.set("Access-Control-Max-Age", "600");
        ctx.status = 204;
        return;
    }

    if (unsafeRequest && !ctx.is("application/json")) {
        throw new ApiError({
            code: "UNSUPPORTED_MEDIA_TYPE",
            message: "Content-Type must be application/json",
            status: 415,
        });
    }

    await next();
};

export const createApp = (
    runtimeConfig: RuntimeConfig = getRuntimeConfig(),
    dependencies: AppDependencies = {},
): Koa => {
    const app = new Koa();
    const auth = new CabinetAuth(runtimeConfig.security, runtimeConfig.yandexOAuth);
    const yandexIdentityProvider = dependencies.yandexIdentityProvider
        ?? new YandexOAuthClient(runtimeConfig.yandexOAuth);
    const router = apiRoutes({
        auth,
        securityConfig: runtimeConfig.security,
        yandexOAuthConfig: runtimeConfig.yandexOAuth,
        yandexIdentityProvider,
    });
    app.proxy = false;

    app.use(createSecurityHeadersMiddleware(runtimeConfig.security));
    app.use(safeLogger);
    app.use(errorMiddleware);
    app.use(createTransportSecurityMiddleware(runtimeConfig.security));
    app.use(createOriginMiddleware(runtimeConfig.security));
    app.use(bodyParser({ enableTypes: ["json"], jsonLimit: "64kb" }));
    app.use(auth.middleware());
    app.use(router.routes());
    app.use(router.allowedMethods());

    return app;
};

if (require.main === module) {
    try {
        const runtimeConfig = getRuntimeConfig();
        createApp(runtimeConfig).listen(runtimeConfig.security.port, runtimeConfig.security.host, () => {
            console.log(`Investor cabinet middle is listening in ${runtimeConfig.security.mode} mode`);
        });
    } catch {
        console.error("Investor cabinet middle failed to start because its configuration is invalid");
        process.exitCode = 1;
    }
}
