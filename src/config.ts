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
    return {
        host: env.HOST ?? "127.0.0.1", port, upstream, site,
        timeout: integer(env.UPSTREAM_TIMEOUT_MS ?? "20000", 120000),
        maxBody: integer(env.MAX_BODY_BYTES ?? "4194304", 16777216),
    };
}
