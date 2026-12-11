import { isIP } from "node:net";

import { Context, Middleware } from "koa";

import { ApiError } from "../errors/apiError";
import { SecurityConfig } from "../lib/constants/env";

const normalizeIp = (value: string): string => (
    value.startsWith("::ffff:") && isIP(value.slice(7)) === 4 ? value.slice(7) : value
);

const getImmediateIp = (ctx: Context): string => normalizeIp(ctx.req.socket.remoteAddress ?? "");

const isTrustedImmediateProxy = (ctx: Context, config: SecurityConfig): boolean => (
    config.trustedProxyIps.has(getImmediateIp(ctx))
);

const getForwardedClientIp = (ctx: Context): string | undefined => {
    const forwardedFor = ctx.get("X-Forwarded-For");

    if (!forwardedFor || forwardedFor.length > 512) {
        return undefined;
    }

    const addresses = forwardedFor.split(",").map((value) => normalizeIp(value.trim()));

    if (addresses.length !== 1 || isIP(addresses[0]) === 0) {
        return undefined;
    }

    return addresses[0];
};

export const getRateLimitClientIp = (ctx: Context, config: SecurityConfig): string => {
    if (isTrustedImmediateProxy(ctx, config)) {
        return getForwardedClientIp(ctx) ?? getImmediateIp(ctx) ?? "unknown";
    }

    return getImmediateIp(ctx) || "unknown";
};

export const createTransportSecurityMiddleware = (config: SecurityConfig): Middleware => async (ctx, next) => {
    const trustedProxy = isTrustedImmediateProxy(ctx, config);
    const forwardedClientIp = getForwardedClientIp(ctx);
    const forwardedHeaders = Object.keys(ctx.headers).filter((name) => (
        name === "forwarded" || name === "x-real-ip" || name.startsWith("x-forwarded-")
    ));

    if (!trustedProxy && forwardedHeaders.length > 0) {
        throw new ApiError({
            code: "INVALID_FORWARDED_HEADERS",
            message: "Forwarded headers are not accepted from this connection",
            status: 400,
        });
    }

    if (trustedProxy && ctx.get("X-Forwarded-For") && !forwardedClientIp) {
        throw new ApiError({
            code: "INVALID_FORWARDED_HEADERS",
            message: "Forwarded headers are invalid",
            status: 400,
        });
    }

    if (config.mode === "production") {
        const forwardedProto = ctx.get("X-Forwarded-Proto");

        if (trustedProxy && !forwardedClientIp) {
            throw new ApiError({
                code: "INVALID_FORWARDED_HEADERS",
                message: "Forwarded headers are invalid",
                status: 400,
            });
        }

        if (!trustedProxy || forwardedProto !== "https") {
            throw new ApiError({
                code: "HTTPS_REQUIRED",
                message: "HTTPS is required",
                status: 400,
            });
        }
    }

    await next();
};
