import { rateLimiter } from "./rate-limit.js";
import http from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";

function authorized(header, token) {
    const supplied = Buffer.from(header ?? "");
    const expected = Buffer.from("Bearer " + token);
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
}

async function readJson(req, limit) {
    if (Number(req.headers["content-length"]) > limit) return undefined;
    let size = 0;
    const chunks = [];
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > limit) return undefined;
        chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString());
}

function project(body, matching) {
    if (matching) {
        const { vacancy_id, top = 100 } = body ?? {};
        if (Number.isSafeInteger(vacancy_id) && vacancy_id > 0 && Number.isInteger(top) && top >= 1 && top <= 1000)
            return { vacancy_id, top };
    } else {
        const { action, message, sessionId } = body ?? {};
        if (action === "start") return { action };
        if (action === "message" && typeof sessionId === "string" && sessionId.length === 36 &&
            typeof message === "string" && message.trim() && message.length <= 2000)
            return { action, sessionId, message };
    }
    return null;
}

export function gateway(cfg, log = console.log) {
    const limiter = cfg.rate ? rateLimiter(cfg.rate) : null;
    const server = http.createServer({ requestTimeout: 30000, headersTimeout: 10000 }, async (req, res) => {
        const id = randomUUID();
        const started = Date.now();
        const route = cfg.routes.get(req.url);
        const health = req.url === "/healthz";
        res.setHeader("x-request-id", id);
        res.setHeader("cache-control", "no-store");
        res.setHeader("content-type", "application/json");
        res.on("finish", () => log(JSON.stringify({
            id, path: route || health ? req.url : "unknown", status: res.statusCode, ms: Date.now() - started,
        })));
        function send(status, body) {
            if (res.destroyed || res.writableEnded) return;
            res.statusCode = status;
            res.end(JSON.stringify(body));
        }
        if (health && req.method === "GET") return send(200, { ok: true });
        if (!route) return send(404, { error: "unknown_route" });
        if (req.method !== "POST") {
            res.setHeader("allow", "POST");
            return send(405, { error: "method_not_allowed" });
        }
        if (!authorized(req.headers.authorization, cfg.token)) return send(401, { error: "unauthorized" });
        const unavailable = () => send(503, { error: "service_unavailable" });
        if (!route.target) return unavailable();
        if (req.headers["content-type"]?.split(";")[0].trim() !== "application/json")
            return send(415, { error: "expected_json" });
        let payload;
        try {
            const body = await readJson(req, route.limit);
            if (body === undefined) {
                res.setHeader("connection", "close");
                return send(413, { error: "body_too_large" });
            }
            payload = route.service === "ai" ? body : project(body, route.service === "matching");
        } catch {
            return send(400, { error: "invalid_json" });
        }
        if (route.service !== "ai" && !payload) return send(400, { error: "invalid_request" });

        if (limiter) {
            // Only a token-authenticated service can supply this pseudonymous identity.
            const idHeader = req.headers["x-rate-limit-subject"];
            const subject = /^[a-f0-9]{64}$/.test(idHeader ?? "") ? idHeader : "shared";
            try {
                const retry = await limiter.retryAfter(route.service, subject);
                if (retry) {
                    res.setHeader("Retry-After", String(retry));
                    return send(429, { error: "rate_limit_exceeded", retryAfter: retry });
                }
            } catch {
                log(JSON.stringify({ id, event: "rate_limit_unavailable", service: route.service }));
                return unavailable();
            }
            if (res.destroyed) return;
        }
        const timeout = AbortSignal.timeout(route.timeout);
        const disconnected = new AbortController();
        res.once("close", () => disconnected.abort());
        try {
            const headers = { "content-type": "application/json", "x-request-id": id };
            if (route.key) headers["x-api-key"] = route.key;
            const response = await fetch(route.target, {
                method: "POST", headers, body: JSON.stringify(payload), redirect: "manual",
                signal: AbortSignal.any([timeout, disconnected.signal]),
            });
            // The caller already authenticated. An upstream refusal concerns our service credentials.
            if ([401, 403, 408, 502, 503, 504].includes(response.status)) {
                await response.body?.cancel();
                return unavailable();
            }
            if (response.status >= 300 && response.status < 400) {
                await response.body?.cancel();
                return send(502, { error: "upstream_failed" });
            }
            if (route.service === "ai") {
                if (response.status === 204 || response.status === 205) {
                    res.writeHead(response.status);
                    return res.end();
                }
                // The AI endpoint owns its JSON schema. Do not copy upstream headers.
                return send(response.status, await response.json());
            }
            if (!response.ok) {
                await response.body?.cancel();
                const status = route.service === "matching" && response.status === 404 ? 404 : 502;
                return send(status, { error: "upstream_failed" });
            }
            const result = await response.json();
            if (route.service === "matching" && result?.data?.vacancy_id !== payload.vacancy_id)
                return send(502, { error: "invalid_match_response" });
            return send(200, result);
        } catch (error) {
            if (error instanceof SyntaxError && !timeout.aborted)
                return send(502, { error: "invalid_upstream_json" });
            return unavailable();
        }
    });
    if (limiter) server.once("close", () => limiter.close());
    return server;
}
