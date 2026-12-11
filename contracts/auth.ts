export type CabinetRole = "investor";

export type AuthSessionData = {
    authenticated: true;
    csrfToken: string;
    expiresAt: string;
    user: {
        displayName: string;
        id: string;
        role: CabinetRole;
    };
};

export type YandexOAuthStartRequest = {
    returnTo?: string;
};

export type YandexOAuthCallbackStartResponse = {
    data: {
        authorizationUrl: string;
        completionMode: "redirect";
    };
};

export type YandexOAuthManualStartResponse = {
    data: {
        authorizationUrl: string;
        completionMode: "manual-code";
        flowId: string;
    };
};

export type YandexOAuthStartResponse = YandexOAuthCallbackStartResponse | YandexOAuthManualStartResponse;

export type YandexOAuthCompleteRequest = {
    code: string;
    flowId: string;
};

export type YandexOAuthCompleteResponse = {
    data: AuthSessionData;
};

export type SessionResponse = {
    data: AuthSessionData;
};

export type LogoutResponse = {
    data: {
        authenticated: false;
    };
};
