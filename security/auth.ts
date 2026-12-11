import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import { Context, Middleware } from "koa";

import { AuthSessionData, CabinetRole } from "../contracts/auth";
import { ApiError } from "../errors/apiError";
import { SecurityConfig, YandexOAuthConfig, YandexOAuthFlow } from "../lib/constants/env";
import { YandexIdentity } from "../utils/services/identity/yandex/client";

const ABSOLUTE_SESSION_MS = 8 * 60 * 60 * 1_000;
const IDLE_SESSION_MS = 30 * 60 * 1_000;
const CLEANUP_INTERVAL_MS = 60 * 1_000;
const EXPIRED_MARKER_MS = 10 * 60 * 1_000;
const OAUTH_TRANSACTION_MS = 10 * 60 * 1_000;
const OAUTH_START_WINDOW_MS = 15 * 60 * 1_000;
const MAX_OAUTH_START_ATTEMPTS = 5;
const MAX_OAUTH_RATE_ENTRIES = 2_048;
const MAX_OAUTH_TRANSACTIONS = 256;
const MAX_SESSIONS = 256;

type SessionRecord = {
    createdAt: number;
    csrfToken: string;
    displayName: string;
    id: string;
    lastSeenAt: number;
    role: CabinetRole;
    yandexUserId: string;
};

type OAuthRateEntry = {
    attempts: number;
    resetAt: number;
};

export type OAuthTransaction = {
    clientIp: string;
    cookieNonce: string;
    codeVerifier: string;
    expiresAt: number;
    flow: YandexOAuthFlow;
    priorSessionId?: string;
    returnTo: string;
};

export type AuthenticatedSession = SessionRecord;

export type LoginResult = {
    cookie: string;
    oauthCookiesToClear: string[];
    session: AuthSessionData;
};

export type OAuthStartResult = {
    codeChallenge: string;
    cookie: string;
    state: string;
};

type AuthenticationResult =
    | { kind: "expired" }
    | { kind: "invalid" }
    | { kind: "missing" }
    | { kind: "valid"; session: SessionRecord };

type BeginOAuthInput = {
    clientIp: string;
    cookieHeader: string;
    returnTo: string;
};

type ConsumeOAuthInput = {
    cookieHeader: string;
    flow: YandexOAuthFlow;
    state: string;
};

type CookieOptions = {
    maxAgeSeconds: number;
    name: string;
    sameSite: "Lax" | "Strict";
    value: string;
};

const getCookieValue = (cookieHeader: string, cookieName: string): string | undefined => {
    if (!cookieHeader || cookieHeader.length > 8_192) {
        return undefined;
    }

    const values = cookieHeader
        .split(";")
        .map((part) => part.trim())
        .filter((part) => part.startsWith(`${cookieName}=`))
        .map((part) => part.slice(cookieName.length + 1));

    return values.length === 1 ? values[0] : undefined;
};

const getSessionExpiry = (session: SessionRecord): number => Math.min(
    session.createdAt + ABSOLUTE_SESSION_MS,
    session.lastSeenAt + IDLE_SESSION_MS,
);

export const getAuthenticatedSession = (ctx: Context): AuthenticatedSession => {
    const session = (ctx.state as { authSession?: AuthenticatedSession }).authSession;

    if (!session) {
        throw new ApiError({ code: "AUTH_REQUIRED", message: "Authentication is required", status: 401 });
    }

    return session;
};

export class CabinetAuth {
    private readonly config: SecurityConfig;
    private readonly expiredSessionIds = new Map<string, number>();
    private readonly oauthCookiePrefix: string;
    private readonly oauthRates = new Map<string, OAuthRateEntry>();
    private readonly oauthTransactions = new Map<string, OAuthTransaction>();
    private readonly sessionCookieName: string;
    private readonly sessions = new Map<string, SessionRecord>();
    private readonly yandexConfig: YandexOAuthConfig;
    private readonly cleanupTimer: NodeJS.Timeout;

