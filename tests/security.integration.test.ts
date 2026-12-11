import assert from "node:assert/strict";
import { once } from "node:events";
import { Server } from "node:http";
import { AddressInfo } from "node:net";
import test from "node:test";

import {
    RuntimeConfig,
    SecurityMode,
    YandexOAuthConfig,
    YandexOAuthFlow,
} from "../lib/constants/env";
import { createApp } from "../server";
import {
    YandexAuthenticationInput,
    YandexAuthorizationInput,
    YandexIdentity,
    YandexIdentityProvider,
    YandexProviderError,
} from "../utils/services/identity/yandex/client";

type RunningApp = {
    baseUrl: string;
    close: () => Promise<void>;
    provider: FakeYandexProvider;
};

type OAuthStart = {
    authorizationUrl: URL;
    completionMode: "manual-code" | "redirect";
    cookie: string;
    flowId?: string;
    setCookie: string;
    state: string;
};

class FakeYandexProvider implements YandexIdentityProvider {
    readonly authenticationInputs: YandexAuthenticationInput[] = [];
    private readonly config: YandexOAuthConfig;
    failure?: Error;
    identity: YandexIdentity = { displayName: "Allowed User", id: "allowed-user-id" };

    constructor(config: YandexOAuthConfig) {
        this.config = config;
    }

    createAuthorizationUrl(input: YandexAuthorizationInput): string {
        const url = new URL("https://oauth.yandex.ru/authorize");
        url.searchParams.set("client_id", this.config.clientId);
        url.searchParams.set("code_challenge", input.codeChallenge);
        url.searchParams.set("code_challenge_method", "S256");
        url.searchParams.set("redirect_uri", this.config.redirectUri);
        url.searchParams.set("response_type", "code");

        if (this.config.flow === "callback") {
            url.searchParams.set("scope", "login:info");
        } else {
            url.searchParams.set("force_confirm", "yes");
        }

        url.searchParams.set("state", input.state);
        return url.toString();
    }

    async authenticate(input: YandexAuthenticationInput): Promise<YandexIdentity> {
        this.authenticationInputs.push(input);

        if (this.failure) {
            throw this.failure;
        }

        return this.identity;
    }
}

const createRuntimeConfig = (mode: SecurityMode, flow: YandexOAuthFlow = "callback"): RuntimeConfig => {
    const publicOrigin = mode === "production" ? "https://cabinet.example" : "http://localhost:9001";

    return {
        security: {
            host: "127.0.0.1",
            mode,
            port: 0,
            publicOrigin,
            sessionSecret: "local-test-session-secret-1234567890abcdef",
            trustedProxyIps: mode === "production" ? new Set(["127.0.0.1"]) : new Set(),
        },
        tBank: {
            apiBaseUrl: "https://invest-public-api.tbank.ru/rest/tinkoff.public.invest.api.contract.v1",
            timeoutMs: 1_000,
            token: "fake-read-only-token",
        },
        yandexOAuth: {
            allowedUserIds: new Set(["allowed-user-id"]),
            clientId: "fake-client-id",
            clientSecret: "fake-yandex-client-secret",
            flow,
            redirectUri: flow === "callback"
                ? `${publicOrigin}/api/auth/yandex/callback`
                : "https://oauth.yandex.ru/verification_code",
            timeoutMs: 1_000,
        },
    };
};

const startApp = async (mode: SecurityMode, flow: YandexOAuthFlow = "callback"): Promise<RunningApp> => {
    const config = createRuntimeConfig(mode, flow);
    const provider = new FakeYandexProvider(config.yandexOAuth);
    const server: Server = createApp(config, { yandexIdentityProvider: provider }).listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address() as AddressInfo;

    return {
        baseUrl: `http://127.0.0.1:${address.port}`,
        close: async () => {
            server.close();
            await once(server, "close");
        },
        provider,
    };
};

const jsonHeaders = (origin: string): Record<string, string> => ({
    "Content-Type": "application/json",
    Origin: origin,
});

const getSetCookies = (response: Response): string[] => {
    const headers = response.headers as Headers & { getSetCookie?: () => string[] };

    if (headers.getSetCookie) {
        return headers.getSetCookie();
    }

    const value = headers.get("set-cookie");
    return value ? [value] : [];
};

const getCookieHeader = (setCookie: string): string => setCookie.split(";", 1)[0];

