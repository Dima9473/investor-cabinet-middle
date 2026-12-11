import { Context } from "koa";

import {
    LogoutResponse,
    SessionResponse,
    YandexOAuthCompleteResponse,
    YandexOAuthStartResponse,
} from "../contracts/auth";
import { ApiError } from "../errors/apiError";
import { SecurityConfig, YandexOAuthConfig } from "../lib/constants/env";
import { CabinetAuth, getAuthenticatedSession } from "../security/auth";
import { getRateLimitClientIp } from "../security/network";
import { YandexIdentityProvider, YandexProviderError } from "../utils/services/identity/yandex/client";
import {
    yandexOAuthCallbackQuerySchema,
    yandexOAuthCompleteRequestSchema,
    yandexOAuthStartRequestSchema,
} from "../zodSchemas/authRequests";

type RequestWithBody = Context["request"] & { body?: unknown };

type OAuthErrorCode = "access_denied" | "cancelled" | "invalid_callback" | "provider_unavailable";

type AuthHandlers = {
    callback: (ctx: Context) => Promise<void>;
    complete: (ctx: Context) => Promise<void>;
    logout: (ctx: Context) => void;
    session: (ctx: Context) => void;
    start: (ctx: Context) => void;
};

type AuthHandlerOptions = {
    auth: CabinetAuth;
    config: SecurityConfig;
    provider: YandexIdentityProvider;
    yandexConfig: YandexOAuthConfig;
};

const internalAuthPaths = new Set([
    "/auth/login",
    "/auth/logout",
    "/auth/session",
    "/auth/yandex/callback",
    "/auth/yandex/complete",
    "/auth/yandex/start",
]);

const invalidRequest = (): ApiError => new ApiError({
    code: "INVALID_REQUEST",
    message: "Request body is invalid",
    status: 400,
});

const invalidOAuthFlow = (): ApiError => new ApiError({
    code: "OAUTH_FLOW_INVALID",
    message: "OAuth flow is invalid or has expired",
    status: 400,
});

const invalidOAuthCode = (): ApiError => new ApiError({
    code: "OAUTH_CODE_INVALID",
    message: "OAuth verification code is invalid or has expired",
    status: 400,
});

const authAccessDenied = (): ApiError => new ApiError({
    code: "AUTH_ACCESS_DENIED",
    message: "Access is denied",
    status: 403,
});

const authProviderUnavailable = (): ApiError => new ApiError({
    code: "AUTH_PROVIDER_UNAVAILABLE",
    message: "Authentication provider is unavailable",
    status: 502,
});

const hasControlCharacter = (value: string): boolean => Array.from(value).some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return codePoint < 32 || codePoint === 127;
});

const normalizeReturnTo = (rawValue: string | undefined, publicOrigin: string): string => {
    const value = rawValue ?? "/";

    if (
        !value.startsWith("/")
        || value.startsWith("//")
        || value.includes("\\")
        || value.includes("#")
        || /%2f|%5c/i.test(value)
        || hasControlCharacter(value)
    ) {
        throw invalidRequest();
    }

    const url = new URL(value, `${publicOrigin}/`);

    const firstPathSegment = url.pathname.split("/")[1].toLowerCase();

    if (
        url.origin !== publicOrigin
        || Boolean(url.hash)
        || firstPathSegment === "api"
        || internalAuthPaths.has(url.pathname)
    ) {
        throw invalidRequest();
    }

    return `${url.pathname}${url.search}`;
};

const buildReturnUrl = (
    publicOrigin: string,
    returnTo: string,
    errorCode?: OAuthErrorCode,
): string => {
    const url = new URL(returnTo, `${publicOrigin}/`);

    if (errorCode) {
        url.searchParams.set("auth_error", errorCode);
    }

    return url.toString();
};

const appendCookies = (ctx: Context, cookies: readonly string[]): void => {
    for (const cookie of cookies) {
        ctx.append("Set-Cookie", cookie);
    }
};

const redirect = (ctx: Context, location: string): void => {
    ctx.set("Location", location);
    ctx.status = 303;
};

