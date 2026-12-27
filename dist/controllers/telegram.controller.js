"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.verifyTelegramWebhookSecret = verifyTelegramWebhookSecret;
exports.telegramWebhook = telegramWebhook;
const crypto_1 = require("crypto");
const config_1 = require("../config");
const bootstrap_1 = require("../telegram/bootstrap");
const logger_1 = require("../utils/logger");
const SECRET_HEADER = 'x-telegram-bot-api-secret-token';
function safeEqual(a, b) {
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length !== bufB.length)
        return false;
    return (0, crypto_1.timingSafeEqual)(bufA, bufB);
}
/** Verifies Telegram's shared secret header before any parsing/processing happens. */
function verifyTelegramWebhookSecret(req, res, next) {
    const provided = req.header(SECRET_HEADER);
    if (!config_1.telegramConfig.enabled || !provided || !safeEqual(provided, config_1.telegramConfig.webhookSecret)) {
        (0, logger_1.logEvent)('warn', { event: 'channel.webhook.rejected', requestId: req.correlationId, provider: 'telegram' });
        res.status(401).json({ success: false, error: { code: 'CHANNEL_WEBHOOK_AUTH_FAILED', statusCode: 401, message: 'Unauthorized' } });
        return;
    }
    next();
}
/**
 * Persists the update as a durable ChannelInboundJob and acknowledges — never
 * invokes the Assistant or Telegram delivery in the request path (see
 * docs/product/decisions/015). `telegramService.handleUpdate` is awaited only
 * long enough to durably accept the update (bounded DB writes); the inbound/
 * outbound workers do the rest independently of webhook latency. Handled
 * updates, including unsupported/duplicate ones, return 200. Failed durable
 * acceptance returns 503 so Telegram can retry.
 */
async function telegramWebhook(req, res) {
    if (bootstrap_1.telegramService) {
        try {
            await bootstrap_1.telegramService.handleUpdate(req.body, req.correlationId);
        }
        catch {
            (0, logger_1.logEvent)('error', { event: 'channel.webhook.accept_failed', requestId: req.correlationId, provider: 'telegram' });
            res.status(503).json({ success: false, error: { code: 'CHANNEL_WEBHOOK_UNAVAILABLE', statusCode: 503, message: 'Webhook temporarily unavailable' } });
            return;
        }
    }
    res.status(200).json({ ok: true });
}
//# sourceMappingURL=telegram.controller.js.map