const startOAuth = async (
    app: RunningApp,
    options: {
        extraHeaders?: Record<string, string>;
        origin: string;
        returnTo?: string;
    },
): Promise<OAuthStart> => {
    const response = await fetch(`${app.baseUrl}/auth/yandex/start`, {
        body: JSON.stringify(options.returnTo ? { returnTo: options.returnTo } : {}),
        headers: {
            ...jsonHeaders(options.origin),
            ...options.extraHeaders,
        },
        method: "POST",
    });
    assert.equal(response.status, 200);
    const setCookie = response.headers.get("set-cookie");

    if (!setCookie) {
        assert.fail("OAuth start must set a flow cookie");
    }

    const payload = await response.json() as {
        data: {
            authorizationUrl: string;
            completionMode: "manual-code" | "redirect";
            flowId?: string;
        };
    };
    const authorizationUrl = new URL(payload.data.authorizationUrl);
    const state = authorizationUrl.searchParams.get("state");

    if (!state) {
        assert.fail("Authorization URL must contain state");
    }

    return {
        authorizationUrl,
        completionMode: payload.data.completionMode,
        cookie: getCookieHeader(setCookie),
        ...(payload.data.flowId ? { flowId: payload.data.flowId } : {}),
        setCookie,
        state,
    };
};

