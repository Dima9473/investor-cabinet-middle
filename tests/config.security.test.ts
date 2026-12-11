import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";

const CONFIG_CHECK_SCRIPT = `
try {
    require("./dist/lib/constants/env").getRuntimeConfig();
    process.exit(0);
} catch {
    process.exit(17);
}
`;

const runConfigCheck = (env: NodeJS.ProcessEnv): number | null => spawnSync(
    process.execPath,
    ["-e", CONFIG_CHECK_SCRIPT],
    {
        cwd: process.cwd(),
        env,
        stdio: "ignore",
    },
).status;

test("production accepts file secrets and rejects unsafe OAuth configuration", (context) => {
    const secretsDirectory = mkdtempSync(join(tmpdir(), "investor-middle-config-"));
    context.after(() => rmSync(secretsDirectory, { force: true, recursive: true }));
    const sessionSecretFile = join(secretsDirectory, "session-secret");
    const tBankTokenFile = join(secretsDirectory, "tbank-token");
    const yandexClientSecretFile = join(secretsDirectory, "yandex-client-secret");
    writeFileSync(sessionSecretFile, "local-test-session-secret-1234567890abcdef", { mode: 0o600 });
    writeFileSync(tBankTokenFile, "fake-read-only-token", { mode: 0o600 });
    writeFileSync(yandexClientSecretFile, "fake-yandex-client-secret", { mode: 0o600 });

    const validEnvironment: NodeJS.ProcessEnv = {
        CABINET_SESSION_SECRET_FILE: sessionSecretFile,
        HOST: "127.0.0.1",
        PORT: "3000",
        PUBLIC_ORIGIN: "https://cabinet.example",
        SECURITY_MODE: "production",
        TBANK_API_BASE_URL: "https://invest-public-api.tbank.ru/rest/tinkoff.public.invest.api.contract.v1",
        TBANK_API_TIMEOUT_MS: "10000",
        TBANK_API_TOKEN_FILE: tBankTokenFile,
        TRUSTED_PROXY_IPS: "127.0.0.1",
        YANDEX_OAUTH_ALLOWED_USER_IDS: "user-123,user-456",
        YANDEX_OAUTH_CLIENT_ID: "fake-client-id",
        YANDEX_OAUTH_CLIENT_SECRET_FILE: yandexClientSecretFile,
        YANDEX_OAUTH_FLOW: "callback",
        YANDEX_OAUTH_REDIRECT_URI: "https://cabinet.example/api/auth/yandex/callback",
        YANDEX_OAUTH_TIMEOUT_MS: "10000",
    };
    assert.equal(runConfigCheck(validEnvironment), 0);
    assert.equal(runConfigCheck({
        ...validEnvironment,
        TBANK_CA_CERT_FILE: sessionSecretFile,
    }), 17);

    const directSecretEnvironment: NodeJS.ProcessEnv = {
        ...validEnvironment,
        YANDEX_OAUTH_CLIENT_SECRET: "fake-yandex-client-secret",
    };
    delete directSecretEnvironment.YANDEX_OAUTH_CLIENT_SECRET_FILE;
    assert.equal(runConfigCheck(directSecretEnvironment), 17);

    assert.equal(runConfigCheck({
        ...validEnvironment,
        TBANK_ALLOW_CUSTOM_API_HOST: "true",
    }), 17);
    assert.equal(runConfigCheck({
        ...validEnvironment,
        TBANK_API_BASE_URL: "https://attacker.example/rest/tinkoff.public.invest.api.contract.v1",
    }), 17);
    assert.equal(runConfigCheck({
        ...validEnvironment,
        PUBLIC_ORIGIN: "http://cabinet.example",
    }), 17);
    assert.equal(runConfigCheck({
        ...validEnvironment,
        YANDEX_OAUTH_ALLOWED_USER_IDS: "",
    }), 17);
    assert.equal(runConfigCheck({
        ...validEnvironment,
        YANDEX_OAUTH_ALLOWED_USER_IDS: "user-123,user-123",
    }), 17);
    assert.equal(runConfigCheck({
        ...validEnvironment,
        YANDEX_OAUTH_REDIRECT_URI: "https://api.example/auth/yandex/callback",
    }), 17);
    assert.equal(runConfigCheck({
        ...validEnvironment,
        YANDEX_OAUTH_REDIRECT_URI: "https://cabinet.example/api/auth/yandex/callback?next=/",
    }), 17);
    assert.equal(runConfigCheck({
        ...validEnvironment,
        YANDEX_OAUTH_FLOW: "manual-code",
        YANDEX_OAUTH_REDIRECT_URI: "https://oauth.yandex.ru/verification_code",
    }), 17);
    assert.equal(runConfigCheck({
        ...validEnvironment,
        YANDEX_OAUTH_FLOW: "unexpected",
    }), 17);
    const missingFlowEnvironment = { ...validEnvironment };
    delete missingFlowEnvironment.YANDEX_OAUTH_FLOW;
    assert.equal(runConfigCheck(missingFlowEnvironment), 17);
});

