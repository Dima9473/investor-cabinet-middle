import { readFileSync, statSync } from "node:fs";
import { X509Certificate } from "node:crypto";
import { isIP } from "node:net";

import { z } from "zod";

import { ApiError } from "../../errors/apiError";

const TBANK_REST_PATH = "/rest/tinkoff.public.invest.api.contract.v1";
const TBANK_HOSTS = new Set([
    "invest-public-api.tbank.ru",
    "sandbox-invest-public-api.tbank.ru",
]);
const MAX_SECRET_FILE_BYTES = 16_384;
const MAX_CA_CERTIFICATE_BYTES = 65_536;
const RUSSIAN_TRUSTED_ROOT_CA_SHA256 = "D2:6D:2D:02:31:B7:C3:9F:92:CC:73:85:12:BA:54:10:35:19:E4:40:5D:68:B5:BD:70:3E:97:88:CA:8E:CF:31";

const environmentSchema = z.object({
    HOST: z.string().trim().min(1),
    PORT: z.coerce.number().int().positive().max(65_535).default(3000),
    PUBLIC_ORIGIN: z.string().trim().min(1),
    SECURITY_MODE: z.enum(["local", "container-local", "production"]),
    TBANK_API_BASE_URL: z.string().url().default(`https://invest-public-api.tbank.ru${TBANK_REST_PATH}`),
    TBANK_CA_CERT_FILE: z.string().trim().min(1).default("certs/russian_trusted_root_ca.pem"),
    TBANK_API_TIMEOUT_MS: z.coerce.number().int().positive().max(60_000).default(10_000),
    TBANK_APP_NAME: z.string().trim().max(128).optional(),
    TBANK_ALLOW_CUSTOM_API_HOST: z.enum(["true", "false"]).optional(),
    TRUSTED_PROXY_IPS: z.string().trim().optional(),
    YANDEX_OAUTH_ALLOWED_USER_IDS: z.string().trim().min(1),
    YANDEX_OAUTH_CLIENT_ID: z.string().trim().min(1).max(256),
    YANDEX_OAUTH_FLOW: z.enum(["callback", "manual-code"]),
    YANDEX_OAUTH_REDIRECT_URI: z.string().trim().min(1),
    YANDEX_OAUTH_TIMEOUT_MS: z.coerce.number().int().positive().max(60_000).default(10_000),
});

export type SecurityMode = "container-local" | "local" | "production";
export type YandexOAuthFlow = "callback" | "manual-code";

export type TBankConfig = {
    apiBaseUrl: string;
    appName?: string;
    caCertificate?: string;
    timeoutMs: number;
    token: string;
};

export type SecurityConfig = {
    host: string;
    mode: SecurityMode;
    port: number;
    publicOrigin: string;
    sessionSecret: string;
    trustedProxyIps: ReadonlySet<string>;
};

export type YandexOAuthConfig = {
    allowedUserIds: ReadonlySet<string>;
    clientId: string;
    clientSecret: string;
    flow: YandexOAuthFlow;
    redirectUri: string;
    timeoutMs: number;
};

export type RuntimeConfig = {
    security: SecurityConfig;
    tBank: TBankConfig;
    yandexOAuth: YandexOAuthConfig;
};

const configurationError = (): ApiError => new ApiError({
    code: "CONFIGURATION_ERROR",
    message: "Service security configuration is invalid",
    status: 503,
});

const normalizeIp = (value: string): string => (
    value.startsWith("::ffff:") && isIP(value.slice(7)) === 4 ? value.slice(7) : value
);