test("Yandex OAuth is origin-bound, replay-safe and creates the existing server session", async (context) => {
    const app = await startApp("local");
    context.after(app.close);

    const anonymousSession = await fetch(`${app.baseUrl}/auth/session`);
    assert.equal(anonymousSession.status, 401);
    assert.equal(anonymousSession.headers.get("cache-control"), "no-store, private");
    assert.equal((await anonymousSession.json() as { error: { code: string } }).error.code, "AUTH_REQUIRED");

    const marketPaths = ["/instruments/t-bank/catalog", "/instruments/t-bank/detail", "/instruments/t-bank/history", "/instruments/t-bank/fundamentals", "/instruments/t-bank/compare", "/instruments/t-bank/reports", "/calendar/t-bank", "/market/t-bank/overview", "/market/macro"];
    for (const path of marketPaths) {
        const response = await fetch(`${app.baseUrl}${path}`, {
            body: "{}", headers: jsonHeaders("http://localhost:9001"), method: "POST",
        });
        assert.equal(response.status, 401);
        assert.equal(response.headers.get("cache-control"), "no-store, private");
    }

    const oldPasswordLogin = await fetch(`${app.baseUrl}/auth/login`, {
        body: JSON.stringify({ password: "unused", username: "unused" }),
        headers: jsonHeaders("http://localhost:9001"),
        method: "POST",
    });
    assert.equal(oldPasswordLogin.status, 404);

    const manualCompleteUnavailable = await fetch(`${app.baseUrl}/auth/yandex/complete`, {
        body: JSON.stringify({ code: "1234567", flowId: "A".repeat(43) }),
        headers: jsonHeaders("http://localhost:9001"),
        method: "POST",
    });
    assert.equal(manualCompleteUnavailable.status, 404);

    const crossSiteStart = await fetch(`${app.baseUrl}/auth/yandex/start`, {
        body: "{}",
        headers: jsonHeaders("https://attacker.example"),
        method: "POST",
    });
    assert.equal(crossSiteStart.status, 403);

    const openRedirectStart = await fetch(`${app.baseUrl}/auth/yandex/start`, {
        body: JSON.stringify({ returnTo: "//attacker.example" }),
        headers: jsonHeaders("http://localhost:9001"),
        method: "POST",
    });
    assert.equal(openRedirectStart.status, 400);

    const apiReturnStart = await fetch(`${app.baseUrl}/auth/yandex/start`, {
        body: JSON.stringify({ returnTo: "/api/auth/session" }),
        headers: jsonHeaders("http://localhost:9001"),
        method: "POST",
    });
    assert.equal(apiReturnStart.status, 400);

    const fragmentReturnStart = await fetch(`${app.baseUrl}/auth/yandex/start`, {
        body: JSON.stringify({ returnTo: "/portfolio#positions" }),
        headers: jsonHeaders("http://localhost:9001"),
        method: "POST",
    });
    assert.equal(fragmentReturnStart.status, 400);

    const encodedSeparatorStart = await fetch(`${app.baseUrl}/auth/yandex/start`, {
        body: JSON.stringify({ returnTo: "/cabinet%2Fportfolio" }),
        headers: jsonHeaders("http://localhost:9001"),
        method: "POST",
    });
    assert.equal(encodedSeparatorStart.status, 400);

    const oauth = await startOAuth(app, {
        origin: "http://localhost:9001",
        returnTo: "/cabinet/portfolio?account=primary",
    });
    assert.equal(oauth.completionMode, "redirect");
    assert.equal(oauth.flowId, undefined);
    assert.equal(oauth.authorizationUrl.origin, "https://oauth.yandex.ru");
    assert.equal(oauth.authorizationUrl.pathname, "/authorize");
    assert.equal(oauth.authorizationUrl.searchParams.get("client_id"), "fake-client-id");
    assert.equal(oauth.authorizationUrl.searchParams.get("redirect_uri"), "http://localhost:9001/api/auth/yandex/callback");
    assert.equal(oauth.authorizationUrl.searchParams.get("response_type"), "code");
    assert.equal(oauth.authorizationUrl.searchParams.get("scope"), "login:info");
    assert.equal(oauth.authorizationUrl.searchParams.get("code_challenge_method"), "S256");
    assert.match(oauth.authorizationUrl.searchParams.get("code_challenge") ?? "", /^[A-Za-z0-9_-]{43}$/);
    assert.match(oauth.state, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(oauth.authorizationUrl.searchParams.has("client_secret"), false);
    assert.equal(oauth.authorizationUrl.searchParams.has("code_verifier"), false);
    assert.match(oauth.cookie, /^investor_oauth_[A-Za-z0-9_-]{16}=[A-Za-z0-9_-]{43}$/);

    const invalidCallback = await fetch(
        `${app.baseUrl}/auth/yandex/callback?code=attacker-code&state=${"A".repeat(43)}`,
        {
            headers: {
                Cookie: oauth.cookie,
                Origin: "https://oauth.yandex.ru",
                "Sec-Fetch-Site": "cross-site",
            },
            redirect: "manual",
        },
    );
    assert.equal(invalidCallback.status, 303);
    assert.equal(invalidCallback.headers.get("location"), "http://localhost:9001/?auth_error=invalid_callback");
    assert.equal(invalidCallback.headers.get("set-cookie"), null);
    assert.equal(app.provider.authenticationInputs.length, 0);

    const callback = await fetch(
        `${app.baseUrl}/auth/yandex/callback?code=valid-code&state=${oauth.state}`,
        {
            headers: {
                Cookie: oauth.cookie,
                Origin: "https://oauth.yandex.ru",
                "Sec-Fetch-Site": "cross-site",
            },
            redirect: "manual",
        },
    );
    assert.equal(callback.status, 303);
    assert.equal(callback.headers.get("location"), "http://localhost:9001/cabinet/portfolio?account=primary");
    assert.equal(app.provider.authenticationInputs.length, 1);
    assert.equal(app.provider.authenticationInputs[0].code, "valid-code");
    assert.match(app.provider.authenticationInputs[0].codeVerifier, /^[A-Za-z0-9_-]{43}$/);
    const callbackCookies = getSetCookies(callback);
    const sessionSetCookie = callbackCookies.find((cookie) => cookie.startsWith("investor_session="));
    const flowClearCookie = callbackCookies.find((cookie) => cookie.startsWith("investor_oauth_"));

    if (!sessionSetCookie || !flowClearCookie) {
        assert.fail("OAuth callback must set the session cookie and clear its flow cookie");
    }

    assert.match(sessionSetCookie, /; Path=\/; HttpOnly; SameSite=Strict; Max-Age=28800$/);
    assert.doesNotMatch(sessionSetCookie, /; Secure/);
    assert.match(flowClearCookie, /; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT$/);
    const sessionCookie = getCookieHeader(sessionSetCookie);

    const replay = await fetch(
        `${app.baseUrl}/auth/yandex/callback?code=replayed-code&state=${oauth.state}`,
        {
            headers: { Cookie: oauth.cookie, "Sec-Fetch-Site": "cross-site" },
            redirect: "manual",
        },
    );
    assert.equal(replay.status, 303);
    assert.equal(replay.headers.get("location"), "http://localhost:9001/?auth_error=invalid_callback");
    assert.equal(replay.headers.get("set-cookie"), null);
    assert.equal(app.provider.authenticationInputs.length, 1);

    const session = await fetch(`${app.baseUrl}/auth/session`, { headers: { Cookie: sessionCookie } });
    assert.equal(session.status, 200);
    const sessionPayload = await session.json() as {
        data: { csrfToken: string; user: { displayName: string; id: string; role: string } };
    };
    assert.equal(sessionPayload.data.user.displayName, "Allowed User");
    assert.equal(sessionPayload.data.user.id, "allowed-user-id");
    assert.equal(sessionPayload.data.user.role, "investor");
    assert.match(sessionPayload.data.csrfToken, /^[A-Za-z0-9_-]{43}$/);

    const missingCsrf = await fetch(`${app.baseUrl}/accounts/t-bank`, {
        body: "{}",
        headers: { ...jsonHeaders("http://localhost:9001"), Cookie: sessionCookie },
        method: "POST",
    });
    assert.equal(missingCsrf.status, 403);
    assert.equal((await missingCsrf.json() as { error: { code: string } }).error.code, "CSRF_INVALID");

    for (const path of marketPaths) {
        const response = await fetch(`${app.baseUrl}${path}`, {
            body: "{}", headers: { ...jsonHeaders("http://localhost:9001"), Cookie: sessionCookie }, method: "POST",
        });
        assert.equal(response.status, 403);
        assert.equal((await response.json() as { error: { code: string } }).error.code, "CSRF_INVALID");

        const invalidBody = await fetch(`${app.baseUrl}${path}`, {
            body: JSON.stringify({ apiHost: "https://attacker.example" }),
            headers: { ...jsonHeaders("http://localhost:9001"), Cookie: sessionCookie, "X-CSRF-Token": sessionPayload.data.csrfToken },
            method: "POST",
        });
        assert.equal(invalidBody.status, 400);
        assert.equal(invalidBody.headers.get("cache-control"), "no-store, private");
    }

    const logout = await fetch(`${app.baseUrl}/auth/logout`, {
        body: "{}",
        headers: {
            ...jsonHeaders("http://localhost:9001"),
            Cookie: sessionCookie,
            "X-CSRF-Token": sessionPayload.data.csrfToken,
        },
        method: "POST",
    });
    assert.equal(logout.status, 200);
    assert.match(logout.headers.get("set-cookie") ?? "", /Max-Age=0/);

    const revokedSession = await fetch(`${app.baseUrl}/auth/session`, { headers: { Cookie: sessionCookie } });
    assert.equal(revokedSession.status, 401);
});

test("OAuth callback denies users outside the exact Yandex id allowlist and sanitizes provider failures", async (context) => {
    const app = await startApp("local");
    context.after(app.close);

    app.provider.identity = { displayName: "Wrong User", id: "not-allowed" };
    const deniedStart = await startOAuth(app, { origin: "http://localhost:9001" });
    const denied = await fetch(
        `${app.baseUrl}/auth/yandex/callback?code=denied-code&state=${deniedStart.state}`,
        {
            headers: { Cookie: deniedStart.cookie, "Sec-Fetch-Site": "cross-site" },
            redirect: "manual",
        },
    );
    assert.equal(denied.status, 303);
    assert.equal(denied.headers.get("location"), "http://localhost:9001/?auth_error=access_denied");
    assert.equal(getSetCookies(denied).some((cookie) => cookie.startsWith("investor_session=")), false);

    app.provider.identity = { displayName: "Allowed User", id: "allowed-user-id" };
    app.provider.failure = new Error("provider detail that must stay private");
    const failedStart = await startOAuth(app, { origin: "http://localhost:9001" });
    const failed = await fetch(
        `${app.baseUrl}/auth/yandex/callback?code=private-provider-detail&state=${failedStart.state}`,
        {
            headers: { Cookie: failedStart.cookie, "Sec-Fetch-Site": "cross-site" },
            redirect: "manual",
        },
    );
    assert.equal(failed.status, 303);
    assert.equal(failed.headers.get("location"), "http://localhost:9001/?auth_error=provider_unavailable");
    assert.doesNotMatch(failed.headers.get("location") ?? "", /private-provider-detail/);
});

test("manual-code OAuth is same-origin, one-shot and creates the existing server session", async (context) => {
    const app = await startApp("local", "manual-code");
    context.after(app.close);

    const callbackUnavailable = await fetch(
        `${app.baseUrl}/auth/yandex/callback?code=ignored&state=${"A".repeat(43)}`,
        {
            headers: { Origin: "https://oauth.yandex.ru", "Sec-Fetch-Site": "cross-site" },
            redirect: "manual",
        },
    );
    assert.equal(callbackUnavailable.status, 404);

    const oauth = await startOAuth(app, {
        origin: "http://localhost:9001",
        returnTo: "/portfolio",
    });
    assert.equal(oauth.completionMode, "manual-code");
    assert.equal(oauth.flowId, oauth.state);
    assert.equal(oauth.authorizationUrl.searchParams.get("redirect_uri"), "https://oauth.yandex.ru/verification_code");
    assert.equal(oauth.authorizationUrl.searchParams.get("response_type"), "code");
    assert.equal(oauth.authorizationUrl.searchParams.get("force_confirm"), "yes");
    assert.equal(oauth.authorizationUrl.searchParams.has("scope"), false);
    assert.match(oauth.cookie, /^investor_oauth_[A-Za-z0-9_-]{16}=[A-Za-z0-9_-]{43}$/);
    assert.match(oauth.setCookie, /; HttpOnly; SameSite=Strict; Max-Age=600$/);

    const crossSiteComplete = await fetch(`${app.baseUrl}/auth/yandex/complete`, {
        body: JSON.stringify({ code: "1234567", flowId: oauth.flowId }),
        headers: {
            ...jsonHeaders("https://attacker.example"),
            Cookie: oauth.cookie,
            "Sec-Fetch-Site": "cross-site",
        },
        method: "POST",
    });
    assert.equal(crossSiteComplete.status, 403);
    assert.equal(app.provider.authenticationInputs.length, 0);

    const nonJsonComplete = await fetch(`${app.baseUrl}/auth/yandex/complete`, {
        body: JSON.stringify({ code: "1234567", flowId: oauth.flowId }),
        headers: { Cookie: oauth.cookie, Origin: "http://localhost:9001" },
        method: "POST",
    });
    assert.equal(nonJsonComplete.status, 415);
    assert.equal(app.provider.authenticationInputs.length, 0);

    const invalidInput = await fetch(`${app.baseUrl}/auth/yandex/complete`, {
        body: JSON.stringify({ code: "код", flowId: oauth.flowId }),
        headers: { ...jsonHeaders("http://localhost:9001"), Cookie: oauth.cookie },
        method: "POST",
    });
    assert.equal(invalidInput.status, 400);
    assert.equal(
        (await invalidInput.json() as { error: { code: string } }).error.code,
        "INVALID_REQUEST",
    );
    assert.equal(app.provider.authenticationInputs.length, 0);

    const missingCookie = await fetch(`${app.baseUrl}/auth/yandex/complete`, {
        body: JSON.stringify({ code: "1234567", flowId: oauth.flowId }),
        headers: jsonHeaders("http://localhost:9001"),
        method: "POST",
    });
    assert.equal(missingCookie.status, 400);
    assert.equal(
        (await missingCookie.json() as { error: { code: string } }).error.code,
        "OAUTH_FLOW_INVALID",
    );
    assert.match(missingCookie.headers.get("set-cookie") ?? "", /SameSite=Strict; Max-Age=0/);
    assert.equal(app.provider.authenticationInputs.length, 0);

    const completed = await fetch(`${app.baseUrl}/auth/yandex/complete`, {
        body: JSON.stringify({ code: " ab12cd34ef56gh78 ", flowId: oauth.flowId }),
        headers: { ...jsonHeaders("http://localhost:9001"), Cookie: oauth.cookie },
        method: "POST",
    });
    assert.equal(completed.status, 200);
    assert.equal(app.provider.authenticationInputs.length, 1);
    assert.equal(app.provider.authenticationInputs[0].code, "ab12cd34ef56gh78");
    assert.match(app.provider.authenticationInputs[0].codeVerifier, /^[A-Za-z0-9_-]{43}$/);
    const completedPayload = await completed.json() as {
        data: { authenticated: boolean; csrfToken: string; user: { id: string } };
    };
    assert.equal(completedPayload.data.authenticated, true);
    assert.equal(completedPayload.data.user.id, "allowed-user-id");
    const completedCookies = getSetCookies(completed);
    const sessionSetCookie = completedCookies.find((cookie) => cookie.startsWith("investor_session="));
    const flowClearCookie = completedCookies.find((cookie) => cookie.startsWith("investor_oauth_"));

    if (!sessionSetCookie || !flowClearCookie) {
        assert.fail("Manual completion must set the session cookie and clear its flow cookie");
    }

    assert.match(flowClearCookie, /; SameSite=Strict; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT$/);
    const sessionCookie = getCookieHeader(sessionSetCookie);

    const replay = await fetch(`${app.baseUrl}/auth/yandex/complete`, {
        body: JSON.stringify({ code: "7654321", flowId: oauth.flowId }),
        headers: { ...jsonHeaders("http://localhost:9001"), Cookie: oauth.cookie },
        method: "POST",
    });
    assert.equal(replay.status, 400);
    assert.equal(
        (await replay.json() as { error: { code: string } }).error.code,
        "OAUTH_FLOW_INVALID",
    );
    assert.equal(app.provider.authenticationInputs.length, 1);

    const session = await fetch(`${app.baseUrl}/auth/session`, { headers: { Cookie: sessionCookie } });
    assert.equal(session.status, 200);
    assert.equal(
        (await session.json() as { data: { user: { id: string } } }).data.user.id,
        "allowed-user-id",
    );
});

test("manual-code completion closes denied and provider-failed flows without leaking details", async (context) => {
    const app = await startApp("local", "manual-code");
    context.after(app.close);

    app.provider.identity = { displayName: "Wrong User", id: "not-allowed" };
    const deniedStart = await startOAuth(app, { origin: "http://localhost:9001" });
    const denied = await fetch(`${app.baseUrl}/auth/yandex/complete`, {
        body: JSON.stringify({ code: "ab12cd34ef56gh78", flowId: deniedStart.flowId }),
        headers: { ...jsonHeaders("http://localhost:9001"), Cookie: deniedStart.cookie },
        method: "POST",
    });
    assert.equal(denied.status, 403);
    const deniedPayload = await denied.json() as { error: { code: string; message: string } };
    assert.equal(deniedPayload.error.code, "AUTH_ACCESS_DENIED");
    assert.equal(getSetCookies(denied).some((cookie) => cookie.startsWith("investor_session=")), false);
    assert.ok(getSetCookies(denied).some((cookie) => (
        cookie.startsWith("investor_oauth_") && cookie.includes("Max-Age=0")
    )));

    const deniedReplay = await fetch(`${app.baseUrl}/auth/yandex/complete`, {
        body: JSON.stringify({ code: "1234567", flowId: deniedStart.flowId }),
        headers: { ...jsonHeaders("http://localhost:9001"), Cookie: deniedStart.cookie },
        method: "POST",
    });
    assert.equal(deniedReplay.status, 400);
    assert.equal(app.provider.authenticationInputs.length, 1);

    app.provider.identity = { displayName: "Allowed User", id: "allowed-user-id" };
    app.provider.failure = new Error("provider detail that must stay private");
    const failedStart = await startOAuth(app, { origin: "http://localhost:9001" });
    const failed = await fetch(`${app.baseUrl}/auth/yandex/complete`, {
        body: JSON.stringify({ code: "xy98wv76ut54sr32", flowId: failedStart.flowId }),
        headers: { ...jsonHeaders("http://localhost:9001"), Cookie: failedStart.cookie },
        method: "POST",
    });
    assert.equal(failed.status, 502);
    const failedBody = await failed.text();
    assert.match(failedBody, /"code":"AUTH_PROVIDER_UNAVAILABLE"/);
    assert.doesNotMatch(failedBody, /provider detail that must stay private|xy98wv76ut54sr32/);
    assert.ok(getSetCookies(failed).some((cookie) => (
        cookie.startsWith("investor_oauth_") && cookie.includes("Max-Age=0")
    )));

    const failedReplay = await fetch(`${app.baseUrl}/auth/yandex/complete`, {
        body: JSON.stringify({ code: "7654321", flowId: failedStart.flowId }),
        headers: { ...jsonHeaders("http://localhost:9001"), Cookie: failedStart.cookie },
        method: "POST",
    });
    assert.equal(failedReplay.status, 400);
    assert.equal(app.provider.authenticationInputs.length, 2);
});

test("manual-code completion reports an invalid one-time code without exposing provider details", async (context) => {
    const app = await startApp("local", "manual-code");
    context.after(app.close);

    app.provider.failure = new YandexProviderError("authorization-code-invalid");
    const oauth = await startOAuth(app, { origin: "http://localhost:9001" });
    const response = await fetch(`${app.baseUrl}/auth/yandex/complete`, {
        body: JSON.stringify({ code: "ab12cd34ef56gh78", flowId: oauth.flowId }),
        headers: { ...jsonHeaders("http://localhost:9001"), Cookie: oauth.cookie },
        method: "POST",
    });

    assert.equal(response.status, 400);
    const body = await response.text();
    assert.match(body, /"code":"OAUTH_CODE_INVALID"/);
    assert.doesNotMatch(body, /invalid_grant|bad_verification_code|ab12cd34ef56gh78/);
    assert.ok(getSetCookies(response).some((cookie) => (
        cookie.startsWith("investor_oauth_") && cookie.includes("Max-Age=0")
    )));
});

test("OAuth start is rate limited", async (context) => {
    const app = await startApp("local");
    context.after(app.close);

    for (let attempt = 0; attempt < 5; attempt += 1) {
        const response = await fetch(`${app.baseUrl}/auth/yandex/start`, {
            body: "{}",
            headers: jsonHeaders("http://localhost:9001"),
            method: "POST",
        });
        assert.equal(response.status, 200);
    }

    const rateLimited = await fetch(`${app.baseUrl}/auth/yandex/start`, {
        body: "{}",
        headers: jsonHeaders("http://localhost:9001"),
        method: "POST",
    });
    assert.equal(rateLimited.status, 429);
    assert.equal((await rateLimited.json() as { error: { code: string } }).error.code, "RATE_LIMITED");
});

test("concurrent OAuth starts use independent cookies and transactions", async (context) => {
    const app = await startApp("local");
    context.after(app.close);

    const first = await startOAuth(app, {
        origin: "http://localhost:9001",
        returnTo: "/portfolio?flow=first",
    });
    const second = await startOAuth(app, {
        extraHeaders: { Cookie: first.cookie },
        origin: "http://localhost:9001",
        returnTo: "/portfolio?flow=second",
    });
    assert.notEqual(first.cookie.split("=", 1)[0], second.cookie.split("=", 1)[0]);

    const mismatched = await fetch(
        `${app.baseUrl}/auth/yandex/callback?code=wrong-browser&state=${first.state}`,
        {
            headers: { Cookie: second.cookie, "Sec-Fetch-Site": "cross-site" },
            redirect: "manual",
        },
    );
    assert.equal(mismatched.status, 303);
    assert.equal(mismatched.headers.get("location"), "http://localhost:9001/?auth_error=invalid_callback");
    assert.equal(mismatched.headers.get("set-cookie"), null);
    assert.equal(app.provider.authenticationInputs.length, 0);

    const secondCallback = await fetch(
        `${app.baseUrl}/auth/yandex/callback?code=second-code&state=${second.state}`,
        {
            headers: { Cookie: second.cookie, "Sec-Fetch-Site": "cross-site" },
            redirect: "manual",
        },
    );
    assert.equal(secondCallback.status, 303);
    assert.equal(secondCallback.headers.get("location"), "http://localhost:9001/portfolio?flow=second");

    const firstCallback = await fetch(
        `${app.baseUrl}/auth/yandex/callback?code=first-code&state=${first.state}`,
        {
            headers: { Cookie: first.cookie, "Sec-Fetch-Site": "cross-site" },
            redirect: "manual",
        },
    );
    assert.equal(firstCallback.status, 303);
    assert.equal(firstCallback.headers.get("location"), "http://localhost:9001/portfolio?flow=first");
    assert.deepEqual(
        app.provider.authenticationInputs.map(({ code }) => code),
        ["second-code", "first-code"],
    );
});

test("logout cancels pending OAuth transactions tied to the active session", async (context) => {
    const app = await startApp("local");
    context.after(app.close);

    const initial = await startOAuth(app, { origin: "http://localhost:9001" });
    const initialCallback = await fetch(
        `${app.baseUrl}/auth/yandex/callback?code=initial-code&state=${initial.state}`,
        {
            headers: { Cookie: initial.cookie, "Sec-Fetch-Site": "cross-site" },
            redirect: "manual",
        },
    );
    const sessionSetCookie = getSetCookies(initialCallback)
        .find((cookie) => cookie.startsWith("investor_session="));

    if (!sessionSetCookie) {
        assert.fail("Initial OAuth callback must create a session");
    }

    const sessionCookie = getCookieHeader(sessionSetCookie);
    const session = await fetch(`${app.baseUrl}/auth/session`, { headers: { Cookie: sessionCookie } });
    const sessionPayload = await session.json() as { data: { csrfToken: string } };
    const pending = await startOAuth(app, {
        extraHeaders: { Cookie: sessionCookie },
        origin: "http://localhost:9001",
        returnTo: "/analytics",
    });

    const logout = await fetch(`${app.baseUrl}/auth/logout`, {
        body: "{}",
        headers: {
            ...jsonHeaders("http://localhost:9001"),
            Cookie: sessionCookie,
            "X-CSRF-Token": sessionPayload.data.csrfToken,
        },
        method: "POST",
    });
    assert.equal(logout.status, 200);
    assert.ok(getSetCookies(logout).some((cookie) => (
        cookie.startsWith(`${pending.cookie.split("=", 1)[0]}=`)
        && cookie.includes("Max-Age=0")
    )));

    const staleCallback = await fetch(
        `${app.baseUrl}/auth/yandex/callback?code=must-not-be-exchanged&state=${pending.state}`,
        {
            headers: { Cookie: pending.cookie, "Sec-Fetch-Site": "cross-site" },
            redirect: "manual",
        },
    );
    assert.equal(staleCallback.status, 303);
    assert.equal(staleCallback.headers.get("location"), "http://localhost:9001/?auth_error=invalid_callback");
    assert.equal(app.provider.authenticationInputs.length, 1);
    assert.equal(app.provider.authenticationInputs[0].code, "initial-code");
});

test("production keeps trusted-proxy enforcement and secure host cookies", async (context) => {
    const app = await startApp("production");
    context.after(app.close);

    const missingForwardedHeaders = await fetch(`${app.baseUrl}/health`);
    assert.equal(missingForwardedHeaders.status, 400);
    assert.equal(
        (await missingForwardedHeaders.json() as { error: { code: string } }).error.code,
        "INVALID_FORWARDED_HEADERS",
    );

    const insecureBrowserHop = await fetch(`${app.baseUrl}/health`, {
        headers: { "X-Forwarded-For": "203.0.113.10", "X-Forwarded-Proto": "http" },
    });
    assert.equal(insecureBrowserHop.status, 400);
    assert.equal(
        (await insecureBrowserHop.json() as { error: { code: string } }).error.code,
        "HTTPS_REQUIRED",
    );

    const proxyHeaders = {
        "X-Forwarded-For": "203.0.113.10",
        "X-Forwarded-Proto": "https",
    };
    const health = await fetch(`${app.baseUrl}/health`, { headers: proxyHeaders });
    assert.equal(health.status, 200);
    assert.equal(health.headers.get("strict-transport-security"), "max-age=31536000; includeSubDomains");

    const oauth = await startOAuth(app, {
        extraHeaders: proxyHeaders,
        origin: "https://cabinet.example",
    });
    const startCookie = oauth.cookie;
    assert.match(startCookie, /^__Host-investor_oauth_[A-Za-z0-9_-]{16}=/);

    const callback = await fetch(
        `${app.baseUrl}/auth/yandex/callback?code=valid-code&state=${oauth.state}`,
        {
            headers: {
                ...proxyHeaders,
                Cookie: oauth.cookie,
                Origin: "https://oauth.yandex.ru",
                "Sec-Fetch-Site": "cross-site",
            },
            redirect: "manual",
        },
    );
    assert.equal(callback.status, 303);
    const callbackCookies = getSetCookies(callback);
    const sessionCookie = callbackCookies.find((cookie) => cookie.startsWith("__Host-investor_session=")) ?? "";
    assert.match(sessionCookie, /; Path=\/; HttpOnly; SameSite=Strict; Max-Age=28800; Secure$/);
    assert.ok(callbackCookies.some((cookie) => (
        cookie.startsWith("__Host-investor_oauth_")
        && cookie.includes("SameSite=Lax")
        && cookie.includes("Max-Age=0")
        && cookie.includes("; Secure")
    )));
});