test("local modes accept only the exact redirect URI for the selected OAuth flow", (context) => {
    const secretsDirectory = mkdtempSync(join(tmpdir(), "investor-middle-local-config-"));
    context.after(() => rmSync(secretsDirectory, { force: true, recursive: true }));
    const sessionSecretFile = join(secretsDirectory, "session-secret");
    const tBankTokenFile = join(secretsDirectory, "tbank-token");
    const yandexClientSecretFile = join(secretsDirectory, "yandex-client-secret");
    writeFileSync(sessionSecretFile, "local-test-session-secret-1234567890abcdef", { mode: 0o600 });
    writeFileSync(tBankTokenFile, "fake-read-only-token", { mode: 0o600 });
    writeFileSync(yandexClientSecretFile, "fake-yandex-client-secret", { mode: 0o600 });

    const validManualEnvironment: NodeJS.ProcessEnv = {
        CABINET_SESSION_SECRET_FILE: sessionSecretFile,
        HOST: "127.0.0.1",
        PORT: "3000",
        PUBLIC_ORIGIN: "http://localhost:9001",
        SECURITY_MODE: "local",
        TBANK_API_BASE_URL: "https://invest-public-api.tbank.ru/rest/tinkoff.public.invest.api.contract.v1",
        TBANK_API_TIMEOUT_MS: "10000",
        TBANK_API_TOKEN_FILE: tBankTokenFile,
        YANDEX_OAUTH_ALLOWED_USER_IDS: "user-123",
        YANDEX_OAUTH_CLIENT_ID: "fake-client-id",
        YANDEX_OAUTH_CLIENT_SECRET_FILE: yandexClientSecretFile,
        YANDEX_OAUTH_FLOW: "manual-code",
        YANDEX_OAUTH_REDIRECT_URI: "https://oauth.yandex.ru/verification_code",
        YANDEX_OAUTH_TIMEOUT_MS: "10000",
    };
    assert.equal(runConfigCheck(validManualEnvironment), 0);
    assert.equal(runConfigCheck({
        ...validManualEnvironment,
        SECURITY_MODE: "container-local",
        HOST: "0.0.0.0",
    }), 0);
    assert.equal(runConfigCheck({
        ...validManualEnvironment,
        YANDEX_OAUTH_REDIRECT_URI: "https://oauth.yandex.ru/verification_code/",
    }), 17);
    assert.equal(runConfigCheck({
        ...validManualEnvironment,
        YANDEX_OAUTH_REDIRECT_URI: "http://localhost:9001/api/auth/yandex/callback",
    }), 17);
    assert.equal(runConfigCheck({
        ...validManualEnvironment,
        YANDEX_OAUTH_FLOW: "callback",
    }), 17);
    assert.equal(runConfigCheck({
        ...validManualEnvironment,
        YANDEX_OAUTH_FLOW: "callback",
        YANDEX_OAUTH_REDIRECT_URI: "http://localhost:9001/api/auth/yandex/callback",
    }), 0);
});
