import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { config } from "../src/config.js";
import { gateway } from "../src/gateway.js";

const token = "z".repeat(32);
const redis = process.env.TEST_REDIS_URL;
async function listen(t, server) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.close(); server.closeAllConnections(); });
    return "http://127.0.0.1:" + server.address().port;
}

async function setup(t, url, seconds = 60) {
    let calls = 0;
    const target = await listen(t, createServer((req, res) => {
        calls++;
        req.resume();
        assert.equal(req.headers["x-rate-limit-subject"], undefined);
        res.end(JSON.stringify({ data: { vacancy_id: 7 } }));
    }));
    const settings = config({
        API_GATEWAY_TOKEN: token, NESTJS_CHAT_URL: target + "/chat", AI_UPSTREAM_URL: target + "/ai",
        GO_MATCHING_URL: target + "/matches", GO_MATCHING_API_KEY: "separate", REDIS_URL: url,
        RATE_LIMIT_PREFIX: randomUUID(), RATE_LIMIT_CHAT: "3", RATE_LIMIT_MATCHING: "1",
        RATE_LIMIT_AI: "1", RATE_LIMIT_WINDOW_SECONDS: String(seconds),
    });
    const first = await listen(t, gateway(settings, () => {}));
    const second = await listen(t, gateway(settings, () => {}));
    const post = (path, replica = first, subject = "a".repeat(64), secret = token) =>
        fetch(replica + path, { method: "POST", headers: {
            authorization: "Bearer " + secret, "content-type": "application/json",
            "x-rate-limit-subject": subject,
        }, body: JSON.stringify({ action: "start", vacancy_id: 7 }) });
    return { post, first, second, calls: () => calls };
}

test("invalid limits fail at startup", () => {
    for (const value of ["0", "-1", "1.5", "bad"])
        assert.throws(() => config({ API_GATEWAY_TOKEN: token, REDIS_URL: "redis://localhost", RATE_LIMIT_CHAT: value }));
});

test("Redis outage returns 503 without reaching upstream; health and auth still work", async t => {
    const unused = createServer();
    const origin = await listen(t, unused);
    await new Promise(resolve => unused.close(resolve));
    const { post, first, calls } = await setup(t, origin.replace("http:", "redis:"));
    assert.equal((await post("/chat")).status, 503);
    assert.equal((await post("/chat", first, "a", "bad")).status, 401);
    assert.equal((await fetch(first + "/healthz")).status, 200);
    assert.equal(calls(), 0);
});

test("concurrent requests across replicas, canonical aliases and independent clients", { skip: !redis }, async t => {
    const { post, first, second, calls } = await setup(t, redis);
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => post("/chat", i % 2 ? first : second)));
    assert.equal(results.filter(r => r.status === 200).length, 3);
    assert.equal(calls(), 3);
    for (const r of results.filter(r => r.status !== 200)) {
        assert.equal(r.status, 429);
        const retryAfter = Number(r.headers.get("retry-after"));
        assert.ok(retryAfter >= 1 && retryAfter <= 60);
        assert.deepEqual(await r.json(), { error: "rate_limit_exceeded", retryAfter });
    }
    assert.equal((await post("/chat", second, "b".repeat(64))).status, 200);
    assert.equal((await post("/matching")).status, 200);
    assert.equal((await post("/matchCandidates", second)).status, 429);
    assert.equal((await post("/internal/matching/v1/matches")).status, 429);
    assert.equal((await post("/ai")).status, 200);
    assert.equal((await post("/ai", second)).status, 429);
    assert.equal(calls(), 6);
});

test("shared fallback counter expires", { skip: !redis }, async t => {
    const { post, first, second } = await setup(t, redis, 1);
    assert.equal((await post("/ai", first, "")).status, 200);
    assert.equal((await post("/ai", second, "bad")).status, 429);
    await new Promise(resolve => setTimeout(resolve, 1100));
    assert.equal((await post("/ai", second, "")).status, 200);
});
