import http from "node:http";
import https from "node:https";
import { randomUUID, timingSafeEqual } from "node:crypto";
import { pipeline } from "node:stream";
import type { config } from "./config.ts";
import { methods } from "./routes.ts";

type Settings = ReturnType<typeof config>;
const requestFields = ["accept", "accept-language", "content-type", "cookie", "origin", "user-agent"];
const responseFields = ["content-type", "content-length", "content-encoding", "set-cookie",
    "location", "retry-after", "www-authenticate", "vary", "allow"];

function send(res: http.ServerResponse, status: number, body: object) {
    if (res.destroyed || res.writableEnded) return;
    if (res.headersSent) return res.destroy();
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
}

async function readBody(req: http.IncomingMessage, limit: number) {
    if (Number(req.headers["content-length"]) > limit) return null;
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > limit) return null;
        chunks.push(chunk);
    }
    return Buffer.concat(chunks, size);
}

function proxy(req: http.IncomingMessage, res: http.ServerResponse, cfg: Settings,
               body: Buffer, requestId: string) {
    const headers: http.OutgoingHttpHeaders = {
        host: cfg.site.host,
        "x-forwarded-host": cfg.site.host,
        "x-forwarded-proto": cfg.site.protocol.slice(0, -1),
        "x-request-id": requestId,
        "content-length": body.length,
    };
    for (const key of requestFields) {
        if (req.headers[key] !== undefined) headers[key] = req.headers[key];
    }

    // Only the configured URL controls the connection. Preserve the raw query for OAuth.
    const transport = cfg.upstream.protocol === "https:" ? https : http;
    const out = transport.request(cfg.upstream, {
        method: req.method, path: req.url, headers,
        ...(transport === https ? { servername: cfg.upstream.hostname } : {}),
    });
    let expired = false;
    const timer = setTimeout(() => {
        expired = true;
        out.destroy();
        send(res, 504, { error: "upstream_timeout" });
    }, cfg.timeout);
    res.once("close", () => {
        clearTimeout(timer);
        if (!res.writableFinished) out.destroy();
    });
    out.on("error", () => send(res, expired ? 504 : 502,
        { error: expired ? "upstream_timeout" : "upstream_unavailable" }));
    out.on("response", upstream => {
        if (res.destroyed || res.writableEnded) return upstream.destroy();
        for (const key of responseFields) {
            const value = upstream.headers[key];
            if (value !== undefined) res.setHeader(key, value);
        }
        res.writeHead(upstream.statusCode ?? 502);
        pipeline(upstream, res, () => clearTimeout(timer));
    });
    out.end(body);
}

const matchPath = "/internal/matching/v1/matches";

async function match(req: http.IncomingMessage, res: http.ServerResponse, cfg: Settings, id: string) {
    const target = cfg.matching;
    if (!target) return send(res, 503, { error: "matching_disabled" });
    if (req.method !== "POST") {
        res.setHeader("allow", "POST");
        return send(res, 405, { error: "method_not_allowed" });
    }
    const supplied = Buffer.from(req.headers.authorization ?? "");
    const expected = Buffer.from("Bearer " + target.token);
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected))
        return send(res, 401, { error: "unauthorized" });
    if (req.headers["content-type"]?.split(";")[0].trim() !== "application/json")
        return send(res, 415, { error: "expected_json" });
    const body = await readBody(req, Math.min(1024, cfg.maxBody));
    if (!body) {
        res.setHeader("connection", "close");
        return send(res, 413, { error: "body_too_large" });
    }
    const { vacancy_id, top = 100 } = JSON.parse(body.toString()) ?? {};
    if (!Number.isSafeInteger(vacancy_id) || vacancy_id < 1 || !Number.isInteger(top) || top < 1 || top > 1000)
        return send(res, 400, { error: "invalid_matching_request" });

    const timeout = AbortSignal.timeout(Math.min(15000, cfg.timeout));
    const controller = new AbortController();
    res.once("close", () => controller.abort());
    try {
        const response = await fetch(new URL("/api/v1/matches", target.origin), {
            method: "POST", redirect: "error", signal: AbortSignal.any([timeout, controller.signal]),
            headers: { "content-type": "application/json", "x-api-key": target.key, "x-request-id": id },
            body: JSON.stringify({ vacancy_id, top }),
        });
        if (!response.ok) {
            await response.body?.cancel();
            return send(res, response.status === 404 ? 404 : 502, { error: "matching_failed" });
        }
        const result = await response.json();
        if (result?.data?.vacancy_id !== vacancy_id) return send(res, 502, { error: "invalid_match_response" });
        return send(res, 200, result);
    } catch {
        return send(res, timeout.aborted ? 504 : 502, { error: "matching_unavailable" });
    }
}

export function gateway(cfg: Settings, log = console.log) {
    return http.createServer({ requestTimeout: 30000, headersTimeout: 10000 }, async (req, res) => {
        const id = randomUUID();
        const started = Date.now();
        const path = req.url?.split("?", 1)[0] ?? "";
        const allowed = methods.get(path);
        res.setHeader("x-request-id", id);
        res.setHeader("cache-control", "no-store");
        res.setHeader("x-content-type-options", "nosniff");
        res.on("finish", () => log(JSON.stringify({
            id, method: req.method, path: allowed || path === matchPath || path === "/healthz" ? path : "unknown",
            status: res.statusCode, ms: Date.now() - started,
        })));
        if (path === "/healthz" && req.method === "GET") return send(res, 200, { ok: true });
        if (req.url === matchPath) {
            try { return await match(req, res, cfg, id); }
            catch { return send(res, 400, { error: "invalid_request" }); }
        }
        if (!allowed) return send(res, 404, { error: "unknown_route" });
        if (!allowed.includes(req.method ?? "")) {
            res.setHeader("allow", allowed.join(", "));
            return send(res, 405, { error: "method_not_allowed" });
        }
        if (req.method === "POST" && req.headers.origin !== cfg.site.origin)
            return send(res, 403, { error: "invalid_origin" });
        if (req.headers["content-encoding"] && req.headers["content-encoding"] !== "identity")
            return send(res, 415, { error: "unsupported_encoding" });
        try {
            const body = await readBody(req, req.method === "GET" ? 0 : cfg.maxBody);
            if (!body) {
                res.setHeader("connection", "close");
                return send(res, 413, { error: "body_too_large" });
            }
            if (!res.destroyed) proxy(req, res, cfg, body, id);
        } catch {
            send(res, 400, { error: "invalid_request" });
        }
    });
}
