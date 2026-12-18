import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";
import { config } from "../src/config.ts";
import { gateway } from "../src/gateway.ts";

const origin = "https://pratsia.com.ua";
async function listen(server: http.Server) {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return "http://127.0.0.1:" + (server.address() as AddressInfo).port;
}

async function setup(t: import("node:test").TestContext, env = {}) {
    const logs: string[] = [];
    let hits = 0;
    const upstream = http.createServer(async (req, res) => {
        hits++;
        if (req.url === "/api/jobs?q=slow") return;
        if (req.url?.startsWith("/api/auth/google/callback")) {
            res.writeHead(303, { location: "/account", "set-cookie": ["a=1; HttpOnly", "b=2; Secure"] });
            return res.end(req.url);
        }
        let body = "";
        for await (const chunk of req) body += chunk;
        res.writeHead(req.url === "/api/moderation" ? 403 : 200, { "content-type": "application/json" });
        res.end(JSON.stringify({ url: req.url, headers: req.headers, method: req.method, body }));
    });
    const target = await listen(upstream);
    const server = gateway(config({ NEXTJS_ORIGIN: target, PRATSIA_ORIGIN: origin, ...env }), s => logs.push(s));
    const base = await listen(server);
    t.after(() => {
        for (const s of [server, upstream]) {
            s.close();
            s.closeAllConnections();
        }
    });
    return { base, upstream, logs, hits: () => hits };
}

test("all 17 method/path pairs reach the backend, including backend denials", async t => {
    const { base, hits } = await setup(t);
    const both = ["platform", "applicant", "company", "employer", "moderation"];
    for (const method of ["GET", "POST"]) {
        const extra = method === "GET" ? ["jobs", "auth/google/callback"]
            : ["auth", "auth/google", "auth/recovery", "chat", "articles"];
        for (const suffix of [...both, ...extra]) {
            const response = await fetch(base + "/api/" + suffix, { method, headers: { origin }, redirect: "manual" });
            assert.equal(response.status, suffix === "moderation" ? 403 : suffix.endsWith("callback") ? 303 : 200);
            await response.text();
        }
    }
    assert.equal(hits(), 17);
});

test("preserves body and session, excludes spoofed identity, logs no secrets", async t => {
    const { base, logs } = await setup(t);
    const body = JSON.stringify({ action: "apply", message: "Тест приватний" });
    const response = await fetch(base + "/api/applicant", {
        method: "POST", body, headers: { origin, cookie: "pratsia_session=secret", "content-type": "application/json",
            "x-user-role": "admin", "x-forwarded-host": "fake", "x-request-id": "fake" },
    });
    const result = await response.json();
    assert.equal(result.body, body);
    assert.equal(result.headers.cookie, "pratsia_session=secret");
    assert.equal(result.headers.origin, origin);
    assert.equal(result.headers["x-user-role"], undefined);
    assert.equal(result.headers["x-forwarded-host"], "pratsia.com.ua");
    assert.equal(result.headers["x-request-id"], response.headers.get("x-request-id"));
    assert.notEqual(result.headers["x-request-id"], "fake");
    assert.doesNotMatch(logs.join(), /secret|приватний/);
});

test("OAuth redirects, multiple cookies, query encoding and redaction", async t => {
    const { base, logs } = await setup(t);
    const path = "/api/auth/google/callback?code=private%2Btoken&state=abc";
    const response = await fetch(base + path, { redirect: "manual" });
    assert.equal(response.status, 303);
    assert.equal(response.headers.get("location"), "/account");
    assert.deepEqual(response.headers.getSetCookie(), ["a=1; HttpOnly", "b=2; Secure"]);
    assert.equal(await response.text(), path);
    assert.doesNotMatch(logs.join(), /private|state=/);
});

