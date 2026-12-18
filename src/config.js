import { rateConfig } from "./rate-limit.js";

// Fixed ingress paths. Destinations can only come from the gateway environment.
export function config(env = process.env) {
    const token = env.API_GATEWAY_TOKEN?.trim();
    if (!token || token.length < 32) throw new Error("Set API_GATEWAY_TOKEN (32+ characters)");
    const port = Number(env.PORT ?? 8080);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid PORT");
    const key = env.GO_MATCHING_API_KEY?.trim();
    if (key === token)
        throw new Error("GO_MATCHING_API_KEY must differ from API_GATEWAY_TOKEN");

    function target(name) {
        const value = env[name]?.trim();
        if (!value) return null;
        const url = new URL(value);
        if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
            url.search || url.hash || url.pathname === "/") throw new Error("Invalid endpoint " + name);
        return url;
    }

    const routes = new Map([
        ["/chat", { service: "chat", target: target("NESTJS_CHAT_URL"), timeout: 13000, limit: 32768 }],
        ["/ai", { service: "ai", target: target("AI_UPSTREAM_URL"), timeout: 15000, limit: 65536 }],
        ["/matching", { service: "matching", target: key ? target("GO_MATCHING_URL") : null, timeout: 15000, limit: 1024, key }],
    ]);
    // Keep previously deployed callers working during migration.
    routes.set("/matchCandidates", routes.get("/matching"));
    routes.set("/internal/matching/v1/matches", routes.get("/matching"));
    return { rate: rateConfig(env), token, routes, port, host: env.HOST ?? "127.0.0.1" };
}
