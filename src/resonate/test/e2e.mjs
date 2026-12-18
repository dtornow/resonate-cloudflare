import { createServer } from "node:http";
import { once } from "node:events";
import assert from "node:assert/strict";

const BASE = process.env.E2E_BASE_URL ?? "http://127.0.0.1:8788";

async function post(id, body, binding) {
  const qs = binding ? `?binding=${encodeURIComponent(binding)}` : "";
  const res = await fetch(`${BASE}/p/${encodeURIComponent(id)}${qs}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json() };
}

async function get(id, binding) {
  const qs = binding ? `?binding=${encodeURIComponent(binding)}` : "";
  const res = await fetch(`${BASE}/p/${encodeURIComponent(id)}${qs}`);
  return { status: res.status, data: await res.json() };
}

async function approvalId(id) {
  const trace = await (await fetch(`${BASE}/p/${encodeURIComponent(id)}?trace=1`)).json();
  return trace.spans.find((s) => s.kind === "promise" && s.state === "pending").spanId;
}

function waitWs(id, binding) {
  const qs = binding ? `?binding=${encodeURIComponent(binding)}` : "";
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${BASE.replace("http", "ws")}/p/${encodeURIComponent(id)}${qs}`);
    const msgs = [];
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error(`WebSocket timeout waiting for ${id}; got ${JSON.stringify(msgs)}`));
    }, 10_000);
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      msgs.push(m);
      if (m.promise && m.promise.state !== "pending") {
        clearTimeout(timer);
        resolve(m.promise);
      }
    };
    ws.onerror = (err) => {
      clearTimeout(timer);
      reject(err);
    };
  });
}