const readSecret = (
    name: "CABINET_SESSION_SECRET" | "TBANK_API_TOKEN" | "YANDEX_OAUTH_CLIENT_SECRET",
    mode: SecurityMode,
): string => {
    const directValue = process.env[name];
    const filePath = process.env[`${name}_FILE`];
    const hasDirectValue = directValue !== undefined;
    const hasFilePath = filePath !== undefined;

    if ((hasDirectValue && hasFilePath) || (mode === "production" && hasDirectValue) || (!hasDirectValue && !hasFilePath)) {
        throw configurationError();
    }

    if (hasFilePath) {
        try {
            const stats = statSync(filePath ?? "");

            if (!stats.isFile() || stats.size <= 0 || stats.size > MAX_SECRET_FILE_BYTES) {
                throw configurationError();
            }

            return readFileSync(filePath ?? "", "utf8").trim();
        } catch {
            throw configurationError();
        }
    }

    return directValue?.trim() ?? "";
};

const readTBankCaCertificate = (filePath: string): string => {
    try {
        const stats = statSync(filePath);

        if (!stats.isFile() || stats.size <= 0 || stats.size > MAX_CA_CERTIFICATE_BYTES) {
            throw configurationError();
        }

        const pem = readFileSync(filePath, "utf8");
        const certificate = new X509Certificate(pem);
        const now = Date.now();

        if (
            !certificate.ca
            || certificate.fingerprint256 !== RUSSIAN_TRUSTED_ROOT_CA_SHA256
            || Date.parse(certificate.validFrom) > now
            || Date.parse(certificate.validTo) <= now
        ) {
            throw configurationError();
        }

        return pem;
    } catch {
        throw configurationError();
    }
};

const parseYandexUserIds = (rawValue: string): ReadonlySet<string> => {
    const values = rawValue.split(",").map((value) => value.trim());
    const uniqueValues = new Set(values);

    if (
        values.length === 0
        || values.some((value) => value.length === 0 || value.length > 256)
        || uniqueValues.size !== values.length
    ) {
        throw configurationError();
    }

    return uniqueValues;
};

const validatePublicOrigin = (rawOrigin: string, mode: SecurityMode): string => {
    try {
        const url = new URL(rawOrigin);
        const localMode = mode !== "production";

        if (
            url.origin !== rawOrigin
            || Boolean(url.username)
            || Boolean(url.password)
            || Boolean(url.search)
            || Boolean(url.hash)
            || (url.protocol !== "http:" && url.protocol !== "https:")
            || (mode === "production" && url.protocol !== "https:")
            || (localMode && url.hostname !== "localhost")
        ) {
            throw configurationError();
        }

        return url.origin;
    } catch {
        throw configurationError();
    }
};

const validateHost = (host: string, mode: SecurityMode): string => {
    const normalizedHost = normalizeIp(host);
    const loopbackHosts = new Set(["127.0.0.1", "::1", "localhost"]);

    if (mode === "local" && !loopbackHosts.has(normalizedHost)) {
        throw configurationError();
    }

    if (mode === "container-local" && !loopbackHosts.has(normalizedHost) && normalizedHost !== "0.0.0.0" && normalizedHost !== "::") {
        throw configurationError();
    }

    return host;
};

const parseTrustedProxyIps = (rawValue: string | undefined, mode: SecurityMode): ReadonlySet<string> => {
    const values = (rawValue ?? "")
        .split(",")
        .map((value) => normalizeIp(value.trim()))
        .filter(Boolean);

    if (values.some((value) => isIP(value) === 0) || (mode === "production" && values.length === 0)) {
        throw configurationError();
    }

    if (mode !== "production" && values.length > 0) {
        throw configurationError();
    }

    return new Set(values);
};

const validateTBankUrl = (rawUrl: string): string => {
    try {
        const url = new URL(rawUrl);

        if (
            url.protocol !== "https:"
            || !TBANK_HOSTS.has(url.hostname)
            || (url.port !== "" && url.port !== "443")
            || Boolean(url.username)
            || Boolean(url.password)
            || Boolean(url.search)
            || Boolean(url.hash)
            || url.pathname !== TBANK_REST_PATH
        ) {
            throw configurationError();
        }

        return `https://${url.hostname}${url.port ? `:${url.port}` : ""}${TBANK_REST_PATH}`;
    } catch {
        throw configurationError();
    }
};

