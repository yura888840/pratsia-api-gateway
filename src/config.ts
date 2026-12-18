function origin(value: string) {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password ||
        url.pathname !== "/" || url.search || url.hash) {
        throw new Error("Expected an HTTP(S) origin without credentials, path, query or fragment");
    }
    return url;
}

function integer(value: string, maximum: number) {
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1 || n > maximum) throw new Error("Invalid numeric setting: " + value);
    return n;
}

export function config(env: NodeJS.ProcessEnv = process.env) {
    const port = integer(env.PORT ?? "8080", 65535);
    const upstream = origin(env.NEXTJS_ORIGIN ?? "http://127.0.0.1:3000");
    const site = origin(env.PRATSIA_ORIGIN ?? "http://localhost:" + port);
    if (site.origin === upstream.origin) throw new Error("NEXTJS_ORIGIN must point directly to Next.js");
    const token = env.API_GATEWAY_TOKEN?.trim();
    const key = env.GO_MATCHING_API_KEY?.trim();
    const target = env.GO_MATCHING_ORIGIN?.trim();
    if ((token || key || target) && (!token || !key || !target || token.length < 32 || token === key)) {
        throw new Error("Matching needs an origin, a distinct Go API key and a gateway token of 32+ characters");
    }
    const matching = target && token && key ? { origin: origin(target), token, key } : undefined;
    if (matching && [site.origin, upstream.origin].includes(matching.origin.origin))
        throw new Error("GO_MATCHING_ORIGIN must point to the separate Go service");
    return {
        matching,
        host: env.HOST ?? "127.0.0.1", port, upstream, site,
        timeout: integer(env.UPSTREAM_TIMEOUT_MS ?? "20000", 120000),
        maxBody: integer(env.MAX_BODY_BYTES ?? "4194304", 16777216),
    };
}