test("rejects unknown paths, methods, bad origins and oversized requests locally", async t => {
    const { base, hits } = await setup(t, { MAX_BODY_BYTES: "4" });
    assert.equal((await fetch(base + "/healthz")).status, 200);
    assert.equal((await fetch(base + "/api/jobs/other")).status, 404);
    assert.equal((await fetch(base + "/api/auth")).status, 405);
    for (const headers of [{}, { origin: "https://other.example" }]) {
        assert.equal((await fetch(base + "/api/auth", { method: "POST", headers })).status, 403);
    }
    const result = await fetch(base + "/api/articles", { method: "POST", headers: { origin }, body: "12345" });
    assert.equal(result.status, 413);
    assert.equal(hits(), 0);
});

test("timeout and unavailable server", async t => {
    const { base, upstream } = await setup(t, { UPSTREAM_TIMEOUT_MS: "80" });
    assert.equal((await fetch(base + "/api/jobs?q=slow")).status, 504);
    upstream.close();
    upstream.closeAllConnections();
    assert.equal((await fetch(base + "/api/jobs")).status, 502);
});

test("invalid configuration fails before startup", () => {
    assert.throws(() => config({ NEXTJS_ORIGIN: "file:///tmp" }));
    assert.throws(() => config({ NEXTJS_ORIGIN: origin, PRATSIA_ORIGIN: origin }));
    assert.throws(() => config({ PORT: "0" }));
});

test("chunked body is limited before sending to Next.js", async t => {
    const { base, hits } = await setup(t, { MAX_BODY_BYTES: "4" });
    const status = await new Promise<number | undefined>((resolve, reject) => {
        const req = http.request(base + "/api/chat", { method: "POST", headers: { origin } }, res => {
            res.resume();
            resolve(res.statusCode);
        });
        req.on("error", reject);
        req.write("123");
        req.end("45");
    });
    assert.equal(status, 413);
    assert.equal(hits(), 0);
});

test("Google sign-in preserves URL-encoded form fields", async t => {
    const { base } = await setup(t);
    const form = new URLSearchParams({ accountType: "candidate", returnTo: "/account?section=saved" });
    const result = await fetch(base + "/api/auth/google", { method: "POST", body: form, headers: { origin } });
    const data = await result.json();
    assert.equal(data.body, form.toString());
    assert.match(data.headers["content-type"], /^application\/x-www-form-urlencoded/);
});

test("private matching uses Go instead of Next.js and isolates credentials", async t => {
    const calls: any[] = [];
    const go = http.createServer(async (req, res) => {
        let body = "";
        for await (const chunk of req) body += chunk;
        calls.push({ headers: req.headers, url: req.url, body: JSON.parse(body) });
        res.end(JSON.stringify({ data: { vacancy_id: 7, evaluated: 1, matches: [{ CVID: 1, Score: 88 }] } }));
    });
    const target = await listen(go);
    t.after(() => { go.close(); go.closeAllConnections(); });
    const token = "t".repeat(32);
    const { base, hits, logs } = await setup(t, {
        API_GATEWAY_TOKEN: token, GO_MATCHING_API_KEY: "go-secret", GO_MATCHING_ORIGIN: target,
    });
    const post = (auth: string, id: number) => fetch(base + "/internal/matching/v1/matches", {
        method: "POST", headers: { authorization: "Bearer " + auth, cookie: "secret=1",
            "x-api-key": "fake", "content-type": "application/json" },
        body: JSON.stringify({ vacancy_id: id, top: 5, workers: 60 }),
    });
    assert.equal((await post("bad", 7)).status, 401);
    assert.equal((await post(token, -1)).status, 400);
    const response = await post(token, 7);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).data.matches[0].Score, 88);
    assert.equal(hits(), 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "/api/v1/matches");
    assert.deepEqual(calls[0].body, { vacancy_id: 7, top: 5 });
    assert.equal(calls[0].headers["x-api-key"], "go-secret");
    assert.equal(calls[0].headers.cookie, undefined);
    assert.equal(calls[0].headers.authorization, undefined);
    assert.doesNotMatch(logs.join(), /go-secret|tttttttt/);
});
