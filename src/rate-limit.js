// One atomic operation per request. A rejected request never extends the window.
const consume = `
local count = redis.call('INCR', KEYS[1])
if count == 1 then redis.call('EXPIRE', KEYS[1], ARGV[1]) end
return {count, redis.call('PTTL', KEYS[1])}
`;

export function rateConfig(env) {
    const url = env.REDIS_URL?.trim();
    if (!url) return null;
    if (!["redis:", "rediss:"].includes(new URL(url).protocol)) throw new Error("Invalid REDIS_URL");
    function number(name, fallback) {
        const value = Number(env[name] ?? fallback);
        if (!Number.isSafeInteger(value) || value <= 0 || value > 1000000)
            throw new Error("Invalid " + name);
        return value;
    }
    const prefix = env.RATE_LIMIT_PREFIX ?? "pratsia";
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(prefix)) throw new Error("Invalid RATE_LIMIT_PREFIX");
    return { url, prefix, seconds: number("RATE_LIMIT_WINDOW_SECONDS", 60), limits: {
        chat: number("RATE_LIMIT_CHAT", 30),
        matching: number("RATE_LIMIT_MATCHING", 5),
        ai: number("RATE_LIMIT_AI", 10),
    } };
}

export function rateLimiter(settings) {
    let client;
    let opening;
    let closed = false;
    async function open() {
        // The frontend's unit tests can load the gateway without installing its optional runtime.
        const { createClient } = await import("@redis/client");
        if (closed) throw new Error("Gateway closed");
        client = createClient({
            url: settings.url,
            disableOfflineQueue: true,
            socket: { connectTimeout: 700, reconnectStrategy: false },
        });
        client.on("error", () => {}); // Request failures become 503; never log Redis credentials.
        await client.connect();
        return client;
    }
    function close() {
        if (client?.isOpen) client.destroy();
    }
    return {
        close() { closed = true; close(); },
        async check(service, subject) {
            const limit = settings.limits[service];
            const key = settings.prefix + ":gateway:" + service + ":" + subject;
            const db = client?.isReady ? client : await (opening ??= open().finally(() => { opening = null; }));
            const [count, ttl] = await db.eval(consume, {
                keys: [key], arguments: [String(settings.seconds)],
            });
            if (ttl < 0) throw new Error("Redis counter has no expiration");
            return count > limit ? Math.max(1, Math.ceil(ttl / 1000)) : 0;
        },
        async retryAfter(service, subject) {
            let timer;
            const deadline = new Promise((_, reject) => {
                timer = setTimeout(() => {
                    reject(new Error("Redis timeout"));
                    close();
                }, 1000);
            });
            try {
                return await Promise.race([this.check(service, subject), deadline]);
            } finally {
                clearTimeout(timer);
            }
        },
    };
}
