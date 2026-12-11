import assert from "node:assert/strict";
import test from "node:test";

import { YandexOAuthConfig } from "../lib/constants/env";
import { YandexOAuthClient, YandexProviderError } from "../utils/services/identity/yandex/client";

const config: YandexOAuthConfig = {
    allowedUserIds: new Set(["opaque-user-id"]),
    clientId: "client-id",
    clientSecret: "client-secret-value",
    flow: "callback",
    redirectUri: "http://localhost:9001/api/auth/yandex/callback",
    timeoutMs: 1_000,
};

const jsonResponse = (body: unknown): Response => new Response(JSON.stringify(body), {
    headers: { "Content-Type": "application/json; charset=utf-8" },
    status: 200,
});

test("Yandex provider exchanges the code with PKCE and validates the profile client", async () => {
    const requests: Array<{ init?: RequestInit; url: string }> = [];
    const fetchImplementation: typeof fetch = async (input, init) => {
        requests.push({ init, url: input.toString() });

        if (requests.length === 1) {
            return jsonResponse({ access_token: "provider-access-token", token_type: "bearer" });
        }

        return jsonResponse({
            client_id: "client-id",
            display_name: "Display Name",
            id: "opaque-user-id",
            login: "login-name",
        });
    };
    const client = new YandexOAuthClient(config, fetchImplementation);
    const authorizationUrl = new URL(client.createAuthorizationUrl({
        codeChallenge: "pkce-challenge",
        state: "oauth-state",
    }));
    assert.equal(authorizationUrl.origin, "https://oauth.yandex.ru");
    assert.equal(authorizationUrl.pathname, "/authorize");
    assert.equal(authorizationUrl.searchParams.get("client_id"), "client-id");
    assert.equal(authorizationUrl.searchParams.get("redirect_uri"), config.redirectUri);
    assert.equal(authorizationUrl.searchParams.get("code_challenge"), "pkce-challenge");
    assert.equal(authorizationUrl.searchParams.get("code_challenge_method"), "S256");
    assert.equal(authorizationUrl.searchParams.get("state"), "oauth-state");
    assert.equal(authorizationUrl.searchParams.get("scope"), "login:info");
    assert.equal(authorizationUrl.searchParams.has("force_confirm"), false);
    assert.equal(authorizationUrl.searchParams.has("client_secret"), false);
    const identity = await client.authenticate({ code: "authorization-code", codeVerifier: "pkce-verifier" });

    assert.deepEqual(identity, { displayName: "Display Name", id: "opaque-user-id" });
    assert.equal(requests.length, 2);
    assert.equal(requests[0].url, "https://oauth.yandex.ru/token");
    assert.equal(requests[0].init?.method, "POST");
    assert.equal(requests[0].init?.redirect, "manual");
    assert.equal(
        new Headers(requests[0].init?.headers).get("authorization"),
        `Basic ${Buffer.from("client-id:client-secret-value").toString("base64")}`,
    );
    const tokenBody = requests[0].init?.body as URLSearchParams;
    assert.equal(tokenBody.get("code"), "authorization-code");
    assert.equal(tokenBody.get("code_verifier"), "pkce-verifier");
    assert.equal(tokenBody.has("client_secret"), false);
    assert.equal(requests[1].url, "https://login.yandex.ru/info?format=json");
    assert.equal(new Headers(requests[1].init?.headers).get("authorization"), "OAuth provider-access-token");
});

test("Yandex manual-code authorization uses the verification page without login scope", () => {
    const client = new YandexOAuthClient({
        ...config,
        flow: "manual-code",
        redirectUri: "https://oauth.yandex.ru/verification_code",
    });
    const authorizationUrl = new URL(client.createAuthorizationUrl({
        codeChallenge: "pkce-challenge",
        state: "oauth-state",
    }));

    assert.equal(authorizationUrl.searchParams.get("redirect_uri"), "https://oauth.yandex.ru/verification_code");
    assert.equal(authorizationUrl.searchParams.get("response_type"), "code");
    assert.equal(authorizationUrl.searchParams.get("code_challenge"), "pkce-challenge");
    assert.equal(authorizationUrl.searchParams.get("code_challenge_method"), "S256");
    assert.equal(authorizationUrl.searchParams.get("state"), "oauth-state");
    assert.equal(authorizationUrl.searchParams.get("force_confirm"), "yes");
    assert.equal(authorizationUrl.searchParams.has("scope"), false);
});

test("Yandex provider rejects untrusted content and a profile issued for another client", async () => {
    const wrongContentType = new YandexOAuthClient(config, async () => new Response("not json", {
        headers: { "Content-Type": "text/plain" },
        status: 200,
    }));
    await assert.rejects(
        wrongContentType.authenticate({ code: "code", codeVerifier: "verifier" }),
        YandexProviderError,
    );

    let requestNumber = 0;
    const wrongClient = new YandexOAuthClient(config, async () => {
        requestNumber += 1;

        return requestNumber === 1
            ? jsonResponse({ access_token: "provider-access-token", token_type: "bearer" })
            : jsonResponse({ client_id: "attacker-client", id: "opaque-user-id", login: "login-name" });
    });
    await assert.rejects(
        wrongClient.authenticate({ code: "code", codeVerifier: "verifier" }),
        YandexProviderError,
    );

    const redirected = new YandexOAuthClient(config, async () => new Response(null, {
        headers: { Location: "https://attacker.example" },
        status: 302,
    }));
    await assert.rejects(
        redirected.authenticate({ code: "private-code", codeVerifier: "private-verifier" }),
        (error: unknown) => (
            error instanceof YandexProviderError
            && error.message === "Yandex OAuth request failed"
            && !error.message.includes("private-code")
        ),
    );
});

test("Yandex provider classifies an invalid or expired verification code", async () => {
    const client = new YandexOAuthClient(config, async () => new Response(JSON.stringify({
        error: "invalid_grant",
        error_description: "provider detail that must stay private",
    }), {
        headers: { "Content-Type": "application/json" },
        status: 400,
    }));

    await assert.rejects(
        client.authenticate({ code: "1234567", codeVerifier: "private-verifier" }),
        (error: unknown) => (
            error instanceof YandexProviderError
            && error.reason === "authorization-code-invalid"
            && !error.message.includes("provider detail")
            && !error.message.includes("1234567")
        ),
    );
});