    constructor(config: SecurityConfig, yandexConfig: YandexOAuthConfig) {
        this.config = config;
        this.yandexConfig = yandexConfig;
        this.oauthCookiePrefix = config.mode === "production" ? "__Host-investor_oauth_" : "investor_oauth_";
        this.sessionCookieName = config.mode === "production" ? "__Host-investor_session" : "investor_session";
        this.cleanupTimer = setInterval(() => this.cleanup(Date.now()), CLEANUP_INTERVAL_MS);
        this.cleanupTimer.unref();
    }

    private digest(purpose: "csrf-token" | "oauth-cookie" | "session-signature", value: string): Buffer {
        return createHmac("sha256", this.config.sessionSecret)
            .update(purpose)
            .update("\0")
            .update(value)
            .digest();
    }

    private valuesMatch(
        purpose: "csrf-token" | "oauth-cookie" | "session-signature",
        left: string,
        right: string,
    ): boolean {
        return timingSafeEqual(this.digest(purpose, left), this.digest(purpose, right));
    }

    private signSessionId(sessionId: string): string {
        return this.digest("session-signature", sessionId).toString("base64url");
    }

    private parseSignedSessionId(cookieHeader: string): string | undefined {
        const cookieValue = getCookieValue(cookieHeader, this.sessionCookieName);

        if (!cookieValue || cookieValue.length > 256) {
            return undefined;
        }

        const parts = cookieValue.split(".");

        if (parts.length !== 2 || !/^[A-Za-z0-9_-]{43}$/.test(parts[0]) || !/^[A-Za-z0-9_-]{43}$/.test(parts[1])) {
            return undefined;
        }

        const expectedSignature = this.signSessionId(parts[0]);

        return this.valuesMatch("session-signature", parts[1], expectedSignature) ? parts[0] : undefined;
    }

    private serializeCookie(options: CookieOptions): string {
        const attributes = [
            `${options.name}=${options.value}`,
            "Path=/",
            "HttpOnly",
            `SameSite=${options.sameSite}`,
            `Max-Age=${options.maxAgeSeconds}`,
        ];

        if (this.config.mode === "production") {
            attributes.push("Secure");
        }

        return attributes.join("; ");
    }

    clearCookie(): string {
        return `${this.serializeCookie({
            maxAgeSeconds: 0,
            name: this.sessionCookieName,
            sameSite: "Strict",
            value: "",
        })}; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
    }

    private getOAuthCookieName(state: string): string {
        return `${this.oauthCookiePrefix}${state.slice(0, 16)}`;
    }

    clearOAuthCookie(state: string): string {
        return `${this.serializeCookie({
            maxAgeSeconds: 0,
            name: this.getOAuthCookieName(state),
            sameSite: this.yandexConfig.flow === "manual-code" ? "Strict" : "Lax",
            value: "",
        })}; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
    }

    private setSessionCookie(sessionId: string): string {
        const value = `${sessionId}.${this.signSessionId(sessionId)}`;

        return this.serializeCookie({
            maxAgeSeconds: Math.floor(ABSOLUTE_SESSION_MS / 1_000),
            name: this.sessionCookieName,
            sameSite: "Strict",
            value,
        });
    }

    private setOAuthCookie(state: string, nonce: string): string {
        return this.serializeCookie({
            maxAgeSeconds: Math.floor(OAUTH_TRANSACTION_MS / 1_000),
            name: this.getOAuthCookieName(state),
            sameSite: this.yandexConfig.flow === "manual-code" ? "Strict" : "Lax",
            value: nonce,
        });
    }

    private markExpired(sessionId: string, now: number): void {
        if (this.expiredSessionIds.size >= MAX_SESSIONS) {
            const firstKey = this.expiredSessionIds.keys().next().value as string | undefined;

            if (firstKey) {
                this.expiredSessionIds.delete(firstKey);
            }
        }

        this.expiredSessionIds.set(sessionId, now + EXPIRED_MARKER_MS);
    }

