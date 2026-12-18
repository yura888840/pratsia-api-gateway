import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { config } from "../src/config.js";
import { gateway } from "../src/gateway.js";

const token = "t".repeat(32);
const matching = "/matching";

async function setup(t, overrides = {}) {
    async function listen(server) {
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        t.after(() => { server.close(); server.closeAllConnections(); });
        return "http://127.0.0.1:" + server.address().port;
    }
    const calls = [], logs = [];
    const origin = await listen(createServer(async (req, res) => {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        calls.push({ path: req.url, headers: req.headers, body: JSON.parse(raw) });
        if (req.url === "/redirect") res.writeHead(307, { location: "/other" });
        if (req.url === "/hang") return;
        if (req.url === "/bad-json") return res.end("not JSON");
        if (req.url.startsWith("/status/")) res.writeHead(Number(req.url.slice(8)));
        if (req.url === "/fail") res.writeHead(500);
        res.end(JSON.stringify(req.url === "/chat" ? { sessionId: "test" } : { data: { vacancy_id: 7 } }));
    }));
    const settings = config({
        API_GATEWAY_TOKEN: token, NESTJS_CHAT_URL: origin + "/chat",
        GO_MATCHING_URL: origin + "/api/v1/matches", GO_MATCHING_API_KEY: "go-key",
        ...overrides,
    });
    const base = await listen(gateway(settings, line => logs.push(line)));
    function post(path, body, secret = token) {
        return fetch(base + path, {
            method: "POST", headers: { authorization: "Bearer " + secret, "content-type": "application/json",
                cookie: "secret=1", "x-api-key": "fake" },
            body: JSON.stringify(body),
        });
    }
    return { base, post, calls, settings, origin, logs };
}

test("chat and matching isolate headers, body fields and credentials", async t => {
    const { post, calls, logs } = await setup(t);
    assert.equal((await post("/chat", { action: "start", url: "http://other" })).status, 200);
    assert.equal((await post(matching, { vacancy_id: 7, top: 5, workers: 50 })).status, 200);
    assert.deepEqual(calls.map(c => [c.path, c.body]), [
        ["/chat", { action: "start" }], ["/api/v1/matches", { vacancy_id: 7, top: 5 }],
    ]);
    assert.equal(calls[0].headers["x-api-key"], undefined);
    assert.equal(calls[1].headers["x-api-key"], "go-key");
    for (const call of calls) {
        assert.equal(call.headers.authorization, undefined);
        assert.equal(call.headers.cookie, undefined);
    }
    assert.doesNotMatch(logs.join(), /go-key|tttttttt|secret/);
});

test("no catch-all proxy, credentials and limits checked before forwarding", async t => {
    const { post, base, calls } = await setup(t);
    assert.equal((await fetch(base + "/healthz")).status, 200);
    assert.equal((await fetch(base + "/chat")).status, 405);
    for (const path of ["/api/jobs", "/api/chat", "/chat?url=other"]) {
        assert.equal((await post(path, {})).status, 404);
    }
    for (const path of [matching, "/chat", "/ai"]) assert.equal((await post(path, {}, "bad")).status, 401);
    assert.equal((await post(matching, { vacancy_id: -1 })).status, 400);
    assert.equal((await post("/ai", {})).status, 503);
    assert.equal((await post("/chat", { action: "wrong" })).status, 400);
    assert.equal((await post("/chat", { message: "x".repeat(33000) })).status, 413);
    assert.equal(calls.length, 0);
});

test("disabled targets, upstream errors and redirects fail closed", async t => {
    const { post, calls, settings, origin } = await setup(t, { NESTJS_CHAT_URL: "" });
    assert.equal((await post("/chat", { action: "start" })).status, 503);
    for (const path of ["/redirect", "/fail"]) {
        settings.routes.get("/chat").target = new URL(origin + path);
        assert.equal((await post("/chat", { action: "start" })).status, 502);
    }
    assert.equal(calls.length, 2);
});

test("startup requires a token and separate service credentials", () => {
    assert.throws(() => config({ NESTJS_CHAT_URL: "http://localhost:3001/chat" }));
    assert.throws(() => config({ API_GATEWAY_TOKEN: token, GO_MATCHING_API_KEY: token }));
});

test("missing targets return 503 without stopping the gateway", async t => {
    const { post, base, calls } = await setup(t, { NESTJS_CHAT_URL: "", GO_MATCHING_URL: "", GO_MATCHING_API_KEY: "" });
    assert.equal((await fetch(base + "/healthz")).status, 200);
    for (const path of ["/chat", matching, "/ai"]) {
        const response = await post(path, {});
        assert.equal(response.status, 503);
        assert.deepEqual(await response.json(), { error: "service_unavailable" });
    }
    assert.equal(calls.length, 0);
});

test("missing Go credentials disable only matching", async t => {
    const { post, calls } = await setup(t, { GO_MATCHING_API_KEY: "" });
    assert.equal((await post(matching, { vacancy_id: 7 })).status, 503);
    assert.equal((await post("/chat", { action: "start" })).status, 200);
    assert.deepEqual(calls.map(c => c.path), ["/chat"]);
});

test("connection refusal and timeout return 503, then the service can recover", async t => {
    const { settings, post, origin } = await setup(t);
    const route = settings.routes.get("/chat");
    const unused = createServer();
    unused.listen(0, "127.0.0.1");
    await once(unused, "listening");
    route.target = new URL("http://127.0.0.1:" + unused.address().port + "/chat");
    await new Promise(resolve => unused.close(resolve));
    const start = () => post("/chat", { action: "start" });
    assert.equal((await start()).status, 503);
    route.target = new URL(origin + "/hang");
    route.timeout = 60;
    assert.equal((await start()).status, 503);
    route.target = new URL(origin + "/chat");
    route.timeout = 1000;
    assert.equal((await start()).status, 200);
});

test("upstream access failures are distinct from caller auth, unknown vacancies and malformed responses", async t => {
    const { settings, post, origin } = await setup(t);
    for (const [path, body] of [["/chat", { action: "start" }], [matching, { vacancy_id: 7 }], ["/ai", {}]]) {
        const route = settings.routes.get(path);
        for (const status of [401, 403, 408, 502, 503, 504]) {
            route.target = new URL(origin + "/status/" + status);
            const response = await post(path, body);
            assert.equal(response.status, 503);
            assert.deepEqual(await response.json(), { error: "service_unavailable" });
        }
        route.target = new URL(origin + "/bad-json");
        assert.equal((await post(path, body)).status, 502);
    }
    settings.routes.get(matching).target = new URL(origin + "/status/404");
    assert.equal((await post(matching, { vacancy_id: 7 })).status, 404);
});