async function main() {
  {
    let requests = 0;
    const fixture = createServer(async (req, res) => {
      requests++;
      let body = "";
      for await (const chunk of req) body += chunk;
      res.writeHead(req.method === "POST" && req.url === "/number" ? 200 : 400, { "X-Run": req.headers["x-run"] });
      res.end(JSON.stringify(Number(body) * 3));
    });
    fixture.listen(0, "127.0.0.1");
    await once(fixture, "listening");
    try {
      await post("e2e-http", { kind: "create", param: { func: "http", args: [fixture.address().port] } });
      const settled = await waitWs("e2e-http");
      assert.equal(settled.value, 36);
      assert.equal(requests, 2);
    } finally {
      fixture.close();
    }
  }

  {
    await post("e2e-warm", { kind: "create", param: { func: "warm" } });
    const settled = await waitWs("e2e-warm");
    assert.deepEqual(settled.value, { warm: true, bytes: 2_000_000 });
  }

  for (const func of ["native", "snapshot"]) {
    const id = `e2e-${func}`;
    await post(id, { kind: "create", param: { func, args: [7] } });
    const settled = await waitWs(id);
    assert.equal(settled.state, "resolved");
    assert.deepEqual(settled.value, { resumed: true, result: 21 });
  }

  {
    const created = await post("e2e-cd", { kind: "create", param: { func: "countdown", args: [2, 150] } });
    assert.equal(created.status, 200);
    const settled = await waitWs("e2e-cd");
    assert.equal(settled.state, "resolved");
    assert.deepEqual(settled.value, [2, 1]);
  }

  {
    const created = await post("e2e-fan", { kind: "create", param: { func: "fanout", args: [[10, 20, 30]] } });
    assert.equal(created.status, 200);
    const settled = await waitWs("e2e-fan");
    assert.equal(settled.state, "resolved");
    assert.deepEqual(settled.value, [20, 40, 60]);
  }

  {
    await post("e2e-hitl", { kind: "create", param: { func: "approval", args: [] } });
    const waitPromise = waitWs("e2e-hitl");
    await new Promise((r) => setTimeout(r, 150));
    const sig = await post(await approvalId("e2e-hitl"), { kind: "settle", state: "resolved", value: "yes" });
    assert.equal(sig.status, 200);
    assert.equal(sig.data.state, "resolved");
    const settled = await waitPromise;
    assert.equal(settled.state, "resolved");
    assert.equal(settled.value, "approved:yes");
  }

  {
    await post("e2e-ov-1", { kind: "create", param: { func: "rpcOverride", args: ["shared-e2e-child", 25] } });
    await post("e2e-ov-2", { kind: "create", param: { func: "rpcOverride", args: ["shared-e2e-child", 25] } });
    const [r1, r2] = await Promise.all([waitWs("e2e-ov-1"), waitWs("e2e-ov-2")]);
    assert.equal(r1.value, 50);
    assert.equal(r2.value, 50);
    const child = await get("shared-e2e-child", "MATH");
    assert.equal(child.status, 200);
    assert.equal(child.data.state, "resolved");
    assert.equal(child.data.value, 50);
  }

  {
    await post("e2e-br", { kind: "create", param: { func: "parallelInternal", args: [[2, 4, 6]] } });
    const settled = await waitWs("e2e-br");
    assert.equal(settled.state, "resolved");
    assert.deepEqual(settled.value, [6, 12, 18]);
  }

  {
    await post("e2e-fib-6", { kind: "create", param: { func: "fib", args: [6] }, tags: { "resonate:target": "do://MATH" } });
    const settled = await waitWs("e2e-fib-6", "MATH");
    assert.equal(settled.state, "resolved");
    assert.equal(settled.value, 8);
    assert.equal(settled.tags["resonate:target"], "do://MATH");
    const trace = await (await fetch(`${BASE}/p/e2e-fib-6?trace=1&binding=MATH`)).json();
    assert.equal(trace.traceId, "e2e-fib-6");
    const wfSpans = trace.spans.filter((s) => s.kind === "workflow");
    const rpcSpans = trace.spans.filter((s) => s.kind === "rpc");
    assert.equal(wfSpans.length, 1);
    assert.equal(rpcSpans.length, 2);
    assert.equal(rpcSpans[0].tags["resonate:target"], "do://MATH");
    const childTrace = await (await fetch(`${BASE}/p/${encodeURIComponent(rpcSpans[0].peerSpanId)}?trace=1&binding=MATH`)).json();
    assert.equal(childTrace.traceId, "e2e-fib-6");
    assert.equal(childTrace.spans.filter((s) => s.kind === "workflow").length, 1);
  }

  {
    await post("fib-memo-10", { kind: "create", param: { func: "fibMemo", args: [10] }, tags: { "resonate:target": "do://MATH" } });
    const settled = await waitWs("fib-memo-10", "MATH");
    assert.equal(settled.state, "resolved");
    assert.equal(settled.value, 55);
    const sub = await get("fib-memo-5", "MATH");
    assert.equal(sub.status, 200);
    assert.equal(sub.data.state, "resolved");
    assert.equal(sub.data.value, 5);
    const trace = await (await fetch(`${BASE}/p/fib-memo-10?trace=1&binding=MATH`)).json();
    assert.equal(trace.traceId, "fib-memo-10");
    assert.equal(trace.spans.filter((s) => s.kind === "workflow").length, 1);
    assert.deepEqual(trace.spans.filter((s) => s.kind === "rpc").map((s) => s.peerSpanId).sort(), ["fib-memo-8", "fib-memo-9"]);
  }

  {
    await post("e2e-fbb", { kind: "create", param: { func: "fooBarBaz", args: [10] } });
    const settled = await waitWs("e2e-fbb");
    assert.equal(settled.state, "resolved");
    assert.deepEqual(settled.value, [12, 24, 36, 48, 60, 72, 84, 96, 108, 120]);
  }

  {
    await new Promise((r) => setTimeout(r, 250));
    const ov = await (await fetch(`${BASE}/api/overview`)).json();
    assert.equal(ov.indexed, true);
    assert.deepEqual(ov.bindings, ["APP", "MATH"]);
    assert.deepEqual(ov.catalog.MATH, ["double", "fib", "fibMemo", "slowDouble"]);
    assert.deepEqual(ov.catalog.APP, ["approval", "countdown", "fanout", "fooBarBaz", "http", "native", "parallelInternal", "rpcOverride", "snapshot", "warm"]);
    assert.ok(ov.counts.total >= 40);
    const mathOnly = await (await fetch(`${BASE}/api/runs?binding=MATH`)).json();
    assert.ok(mathOnly.runs.length >= 35 && mathOnly.runs.every((r) => r.binding === "MATH"));
    const appOnly = await (await fetch(`${BASE}/api/runs?binding=APP&roots=1`)).json();
    assert.ok(appOnly.runs.length >= 7 && appOnly.runs.every((r) => r.binding === "APP"));
    const detail = await (await fetch(`${BASE}/api/runs/e2e-fib-6`)).json();
    assert.equal(detail.binding, "MATH");
    assert.equal(detail.promise.value, 8);
  }

  {
    await fetch(`${BASE}/api/runs/e2e-missing-fn/create`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ param: { func: "doesNotExist", args: [] }, tags: { "resonate:target": "do://APP" } }),
    });
    await new Promise((r) => setTimeout(r, 200));
    const missing = await (await fetch(`${BASE}/api/runs/e2e-missing-fn`)).json();
    assert.equal(missing.promise.state, "pending");
    assert.equal(missing.task.state, "halted");
    assert.ok(missing.task.lastError.includes("doesNotExist"));

    await fetch(`${BASE}/api/runs/e2e-halt-hitl/create`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ param: { func: "approval", args: [] }, tags: { "resonate:target": "do://APP" } }),
    });
    await new Promise((r) => setTimeout(r, 150));
    await fetch(`${BASE}/api/runs/e2e-halt-hitl/halt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "Paused for inspection" }),
    });
    await post(await approvalId("e2e-halt-hitl"), { kind: "settle", state: "resolved", value: "ship-it" });
    await new Promise((r) => setTimeout(r, 150));
    const stillHalted = await (await fetch(`${BASE}/api/runs/e2e-halt-hitl`)).json();
    assert.equal(stillHalted.promise.state, "pending");
    assert.equal(stillHalted.task.state, "halted");

    await fetch(`${BASE}/api/runs/e2e-halt-hitl/continue`, { method: "POST" });
    const done = await waitWs("e2e-halt-hitl");
    assert.equal(done.state, "resolved");
    assert.equal(done.value, "approved:ship-it");
  }

  {
    const start = await (
      await fetch(`${BASE}/caller/plain-do-1`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ wfId: "e2e-plain-cb", func: "slowDouble", args: [42] }),
      })
    ).json();
    assert.equal(start.reg.id, "e2e-plain-cb");
    assert.equal(start.reg.state, "pending");

    let received = null;
    for (let i = 0; i < 40; i++) {
      const r = await (await fetch(`${BASE}/caller/plain-do-1?wfId=e2e-plain-cb`)).json();
      if (r.received) {
        received = r.received;
        break;
      }
      await new Promise((res) => setTimeout(res, 50));
    }
    assert.ok(received, "regular DO must receive callback via execute()");
    assert.equal(received.state, "resolved");
    assert.equal(received.value, 84);

    const alreadySettled = await (
      await fetch(`${BASE}/caller/plain-do-1`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ wfId: "e2e-plain-cb" }),
      })
    ).json();
    assert.equal(alreadySettled.reg.state, "resolved");
    assert.equal(alreadySettled.reg.value, 84);

    const missing = await (
      await fetch(`${BASE}/caller/plain-do-1`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ wfId: "does-not-exist-cb" }),
      })
    ).json();
    assert.equal(missing.reg, null);
  }

  console.log("ok: all 15 live multi-group (APP + MATH + plain CallerDo) Durable Objects + Cluster Worker + D1 + task halt e2e tests passed");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
