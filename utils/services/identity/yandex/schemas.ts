import { z } from "zod";

export const yandexTokenResponseSchema = z.object({
    access_token: z.string().min(1).max(8_192),
    token_type: z.string().transform((value) => value.toLowerCase()).pipe(z.literal("bearer")),
}).passthrough();

export const yandexTokenErrorResponseSchema = z.object({
    error: z.string().trim().min(1).max(128),
}).passthrough();

export const yandexProfileResponseSchema = z.object({
    client_id: z.string().min(1).max(256),
    display_name: z.string().trim().min(1).max(256).nullish(),
    id: z.string().min(1).max(256).refine((value) => value === value.trim()),
    login: z.string().trim().min(1).max(256),
    real_name: z.string().trim().min(1).max(256).nullish(),
}).passthrough();
