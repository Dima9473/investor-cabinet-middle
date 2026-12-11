import { YandexOAuthConfig } from "../../../../lib/constants/env";
import {
    yandexProfileResponseSchema,
    yandexTokenErrorResponseSchema,
    yandexTokenResponseSchema,
} from "./schemas";

const AUTHORIZE_URL = "https://oauth.yandex.ru/authorize";
const PROFILE_URL = "https://login.yandex.ru/info?format=json";
const TOKEN_URL = "https://oauth.yandex.ru/token";
const MAX_PROVIDER_RESPONSE_BYTES = 64 * 1_024;
const INVALID_AUTHORIZATION_CODE_ERRORS = new Set(["bad_verification_code", "invalid_grant"]);

type FetchImplementation = typeof fetch;

export type YandexIdentity = {
    displayName: string;
    id: string;
};

export type YandexAuthorizationInput = {
    codeChallenge: string;
    state: string;
};

export type YandexAuthenticationInput = {
    code: string;
    codeVerifier: string;
};

export interface YandexIdentityProvider {
    authenticate(input: YandexAuthenticationInput): Promise<YandexIdentity>;
    createAuthorizationUrl(input: YandexAuthorizationInput): string;
}

export type YandexProviderErrorReason = "authorization-code-invalid" | "provider-unavailable";

export class YandexProviderError extends Error {
    readonly reason: YandexProviderErrorReason;

    constructor(reason: YandexProviderErrorReason = "provider-unavailable") {
        super("Yandex OAuth request failed");
        this.name = "YandexProviderError";
        this.reason = reason;
    }
}

const readJson = async (response: Response): Promise<unknown> => {
    const contentType = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
    const contentLength = Number(response.headers.get("content-length"));

    if (
        contentType !== "application/json"
        || (Number.isFinite(contentLength) && contentLength > MAX_PROVIDER_RESPONSE_BYTES)
    ) {
        throw new YandexProviderError();
    }

    if (!response.body) {
        throw new YandexProviderError();
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    while (true) {
        const result = await reader.read();

        if (result.done) {
            break;
        }

        totalBytes += result.value.byteLength;

        if (totalBytes > MAX_PROVIDER_RESPONSE_BYTES) {
            await reader.cancel();
            throw new YandexProviderError();
        }

        chunks.push(result.value);
    }

    const body = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)), totalBytes).toString("utf8");

    try {
        return JSON.parse(body) as unknown;
    } catch {
        throw new YandexProviderError();
    }
};

export class YandexOAuthClient implements YandexIdentityProvider {
    private readonly config: YandexOAuthConfig;
    private readonly fetchImplementation: FetchImplementation;

    constructor(config: YandexOAuthConfig, fetchImplementation: FetchImplementation = fetch) {
        this.config = config;
        this.fetchImplementation = fetchImplementation;
    }

    createAuthorizationUrl(input: YandexAuthorizationInput): string {
        const url = new URL(AUTHORIZE_URL);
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
        try {
            const tokenResponse = await this.fetchImplementation(TOKEN_URL, {
                body: new URLSearchParams({
                    code: input.code,
                    code_verifier: input.codeVerifier,
                    grant_type: "authorization_code",
                }),
                headers: {
                    Accept: "application/json",
                    Authorization: `Basic ${Buffer.from(`${this.config.clientId}:${this.config.clientSecret}`).toString("base64")}`,
                    "Content-Type": "application/x-www-form-urlencoded",
                },
                method: "POST",
                redirect: "manual",
                signal: AbortSignal.timeout(this.config.timeoutMs),
            });

            if (!tokenResponse.ok) {
                let providerError: unknown;

                try {
                    providerError = await readJson(tokenResponse);
                } catch {
                    throw new YandexProviderError();
                }

                const parsedError = yandexTokenErrorResponseSchema.safeParse(providerError);
                const reason = parsedError.success
                    && INVALID_AUTHORIZATION_CODE_ERRORS.has(parsedError.data.error)
                    ? "authorization-code-invalid"
                    : "provider-unavailable";

                throw new YandexProviderError(reason);
            }

            const parsedToken = yandexTokenResponseSchema.safeParse(await readJson(tokenResponse));

            if (!parsedToken.success) {
                throw new YandexProviderError();
            }

            const profileResponse = await this.fetchImplementation(PROFILE_URL, {
                headers: {
                    Accept: "application/json",
                    Authorization: `OAuth ${parsedToken.data.access_token}`,
                },
                method: "GET",
                redirect: "manual",
                signal: AbortSignal.timeout(this.config.timeoutMs),
            });

            if (!profileResponse.ok) {
                throw new YandexProviderError();
            }

            const parsedProfile = yandexProfileResponseSchema.safeParse(await readJson(profileResponse));

            if (!parsedProfile.success || parsedProfile.data.client_id !== this.config.clientId) {
                throw new YandexProviderError();
            }

            return {
                displayName: parsedProfile.data.display_name
                    ?? parsedProfile.data.real_name
                    ?? parsedProfile.data.login,
                id: parsedProfile.data.id,
            };
        } catch (error) {
            if (error instanceof YandexProviderError) {
                throw error;
            }

            throw new YandexProviderError();
        }
    }
}