    private cleanup(now: number): void {
        for (const [sessionId, session] of this.sessions) {
            if (getSessionExpiry(session) <= now) {
                this.sessions.delete(sessionId);
                this.markExpired(sessionId, now);
            }
        }

        for (const [sessionId, expiresAt] of this.expiredSessionIds) {
            if (expiresAt <= now) {
                this.expiredSessionIds.delete(sessionId);
            }
        }

        for (const [state, transaction] of this.oauthTransactions) {
            if (transaction.expiresAt <= now) {
                this.oauthTransactions.delete(state);
            }
        }

        for (const [clientIp, entry] of this.oauthRates) {
            if (entry.resetAt <= now) {
                this.oauthRates.delete(clientIp);
            }
        }
    }

    private authenticate(cookieHeader: string, now: number): AuthenticationResult {
        const sessionId = this.parseSignedSessionId(cookieHeader);

        if (!cookieHeader) {
            return { kind: "missing" };
        }

        if (!sessionId) {
            return { kind: "invalid" };
        }

        const session = this.sessions.get(sessionId);

        if (!session) {
            return { kind: this.expiredSessionIds.has(sessionId) ? "expired" : "invalid" };
        }

        if (getSessionExpiry(session) <= now) {
            this.sessions.delete(sessionId);
            this.markExpired(sessionId, now);
            return { kind: "expired" };
        }

        session.lastSeenAt = now;
        return { kind: "valid", session };
    }

    private assertOAuthStartRate(clientIp: string, now: number): void {
        this.cleanup(now);
        const existing = this.oauthRates.get(clientIp);

        if (existing && existing.attempts >= MAX_OAUTH_START_ATTEMPTS) {
            throw new ApiError({ code: "RATE_LIMITED", message: "Too many login attempts", status: 429 });
        }

        if (!existing && this.oauthRates.size >= MAX_OAUTH_RATE_ENTRIES) {
            throw new ApiError({ code: "RATE_LIMITED", message: "Too many login attempts", status: 429 });
        }

        this.oauthRates.set(clientIp, existing
            ? { ...existing, attempts: existing.attempts + 1 }
            : { attempts: 1, resetAt: now + OAUTH_START_WINDOW_MS });
    }

    beginOAuth(input: BeginOAuthInput): OAuthStartResult {
        const now = Date.now();
        this.assertOAuthStartRate(input.clientIp, now);

        if (this.oauthTransactions.size >= MAX_OAUTH_TRANSACTIONS) {
            throw new ApiError({ code: "RATE_LIMITED", message: "Too many login attempts", status: 429 });
        }

        const state = randomBytes(32).toString("base64url");
        const cookieNonce = randomBytes(32).toString("base64url");
        const codeVerifier = randomBytes(32).toString("base64url");
        const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
        const authentication = this.authenticate(input.cookieHeader, now);
        const priorSessionId = authentication.kind === "valid" ? authentication.session.id : undefined;

        this.oauthTransactions.set(state, {
            clientIp: input.clientIp,
            cookieNonce,
            codeVerifier,
            expiresAt: now + OAUTH_TRANSACTION_MS,
            flow: this.yandexConfig.flow,
            ...(priorSessionId ? { priorSessionId } : {}),
            returnTo: input.returnTo,
        });

        return {
            codeChallenge,
            cookie: this.setOAuthCookie(state, cookieNonce),
            state,
        };
    }

    consumeOAuthTransaction(input: ConsumeOAuthInput): OAuthTransaction | undefined {
        if (!/^[A-Za-z0-9_-]{43}$/.test(input.state)) {
            return undefined;
        }

        const transaction = this.oauthTransactions.get(input.state);

        if (!transaction || transaction.flow !== input.flow) {
            return undefined;
        }

        const cookieNonce = getCookieValue(input.cookieHeader, this.getOAuthCookieName(input.state));

        if (
            !cookieNonce
            || !/^[A-Za-z0-9_-]{43}$/.test(cookieNonce)
            || !this.valuesMatch("oauth-cookie", cookieNonce, transaction.cookieNonce)
        ) {
            return undefined;
        }

        if (transaction.expiresAt <= Date.now()) {
            this.oauthTransactions.delete(input.state);
            return undefined;
        }

        this.oauthTransactions.delete(input.state);
        return transaction;
    }