type YandexRedirectValidationInput = {
    flow: YandexOAuthFlow;
    mode: SecurityMode;
    publicOrigin: string;
    rawUri: string;
};

const validateYandexRedirectUri = ({
    flow,
    mode,
    publicOrigin,
    rawUri,
}: YandexRedirectValidationInput): string => {
    if (flow === "manual-code") {
        if (mode === "production" || rawUri !== "https://oauth.yandex.ru/verification_code") {
            throw configurationError();
        }

        return rawUri;
    }

    try {
        const url = new URL(rawUri);

        if (
            (url.protocol !== "http:" && url.protocol !== "https:")
            || (mode === "production" && url.protocol !== "https:")
            || (mode !== "production" && url.hostname !== "localhost")
            || url.origin !== publicOrigin
            || Boolean(url.username)
            || Boolean(url.password)
            || Boolean(url.search)
            || Boolean(url.hash)
            || !url.pathname.endsWith("/auth/yandex/callback")
        ) {
            throw configurationError();
        }

        return url.toString();
    } catch {
        throw configurationError();
    }
};

let cachedConfig: RuntimeConfig | undefined;

export const getRuntimeConfig = (): RuntimeConfig => {
    if (cachedConfig) {
        return cachedConfig;
    }

    const parsed = environmentSchema.safeParse(process.env);

    if (!parsed.success || parsed.data.TBANK_ALLOW_CUSTOM_API_HOST === "true") {
        throw configurationError();
    }

    const { data } = parsed;
    const sessionSecret = readSecret("CABINET_SESSION_SECRET", data.SECURITY_MODE);
    const token = readSecret("TBANK_API_TOKEN", data.SECURITY_MODE);
    const yandexClientSecret = readSecret("YANDEX_OAUTH_CLIENT_SECRET", data.SECURITY_MODE);
    const publicOrigin = validatePublicOrigin(data.PUBLIC_ORIGIN, data.SECURITY_MODE);

    if (
        sessionSecret.length < 32
        || sessionSecret.length > 4_096
        || token.length === 0
        || token.length > 8_192
        || yandexClientSecret.length < 16
        || yandexClientSecret.length > 4_096
    ) {
        throw configurationError();
    }

    cachedConfig = {
        security: {
            host: validateHost(data.HOST, data.SECURITY_MODE),
            mode: data.SECURITY_MODE,
            port: data.PORT,
            publicOrigin,
            sessionSecret,
            trustedProxyIps: parseTrustedProxyIps(data.TRUSTED_PROXY_IPS, data.SECURITY_MODE),
        },
        tBank: {
            apiBaseUrl: validateTBankUrl(data.TBANK_API_BASE_URL),
            appName: data.TBANK_APP_NAME || undefined,
            caCertificate: readTBankCaCertificate(data.TBANK_CA_CERT_FILE),
            timeoutMs: data.TBANK_API_TIMEOUT_MS,
            token,
        },
        yandexOAuth: {
            allowedUserIds: parseYandexUserIds(data.YANDEX_OAUTH_ALLOWED_USER_IDS),
            clientId: data.YANDEX_OAUTH_CLIENT_ID,
            clientSecret: yandexClientSecret,
            flow: data.YANDEX_OAUTH_FLOW,
            redirectUri: validateYandexRedirectUri({
                flow: data.YANDEX_OAUTH_FLOW,
                mode: data.SECURITY_MODE,
                publicOrigin,
                rawUri: data.YANDEX_OAUTH_REDIRECT_URI,
            }),
            timeoutMs: data.YANDEX_OAUTH_TIMEOUT_MS,
        },
    };

    return cachedConfig;
};

export const getTBankConfig = (): TBankConfig => getRuntimeConfig().tBank;
