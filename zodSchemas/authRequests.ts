import { z } from "zod";

export const yandexOAuthStartRequestSchema = z.object({
    returnTo: z.string().min(1).max(2_048).optional(),
}).strict();

export const yandexOAuthCompleteRequestSchema = z.object({
    code: z.string().trim().min(1).max(2_048).regex(/^[\x20-\x7E]+$/),
    flowId: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
}).strict();

export const yandexOAuthCallbackQuerySchema = z.object({
    code: z.string().min(1).max(2_048).optional(),
    error: z.string().min(1).max(128).optional(),
    error_description: z.string().max(1_024).optional(),
    state: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
}).strict().superRefine((value, context) => {
    if (Boolean(value.code) === Boolean(value.error)) {
        context.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Exactly one callback result is required",
        });
    }
});