    completeOAuthLogin(transaction: OAuthTransaction, identity: YandexIdentity): LoginResult | undefined {
        if (!this.yandexConfig.allowedUserIds.has(identity.id)) {
            return undefined;
        }

        const now = Date.now();
        this.cleanup(now);

        const replacesPriorSession = Boolean(
            transaction.priorSessionId && this.sessions.has(transaction.priorSessionId),
        );

        if (this.sessions.size >= MAX_SESSIONS && !replacesPriorSession) {
            throw new ApiError({ code: "RATE_LIMITED", message: "Too many active sessions", status: 429 });
        }

        const sessionId = randomBytes(32).toString("base64url");
        const session: SessionRecord = {
            createdAt: now,
            csrfToken: randomBytes(32).toString("base64url"),
            displayName: identity.displayName,
            id: sessionId,
            lastSeenAt: now,
            role: "investor",
            yandexUserId: identity.id,
        };

        if (transaction.priorSessionId) {
            this.sessions.delete(transaction.priorSessionId);
            this.expiredSessionIds.delete(transaction.priorSessionId);
        }

        this.sessions.set(sessionId, session);
        this.oauthRates.delete(transaction.clientIp);
        const oauthCookiesToClear: string[] = [];

        if (transaction.priorSessionId) {
            for (const [state, sibling] of this.oauthTransactions) {
                if (sibling.priorSessionId === transaction.priorSessionId) {
                    this.oauthTransactions.delete(state);
                    oauthCookiesToClear.push(this.clearOAuthCookie(state));
                }
            }
        }

        return {
            cookie: this.setSessionCookie(sessionId),
            oauthCookiesToClear,
            session: this.toPublicSession(session),
        };
    }

    logout(session: AuthenticatedSession): string[] {
        this.sessions.delete(session.id);
        this.expiredSessionIds.delete(session.id);
        const oauthCookiesToClear: string[] = [];

        for (const [state, transaction] of this.oauthTransactions) {
            if (transaction.priorSessionId === session.id) {
                this.oauthTransactions.delete(state);
                oauthCookiesToClear.push(this.clearOAuthCookie(state));
            }
        }

        return oauthCookiesToClear;
    }

    toPublicSession(session: AuthenticatedSession): AuthSessionData {
        return {
            authenticated: true,
            csrfToken: session.csrfToken,
            expiresAt: new Date(getSessionExpiry(session)).toISOString(),
            user: {
                displayName: session.displayName,
                id: session.yandexUserId,
                role: session.role,
            },
        };
    }

    private csrfMatches(receivedToken: string, session: SessionRecord): boolean {
        return receivedToken.length <= 256
            && this.valuesMatch("csrf-token", receivedToken, session.csrfToken);
    }

    middleware(): Middleware {
        return async (ctx, next) => {
            const publicRoute = ctx.method === "OPTIONS"
                || (ctx.method === "GET" && ctx.path === "/health")
                || (ctx.method === "POST" && ctx.path === "/auth/yandex/start")
                || (ctx.method === "GET" && ctx.path === "/auth/yandex/callback")
                || (ctx.method === "POST" && ctx.path === "/auth/yandex/complete")
                || (ctx.method === "POST" && ctx.path === "/auth/login");

            if (publicRoute) {
                await next();
                return;
            }

            const result = this.authenticate(ctx.get("Cookie"), Date.now());

            if (result.kind !== "valid") {
                if (result.kind !== "missing") {
                    ctx.set("Set-Cookie", this.clearCookie());
                }

                const expired = result.kind === "expired";
                throw new ApiError({
                    code: expired ? "AUTH_SESSION_EXPIRED" : "AUTH_REQUIRED",
                    message: expired ? "Authentication session has expired" : "Authentication is required",
                    status: 401,
                });
            }

            const unsafeMethod = !new Set(["GET", "HEAD", "OPTIONS"]).has(ctx.method);

            if (unsafeMethod && !this.csrfMatches(ctx.get("X-CSRF-Token"), result.session)) {
                throw new ApiError({ code: "CSRF_INVALID", message: "CSRF token is invalid", status: 403 });
            }

            (ctx.state as { authSession: AuthenticatedSession }).authSession = result.session;
            await next();
        };
    }
}