export const createAuthHandlers = ({
    auth,
    config,
    provider,
    yandexConfig,
}: AuthHandlerOptions): AuthHandlers => ({
    callback: async (ctx) => {
        const parsed = yandexOAuthCallbackQuerySchema.safeParse(ctx.query);

        if (!parsed.success) {
            redirect(ctx, buildReturnUrl(config.publicOrigin, "/", "invalid_callback"));
            return;
        }

        const transaction = auth.consumeOAuthTransaction({
            cookieHeader: ctx.get("Cookie"),
            flow: "callback",
            state: parsed.data.state,
        });

        if (!transaction) {
            redirect(ctx, buildReturnUrl(config.publicOrigin, "/", "invalid_callback"));
            return;
        }

        const flowCookie = auth.clearOAuthCookie(parsed.data.state);

        if (parsed.data.error) {
            appendCookies(ctx, [flowCookie]);
            redirect(
                ctx,
                buildReturnUrl(
                    config.publicOrigin,
                    transaction.returnTo,
                    parsed.data.error === "access_denied" ? "cancelled" : "provider_unavailable",
                ),
            );
            return;
        }

        try {
            const identity = await provider.authenticate({
                code: parsed.data.code ?? "",
                codeVerifier: transaction.codeVerifier,
            });
            const result = auth.completeOAuthLogin(transaction, identity);

            if (!result) {
                appendCookies(ctx, [flowCookie]);
                redirect(ctx, buildReturnUrl(config.publicOrigin, transaction.returnTo, "access_denied"));
                return;
            }

            appendCookies(ctx, [result.cookie, flowCookie, ...result.oauthCookiesToClear]);
            redirect(ctx, buildReturnUrl(config.publicOrigin, transaction.returnTo));
        } catch {
            appendCookies(ctx, [flowCookie]);
            redirect(ctx, buildReturnUrl(config.publicOrigin, transaction.returnTo, "provider_unavailable"));
        }
    },
    complete: async (ctx) => {
        const parsed = yandexOAuthCompleteRequestSchema.safeParse((ctx.request as RequestWithBody).body);

        if (!parsed.success) {
            throw invalidRequest();
        }

        const transaction = auth.consumeOAuthTransaction({
            cookieHeader: ctx.get("Cookie"),
            flow: "manual-code",
            state: parsed.data.flowId,
        });

        if (!transaction) {
            ctx.set("Set-Cookie", auth.clearOAuthCookie(parsed.data.flowId));
            throw invalidOAuthFlow();
        }

        appendCookies(ctx, [auth.clearOAuthCookie(parsed.data.flowId)]);
        let identity;

        try {
            identity = await provider.authenticate({
                code: parsed.data.code,
                codeVerifier: transaction.codeVerifier,
            });
        } catch (error) {
            if (error instanceof YandexProviderError && error.reason === "authorization-code-invalid") {
                throw invalidOAuthCode();
            }

            throw authProviderUnavailable();
        }

        const result = auth.completeOAuthLogin(transaction, identity);

        if (!result) {
            throw authAccessDenied();
        }

        const response: YandexOAuthCompleteResponse = { data: result.session };
        appendCookies(ctx, [result.cookie, ...result.oauthCookiesToClear]);
        ctx.status = 200;
        ctx.body = response;
    },
    logout: (ctx) => {
        const oauthCookiesToClear = auth.logout(getAuthenticatedSession(ctx));
        const response: LogoutResponse = { data: { authenticated: false } };
        appendCookies(ctx, [auth.clearCookie(), ...oauthCookiesToClear]);
        ctx.status = 200;
        ctx.body = response;
    },
    session: (ctx) => {
        const response: SessionResponse = { data: auth.toPublicSession(getAuthenticatedSession(ctx)) };
        ctx.status = 200;
        ctx.body = response;
    },
    start: (ctx) => {
        const parsed = yandexOAuthStartRequestSchema.safeParse((ctx.request as RequestWithBody).body ?? {});

        if (!parsed.success) {
            throw invalidRequest();
        }

        const result = auth.beginOAuth({
            clientIp: getRateLimitClientIp(ctx, config),
            cookieHeader: ctx.get("Cookie"),
            returnTo: normalizeReturnTo(parsed.data.returnTo, config.publicOrigin),
        });
        const authorizationUrl = provider.createAuthorizationUrl({
            codeChallenge: result.codeChallenge,
            state: result.state,
        });
        const response: YandexOAuthStartResponse = yandexConfig.flow === "callback"
            ? { data: { authorizationUrl, completionMode: "redirect" } }
            : {
                data: {
                    authorizationUrl,
                    completionMode: "manual-code",
                    flowId: result.state,
                },
            };
        ctx.set("Set-Cookie", result.cookie);
        ctx.status = 200;
        ctx.body = response;
    },
});
