import { originOf, parseId } from "./id.js";
import { ensureIndex, getIndexDb, type CreateMsg, type IndexRow, type PromiseRecord, type SettleMsg, type Span, type TaskRecord } from "./index.js";
import { CLUSTER_UI_HTML } from "./cluster.html.js";

interface ResonateDo {
  create(req: CreateMsg): Promise<PromiseRecord>;
  get(id?: string): Promise<PromiseRecord | null>;
  settle(req: SettleMsg): Promise<PromiseRecord | null>;
  trace(): Promise<{ traceId: string; spans: Span[] }>;
  task(): Promise<TaskRecord | null>;
  halt(reason?: string): Promise<TaskRecord | null>;
  continue(): Promise<TaskRecord | null>;
  describe(): Promise<{ functions: string[] }>;
}

const META_DO = "__resonate_v1_meta";
const FAILED_SQL = "state IN ('rejected','rejected_canceled','rejected_timedout')";

interface FuncStat {
  binding: string;
  func: string;
  total: number;
  pending: number;
  resolved: number;
  failed: number;
  avg_ms: number | null;
  last_run_at: number | null;
}

export interface ClusterWorkerOptions {
  bindings?: string[];
  indexBinding?: string;
}

export function createClusterWorker<Env extends Record<string, any>>(
  opts: ClusterWorkerOptions = {},
): ExportedHandler<Env> {
  const bindings = opts.bindings?.length ? opts.bindings : ["RESONATE"];
  const defaultBinding = bindings[0];
  const indexBinding = opts.indexBinding ?? "INDEX";
  let catalogCache: Record<string, string[]> | null = null;

  async function getCatalog(env: Env): Promise<Record<string, string[]>> {
    if (catalogCache) return catalogCache;
    const out: Record<string, string[]> = {};
    let allOk = true;
    await Promise.all(
      bindings.map(async (b) => {
        const ns = env[b] as DurableObjectNamespace | undefined;
        if (!ns || typeof ns.getByName !== "function") {
          out[b] = [];
          return;
        }
        try {
          const stub = ns.getByName(META_DO) as unknown as ResonateDo;
          const info = await stub.describe();
          out[b] = Array.isArray(info?.functions) ? info.functions : [];
        } catch {
          allOk = false;
          out[b] = [];
        }
      }),
    );
    if (allOk) catalogCache = out;
    return out;
  }

  function mergeFunctions(catalog: Record<string, string[]>, rows: FuncStat[]): FuncStat[] {
    const byKey = new Map<string, FuncStat>();
    for (const [binding, fns] of Object.entries(catalog)) {
      for (const func of fns) {
        byKey.set(`${binding}\0${func}`, {
          binding,
          func,
          total: 0,
          pending: 0,
          resolved: 0,
          failed: 0,
          avg_ms: null,
          last_run_at: null,
        });
      }
    }
    for (const r of rows) byKey.set(`${r.binding}\0${r.func}`, r);
    return [...byKey.values()].sort((a, b) => a.binding.localeCompare(b.binding) || a.func.localeCompare(b.func));
  }

  function bindingFromHint(hint?: unknown): string | undefined {
    if (typeof hint !== "string" || !hint) return undefined;
    const name = hint.startsWith("do://") ? hint.slice(5) : hint;
    return bindings.includes(name) ? name : undefined;
  }

  async function jsonObject<T>(req: Request): Promise<T> {
    const raw = await req.json().catch(() => null);
    return (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as T;
  }

  async function resolveBinding(
    env: Env,
    db: D1Database | undefined,
    id: string,
    hint?: string | null,
  ): Promise<{ name: string; ns: DurableObjectNamespace } | null> {
    const hinted = bindingFromHint(hint);
    if (hinted && env[hinted]) {
      return { name: hinted, ns: env[hinted] as DurableObjectNamespace };
    }
    if (db) {
      await ensureIndex(db);
      const row = await db
        .prepare("SELECT binding FROM __resonate_v1_index WHERE id = ?")
        .bind(originOf(id))
        .first<{ binding: string }>();
      if (row?.binding && bindings.includes(row.binding) && env[row.binding]) {
        return { name: row.binding, ns: env[row.binding] as DurableObjectNamespace };
      }
    }
    const ns = env[defaultBinding] as DurableObjectNamespace | undefined;
    return ns ? { name: defaultBinding, ns } : null;
  }

  return {
    async fetch(request: Request, env: Env): Promise<Response> {
      const url = new URL(request.url);
      const path = url.pathname;
      const db = getIndexDb(env, indexBinding);

      if (path.startsWith("/p/")) {
        const id = parseId(path.slice(3));
        if (!id) return Response.json({ error: "invalid promise id" }, { status: 400 });
        let hint = url.searchParams.get("target") ?? url.searchParams.get("binding");
        if (!hint && request.method === "POST") {
          const body = (await request.clone().json().catch(() => null)) as { kind?: string; tags?: Record<string, string> } | null;
          if (body?.kind === "create") hint = body.tags?.["resonate:target"] ?? null;
        }
        const target = await resolveBinding(env, db, id, hint);
        if (!target) return Response.json({ error: "missing DO binding" }, { status: 500 });
        return target.ns.getByName(originOf(id)).fetch(request);
      }

      if (path === "/api/overview" && request.method === "GET") {
        const catalog = await getCatalog(env);
        if (!db) return Response.json({ indexed: false, bindings, catalog, counts: null, halted: [], failed: [], pending: [] });
        await ensureIndex(db);
        const [countsRes, haltedRes, failedRes, pendingRes] = await Promise.all([
          db
            .prepare(
              `SELECT
                 COUNT(*) AS total,
                 SUM(CASE WHEN parent_id IS NULL THEN 1 ELSE 0 END) AS roots,
                 SUM(CASE WHEN task_state = 'halted' THEN 1 ELSE 0 END) AS halted,
                 SUM(CASE WHEN state = 'pending' AND COALESCE(task_state, '') <> 'halted' THEN 1 ELSE 0 END) AS pending,
                 SUM(CASE WHEN state = 'resolved' THEN 1 ELSE 0 END) AS resolved,
                 SUM(CASE WHEN ${FAILED_SQL} THEN 1 ELSE 0 END) AS failed,
                 CAST(AVG(CASE WHEN settled_at IS NOT NULL THEN settled_at - created_at END) AS INTEGER) AS avg_ms
               FROM __resonate_v1_index`,
            )
            .first<Record<string, number | null>>(),
          db
            .prepare("SELECT * FROM __resonate_v1_index WHERE task_state = 'halted' ORDER BY created_at ASC LIMIT 25")
            .all<IndexRow>(),
          db
            .prepare(`SELECT * FROM __resonate_v1_index WHERE ${FAILED_SQL} ORDER BY COALESCE(settled_at, created_at) DESC LIMIT 25`)
            .all<IndexRow>(),
          db
            .prepare("SELECT * FROM __resonate_v1_index WHERE state = 'pending' AND COALESCE(task_state, '') <> 'halted' ORDER BY created_at ASC LIMIT 25")
            .all<IndexRow>(),
        ]);
        return Response.json({
          indexed: true,
          bindings,
          catalog,
          counts: countsRes ?? { total: 0, roots: 0, halted: 0, pending: 0, resolved: 0, failed: 0, avg_ms: null },
          halted: haltedRes.results ?? [],
          failed: failedRes.results ?? [],
          pending: pendingRes.results ?? [],
        });
      }

      if (path === "/api/runs" && request.method === "GET") {
        const catalog = await getCatalog(env);
        if (!db) return Response.json({ indexed: false, bindings, catalog, runs: [], funcs: [], total: 0 });
        await ensureIndex(db);
        const where: string[] = [];
        const params: unknown[] = [];
        const st = url.searchParams.get("state");
        if (st === "halted") {
          where.push("task_state = 'halted'");
        } else if (st === "pending") {
          where.push("state = 'pending' AND COALESCE(task_state, '') <> 'halted'");
        } else if (st === "failed") {
          where.push(FAILED_SQL);
        } else if (st) {
          where.push("state = ?");
          params.push(st);
        }
        const b = url.searchParams.get("binding");
        if (b) {
          where.push("binding = ?");
          params.push(b);
        }
        const fn = url.searchParams.get("func");
        if (fn) {
          where.push("func = ?");
          params.push(fn);
        }
        const q = url.searchParams.get("q");
        if (q) {
          where.push("(id LIKE ? OR COALESCE(func, '') LIKE ?)");
          params.push(`%${q}%`, `%${q}%`);
        }
        if (url.searchParams.get("roots") === "1") {
          where.push("parent_id IS NULL");
        }
        const rawLimit = Number(url.searchParams.get("limit"));
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.max(1, Math.trunc(rawLimit))) : 50;
        const rawOffset = Number(url.searchParams.get("offset"));
        const offset = Number.isFinite(rawOffset) ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.trunc(rawOffset))) : 0;
        const whereSql = where.length ? " WHERE " + where.join(" AND ") : "";
        const [runsRes, countRes, funcsRes] = await Promise.all([
          db
            .prepare(`SELECT * FROM __resonate_v1_index${whereSql} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
            .bind(...params, limit, offset)
            .all<IndexRow>(),
          db
            .prepare(`SELECT COUNT(*) AS n FROM __resonate_v1_index${whereSql}`)
            .bind(...params)
            .first<{ n: number }>(),
          db
            .prepare("SELECT DISTINCT func FROM __resonate_v1_index WHERE func IS NOT NULL ORDER BY func ASC")
            .all<{ func: string }>(),
        ]);
        const allFuncs = [...new Set([...Object.values(catalog).flat(), ...(funcsRes.results ?? []).map((r) => r.func)])].sort();
        return Response.json({
          indexed: true,
          bindings,
          catalog,
          total: countRes?.n ?? 0,
          runs: runsRes.results ?? [],
          funcs: allFuncs,
        });
      }

      if (path === "/api/functions" && request.method === "GET") {
        const catalog = await getCatalog(env);
        if (!db) return Response.json({ indexed: false, bindings, catalog, functions: mergeFunctions(catalog, []) });
        await ensureIndex(db);
        const res = await db
          .prepare(
            `SELECT
               binding,
               COALESCE(func, '(promise)') AS func,
               COUNT(*) AS total,
               SUM(CASE WHEN state = 'pending' THEN 1 ELSE 0 END) AS pending,
               SUM(CASE WHEN state = 'resolved' THEN 1 ELSE 0 END) AS resolved,
               SUM(CASE WHEN ${FAILED_SQL} THEN 1 ELSE 0 END) AS failed,
               CAST(AVG(CASE WHEN settled_at IS NOT NULL THEN settled_at - created_at END) AS INTEGER) AS avg_ms,
               MAX(created_at) AS last_run_at
             FROM __resonate_v1_index
             GROUP BY binding, COALESCE(func, '(promise)')`,
          )
          .all<FuncStat>();
        return Response.json({ indexed: true, bindings, catalog, functions: mergeFunctions(catalog, res.results ?? []) });
      }

      if (path.startsWith("/api/runs/")) {
        const rest = path.slice("/api/runs/".length);
        const resolveStub = async (
          rawId: string,
          hint?: string | null,
        ): Promise<{ error: Response } | { id: string; binding: string; stub: ResonateDo }> => {
          const id = parseId(rawId);
          if (!id) return { error: Response.json({ error: "invalid promise id" }, { status: 400 }) };
          const target = await resolveBinding(env, db, id, hint);
          if (!target) return { error: Response.json({ error: "missing DO binding" }, { status: 500 }) };
          return { id, binding: target.name, stub: target.ns.getByName(originOf(id)) as unknown as ResonateDo };
        };
        if (request.method === "POST" && rest.endsWith("/create")) {
          const body = await jsonObject<CreateMsg & { binding?: unknown; target?: unknown }>(request);
          const hint = body.tags?.["resonate:target"] ?? body.target ?? body.binding ?? url.searchParams.get("target") ?? url.searchParams.get("binding");
          const r = await resolveStub(rest.slice(0, -"/create".length), hint as string | null);
          if ("error" in r) return r.error;
          try {
            return Response.json(await r.stub.create({ ...body, id: r.id }));
          } catch (e) {
            return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
          }
        }
        if (request.method === "POST" && rest.endsWith("/settle")) {
          const body = await jsonObject<SettleMsg & { binding?: unknown }>(request);
          const r = await resolveStub(rest.slice(0, -"/settle".length), (body.binding ?? url.searchParams.get("binding")) as string | null);
          if ("error" in r) return r.error;
          try {
            const p = await r.stub.settle({ ...body, id: r.id });
            return p ? Response.json(p) : Response.json({ error: "not found" }, { status: 404 });
          } catch (e) {
            return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
          }
        }
        if (request.method === "POST" && rest.endsWith("/halt")) {
          const body = await jsonObject<{ reason?: unknown; binding?: unknown }>(request);
          if (body.reason !== undefined && typeof body.reason !== "string") {
            return Response.json({ error: "Invalid reason" }, { status: 400 });
          }
          const r = await resolveStub(rest.slice(0, -"/halt".length), (body.binding ?? url.searchParams.get("binding")) as string | null);
          if ("error" in r) return r.error;
          const t = await r.stub.halt(body.reason);
          return t ? Response.json(t) : Response.json({ error: "not found" }, { status: 404 });
        }
        if (request.method === "POST" && rest.endsWith("/continue")) {
          const body = await jsonObject<{ binding?: unknown }>(request);
          const r = await resolveStub(rest.slice(0, -"/continue".length), (body.binding ?? url.searchParams.get("binding")) as string | null);
          if ("error" in r) return r.error;
          const t = await r.stub.continue();
          return t ? Response.json(t) : Response.json({ error: "not found" }, { status: 404 });
        }
        if (request.method === "GET") {
          const r = await resolveStub(rest, url.searchParams.get("binding"));
          if ("error" in r) return r.error;
          const [promise, trace, task] = await Promise.all([r.stub.get(r.id), r.stub.trace(), r.stub.task()]);
          if (!promise) return Response.json({ error: "not found" }, { status: 404 });
          return Response.json({ binding: r.binding, promise, trace, task });
        }
      }

      if (request.method === "GET") {
        return new Response(CLUSTER_UI_HTML, { headers: { "content-type": "text/html; charset=utf-8" } });
      }
      return Response.json({ error: "not found" }, { status: 404 });
    },
  };
}
