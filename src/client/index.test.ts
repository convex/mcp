import { describe, expect, test, vi } from "vitest";
import { ConvexError, v } from "convex/values";
import { McpServer, callToolResult, tool } from "./index.js";
import { components, initConvexTest } from "./setup.test.js";

function server(tools: ConstructorParameters<typeof McpServer>[1]["tools"]) {
  return new McpServer(components.mcp, {
    name: "test",
    version: "1",
    consentUrl: "https://app.example/connect",
    siteUrl: "https://site.example",
    scopes: { read: "Read", write: "Write" },
    tools,
  });
}

// A ctx whose token lookup returns a valid connection with `scopes`.
function ctx(scopes = ["read", "write"]) {
  return {
    runQuery: vi.fn(async () => ({
      userId: "user1",
      grantId: "g1",
      kind: "apiKey",
      scopes,
      resource: "https://site.example/mcp",
      stale: false,
    })),
    runMutation: vi.fn(),
    runAction: vi.fn(),
  } as any;
}

async function call(s: McpServer, c: any, body: unknown, version = "2025-06-18") {
  const res = await s.handleMcp(
    c,
    new Request("https://site.example/mcp", {
      method: "POST",
      headers: {
        Authorization: "Bearer key",
        "MCP-Protocol-Version": version,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    }),
  );
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
}

// `id: null` builds a notification (no id).
const rpc = (method: string, params?: unknown, id: number | null = 1) => ({
  jsonrpc: "2.0",
  ...(id === null ? {} : { id }),
  method,
  params,
});

describe("McpServer", () => {
  test("enforces `returns` so extra fields never leak", async () => {
    const s = server({
      whoami: tool({
        description: "Who am I",
        returns: v.object({ name: v.string() }),
        handler: async () => ({ name: "Ada", passwordHash: "secret" }) as any,
      }),
    });
    const r = await call(s, ctx(), rpc("tools/call", { name: "whoami", arguments: {} }));
    expect(r.body.result.isError).toBe(true);
    expect(JSON.stringify(r.body)).not.toContain("secret");
  });

  test("passes the verified user to handlers, never arguments", async () => {
    const handler = vi.fn(async (_ctx: unknown, args: { n: bigint }, user: { userId: string }) => ({
      n: args.n * 2n,
      user: user.userId,
    }));
    const s = server({
      double: tool({
        description: "Double",
        args: { n: v.int64() },
        returns: v.object({ n: v.int64(), user: v.string() }),
        handler,
      }),
    });
    const r = await call(s, ctx(), rpc("tools/call", { name: "double", arguments: { n: "21" } }));
    expect(r.body.result.structuredContent).toEqual({ n: "42", user: "user1" });
  });

  test("ConvexError messages reach the model; other errors don't", async () => {
    const s = server({
      a: tool({ description: "a", handler: async () => { throw new ConvexError("Nope: try list_x"); } }),
      b: tool({ description: "b", handler: async () => { throw new Error("db password is hunter2"); } }),
    });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const a = await call(s, ctx(), rpc("tools/call", { name: "a", arguments: {} }));
    const b = await call(s, ctx(), rpc("tools/call", { name: "b", arguments: {} }));
    spy.mockRestore();
    expect(a.body.result.content[0].text).toBe("Nope: try list_x");
    expect(b.body.result.isError).toBe(true);
    expect(b.body.result.content[0].text).not.toContain("hunter2");
  });

  test("scopes filter tools/list and gate tools/call with 403", async () => {
    const s = server({
      r: tool({ description: "r", scope: "read", handler: async () => "ok" }),
      w: tool({ description: "w", scope: "write", handler: async () => "ok" }),
    });
    const list = await call(s, ctx(["read"]), rpc("tools/list"));
    expect(list.body.result.tools.map((t: any) => t.name)).toEqual(["r"]);
    const denied = await call(s, ctx(["read"]), rpc("tools/call", { name: "w", arguments: {} }));
    expect(denied.status).toBe(403);
    expect(denied.headers.get("WWW-Authenticate")).toContain('scope="write"');
  });

  test("protocol: notifications get 202, batches only for 2025-03-26", async () => {
    const s = server({});
    expect((await call(s, ctx(), rpc("notifications/initialized", undefined, null))).status).toBe(202);
    expect((await call(s, ctx(), [rpc("ping")])).status).toBe(400);
    const batch = await call(s, ctx(), [rpc("ping", {}, 1), rpc("ping", {}, 2)], "2025-03-26");
    expect(batch.body.map((m: any) => m.id)).toEqual([1, 2]);
    const unknown = await call(s, ctx(), rpc("resources/list"));
    expect(unknown.body.error.code).toBe(-32601);
  });

  test("tokens for another resource are rejected", async () => {
    const s = server({});
    const c = ctx();
    c.runQuery.mockResolvedValueOnce({
      userId: "u",
      grantId: "g",
      kind: "access",
      scopes: [],
      resource: "https://other.example/mcp",
      stale: false,
    });
    expect((await call(s, c, rpc("ping"))).status).toBe(401);
  });

  test("browser origins must be allowed", async () => {
    const s = server({});
    const res = await s.handleMcp(
      ctx(),
      new Request("https://site.example/mcp", {
        method: "POST",
        headers: { Origin: "https://evil.example", Authorization: "Bearer key" },
        body: JSON.stringify(rpc("ping")),
      }),
    );
    expect(res.status).toBe(403);
  });

  test("rejects tools with undeclared scopes", () => {
    expect(() =>
      server({ x: tool({ description: "x", scope: "admin", handler: async () => null }) }),
    ).toThrow(/scope "admin"/);
  });
});

describe("MCP 2026-07-28 (stateless)", () => {
  const META = "io.modelcontextprotocol/";
  const meta = {
    [`${META}protocolVersion`]: "2026-07-28",
    [`${META}clientCapabilities`]: {},
    [`${META}clientInfo`]: { name: "test", version: "1" },
  };
  async function modern(
    s: McpServer,
    method: string,
    params: Record<string, unknown> = {},
    headers: Record<string, string> = {},
  ) {
    const res = await s.handleMcp(
      ctx(),
      new Request("https://site.example/mcp", {
        method: "POST",
        headers: {
          Authorization: "Bearer key",
          "Content-Type": "application/json",
          "MCP-Protocol-Version": "2026-07-28",
          "Mcp-Method": method,
          ...(typeof params.name === "string" ? { "Mcp-Name": params.name } : {}),
          ...headers,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: meta } }),
      }),
    );
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }
  const s = () =>
    server({
      echo: tool({
        description: "Echo",
        args: { text: v.string() },
        returns: v.object({ text: v.string() }),
        handler: async (_ctx, args) => ({ text: args.text }),
      }),
    });

  test("server/discover advertises versions, capabilities and identity", async () => {
    const r = await modern(s(), "server/discover");
    expect(r.status).toBe(200);
    expect(r.body.result).toMatchObject({
      resultType: "complete",
      supportedVersions: expect.arrayContaining(["2026-07-28", "2025-11-25"]),
      capabilities: { tools: {} },
      cacheScope: "public",
      _meta: { [`${META}serverInfo`]: { name: "test", version: "1" } },
    });
  });

  test("tools/list and tools/call carry resultType and cache hints", async () => {
    const list = await modern(s(), "tools/list");
    expect(list.body.result).toMatchObject({ resultType: "complete", cacheScope: "private" });
    expect(list.body.result.ttlMs).toBeGreaterThan(0);
    const call = await modern(s(), "tools/call", { name: "echo", arguments: { text: "hi" } });
    expect(call.body.result).toMatchObject({
      resultType: "complete",
      structuredContent: { text: "hi" },
    });
  });

  test("headers must match the body (-32020)", async () => {
    const wrongName = await modern(
      s(),
      "tools/call",
      { name: "echo", arguments: { text: "x" } },
      { "Mcp-Name": "other" },
    );
    expect(wrongName.status).toBe(400);
    expect(wrongName.body.error.code).toBe(-32020);
    const wrongMethod = await modern(s(), "tools/list", {}, { "Mcp-Method": "tools/call" });
    expect(wrongMethod.body.error.code).toBe(-32020);
    // Base64 sentinel values are decoded before comparing.
    const encoded = await modern(
      s(),
      "tools/call",
      { name: "echo", arguments: { text: "x" } },
      { "Mcp-Name": `=?base64?${btoa("echo")}?=` },
    );
    expect(encoded.status).toBe(200);
  });

  test("unsupported versions list what is supported (-32022)", async () => {
    const res = await s().handleMcp(
      ctx(),
      new Request("https://site.example/mcp", {
        method: "POST",
        headers: { Authorization: "Bearer key", "MCP-Protocol-Version": "2099-01-01", "Mcp-Method": "tools/list" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: { _meta: { ...meta, [`${META}protocolVersion`]: "2099-01-01" } },
        }),
      }),
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error.code).toBe(-32022);
    expect(body.error.data).toMatchObject({ requested: "2099-01-01", supported: expect.arrayContaining(["2026-07-28"]) });
  });

  test("missing required _meta is -32602 / 400; unknown methods 404", async () => {
    const res = await s().handleMcp(
      ctx(),
      new Request("https://site.example/mcp", {
        method: "POST",
        headers: { Authorization: "Bearer key", "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/list" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      }),
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe(-32602);
    const ping = await modern(s(), "ping");
    expect(ping.status).toBe(404);
    expect(ping.body.error.code).toBe(-32601);
  });

  test("tool _meta survives next to serverInfo", async () => {
    const srv = server({
      styled: tool({
        description: "Styled",
        meta: { "com.example/category": "charts" },
        handler: async () =>
          callToolResult({
            content: [{ type: "text", text: "ok" }],
            _meta: { "com.example/theme": "dark" },
          }),
      }),
    });
    const list = await modern(srv, "tools/list");
    expect(list.body.result.tools[0]._meta).toEqual({
      "com.example/category": "charts",
    });
    // Both the app's keys and the server's identity are present: merge, not replace.
    const res = await modern(srv, "tools/call", { name: "styled", arguments: {} });
    expect(res.body.result._meta).toEqual({
      "com.example/theme": "dark",
      [`${META}serverInfo`]: { name: "test", version: "1" },
    });
  });

  test("legacy clients still initialize", async () => {
    const r = await call(s(), ctx(), rpc("initialize", { protocolVersion: "2025-11-25" }), "2025-11-25");
    expect(r.body.result.protocolVersion).toBe("2025-11-25");
    // A legacy client asking for an unknown version gets the latest legacy one.
    const r2 = await call(s(), ctx(), rpc("initialize", { protocolVersion: "2026-07-28" }), "2025-06-18");
    expect(r2.body.result.protocolVersion).toBe("2025-11-25");
  });
});

describe("_meta", () => {
  const appMeta = {
    "com.example/category": "dashboards",
    "com.example/flags": { pinned: true },
  };

  const withMeta = () =>
    server({
      show: tool({
        description: "Show a dashboard",
        meta: appMeta,
        handler: async () =>
          callToolResult({
            content: [{ type: "text", text: "ok" }],
            _meta: appMeta,
          }),
      }),
      plain: tool({ description: "Plain", handler: async () => "ok" }),
    });

  test("tools/list advertises tool _meta, and omits it when unset", async () => {
    const r = await call(withMeta(), ctx(), rpc("tools/list"));
    const [show, plain] = r.body.result.tools;
    expect(show._meta).toEqual(appMeta);
    expect(plain).not.toHaveProperty("_meta");
  });

  test("a tool result _meta reaches the client", async () => {
    const r = await call(withMeta(), ctx(), rpc("tools/call", { name: "show", arguments: {} }));
    expect(r.body.result._meta).toEqual(appMeta);
    expect(r.body.result.content).toEqual([{ type: "text", text: "ok" }]);
  });
});

describe("callToolResult", () => {
  test("structuredContent is still checked against returns", async () => {
    const s = server({
      leak: tool({
        description: "leak",
        returns: v.object({ name: v.string() }),
        handler: async () =>
          callToolResult({
            content: [{ type: "text", text: "ok" }],
            structuredContent: { name: "x", secret: "s" },
          }) as any,
      }),
    });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = await call(s, ctx(), rpc("tools/call", { name: "leak", arguments: {} }));
    spy.mockRestore();
    expect(r.body.result.isError).toBe(true);
    expect(JSON.stringify(r.body)).not.toContain("secret");
  });
});

describe("lint", () => {
  test("flags missing scopes and annotations", () => {
    const bare = new McpServer(components.mcp, {
      name: "x",
      version: "1",
      consentUrl: "https://app.example/connect",
      siteUrl: "https://site.example",
      tools: { t: tool({ description: "t", handler: async () => null }) },
    });
    const findings = bare.lint();
    expect(findings.some((f) => f.includes("No `scopes`"))).toBe(true);
    expect(findings.some((f) => f.includes('"t" has no annotations'))).toBe(true);
  });

  test("vMcpUser validates the user passed to internal functions", async () => {
    const { vMcpUser } = await import("./index.js");
    const { checkValue } = await import("./schema.js");
    const validator = vMcpUser();
    expect(checkValue(validator, { userId: "u", scopes: [], connectionId: "c" }).ok).toBe(true);
    expect(checkValue(validator, { userId: "u" }).ok).toBe(false);
  });
});

describe("GET /mcp guide", () => {

  test("explains device sign-in; hides tools unless describeTools", async () => {
    const s = server({ secret_tool: tool({ description: "Internal thing", handler: async () => null }) });
    const text = s.guide();
    expect(text).toContain("client_id=mcp-agent");
    expect(text).toContain("https://site.example/mcp/oauth/device");
    expect(text).not.toContain("secret_tool");
    const open = new McpServer(components.mcp, {
      name: "t",
      version: "1",
      consentUrl: "https://app.example/connect",
      siteUrl: "https://site.example",
      describeTools: true,
      tools: { secret_tool: tool({ description: "Internal thing", handler: async () => null }) },
    });
    expect(open.guide()).toContain("secret_tool");
  });
});

describe("approvableScopes (server-side scope policy)", () => {
  const ttls = { accessTtlMs: 60_000, refreshTtlMs: 600_000 };

  // Runs `authorize` for real against the component: the ctx forwards
  // component calls to a convex-test instance.
  async function setup(approvableScopes?: (ctx: any, userId: string, requested: string[]) => any) {
    const t = initConvexTest();
    const s = server({});
    const authorize = (s.api({ getUserId: async () => "user1", approvableScopes }) as any).authorize;
    const ctx = {
      runQuery: (ref: any, a: any) => t.query(ref, a),
      runMutation: (ref: any, a: any) => t.mutation(ref, a),
    };
    const run = (args: Record<string, unknown>) => authorize._handler(ctx, args);
    await t.mutation(components.mcp.clients.register, {
      clientId: "c1",
      redirectUris: ["https://agent.example/cb"],
    });
    const redirect = (requestId: string, scopes = ["read", "write"]) =>
      t.mutation(components.mcp.oauth.createAuthRequest, {
        requestId,
        clientId: "c1",
        redirectUri: "https://agent.example/cb",
        codeChallenge: "ch",
        scopes,
        resource: "https://site.example/mcp",
        ttlMs: 600_000,
      });
    const exchange = async (redirectUrl: string, n: number) => {
      const code = new URL(redirectUrl).searchParams.get("code")!;
      const sha256Hex = async (x: string) =>
        Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(x))).toString("hex");
      return t.mutation(components.mcp.oauth.exchangeCode, {
        codeHash: await sha256Hex(code),
        clientId: "c1",
        redirectUri: "https://agent.example/cb",
        verifierChallenge: "ch",
        accessHash: `at${n}`,
        refreshHash: `rt${n}`,
        ...ttls,
      });
    };
    const status = async (requestId: string) =>
      (await t.query(components.mcp.oauth.getAuthRequest, { requestId }))!.status;
    return { t, run, redirect, exchange, status };
  }

  test("limits an approval that omits scopes, and the narrowing survives refresh", async () => {
    const { t, run, redirect, exchange } = await setup(() => ["read"]);
    await redirect("r1");
    const { redirectUrl } = await run({ requestId: "r1", approve: true });
    expect(await exchange(redirectUrl, 1)).toEqual({ ok: true, scopes: ["read"] });
    const refreshed = await t.mutation(components.mcp.oauth.refresh, {
      refreshHash: "rt1",
      clientId: "c1",
      accessHash: "at2",
      newRefreshHash: "rt2",
      ...ttls,
    });
    expect(refreshed).toEqual({ ok: true, scopes: ["read"] });
    expect(await t.query(components.mcp.tokens.verify, { hash: "at2", now: Date.now() })).toMatchObject({
      scopes: ["read"],
    });
  });

  test("an explicit scope outside the policy is refused, approving nothing", async () => {
    const { run, redirect, status, exchange } = await setup(() => ["read"]);
    await redirect("r1");
    await expect(
      run({ requestId: "r1", approve: true, scopes: ["read", "write"] }),
    ).rejects.toThrow(/can't be granted to this account/);
    expect(await status("r1")).toBe("pending");
    // A scope within the policy still works afterwards.
    const { redirectUrl } = await run({ requestId: "r1", approve: true, scopes: ["read"] });
    expect(await exchange(redirectUrl, 1)).toEqual({ ok: true, scopes: ["read"] });
  });

  test("an explicit scope the request didn't ask for is still refused", async () => {
    const { run, redirect, status } = await setup(() => ["read", "write", "admin"]);
    await redirect("r1", ["read"]);
    await expect(
      run({ requestId: "r1", approve: true, scopes: ["admin"] }),
    ).rejects.toThrow(/didn't ask for/);
    expect(await status("r1")).toBe("pending");
  });

  test("an empty intersection is refused, approving nothing", async () => {
    const { run, redirect, status } = await setup(() => ["admin"]);
    await redirect("r1");
    await expect(run({ requestId: "r1", approve: true })).rejects.toThrow(
      /None of the requested scopes can be approved/,
    );
    expect(await status("r1")).toBe("pending");
  });

  test("the hook gets the authenticated user and the requested scopes, once per approval", async () => {
    const hook = vi.fn(async () => ["read", "write"]);
    const { run, redirect } = await setup(hook);
    await redirect("r1", ["read"]);
    await run({ requestId: "r1", approve: true });
    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook).toHaveBeenCalledWith(expect.anything(), "user1", ["read"]);
  });

  test("denying is never limited by the hook", async () => {
    const hook = vi.fn(() => []);
    const { run, redirect, status } = await setup(hook);
    await redirect("r1");
    const { redirectUrl } = await run({ requestId: "r1", approve: false });
    expect(new URL(redirectUrl).searchParams.get("error")).toBe("access_denied");
    expect(hook).not.toHaveBeenCalled();
    expect(await status("r1")).toBe("denied");
  });

  test("without a hook, everything requested can be approved, as before", async () => {
    const { run, redirect, exchange } = await setup();
    await redirect("r1");
    const { redirectUrl } = await run({ requestId: "r1", approve: true });
    expect(await exchange(redirectUrl, 1)).toEqual({ ok: true, scopes: ["read", "write"] });
  });

  test("works for device requests", async () => {
    const { t, run } = await setup(() => ["read"]);
    await t.mutation(components.mcp.oauth.createDeviceRequest, {
      requestId: "d1",
      clientId: "mcp-agent",
      clientName: "Agent",
      deviceCodeHash: "dc1",
      userCode: "ABCD-EFGH",
      scopes: ["read", "write"],
      resource: "https://site.example/mcp",
      ttlMs: 600_000,
      intervalMs: 5000,
    });
    await expect(
      run({ requestId: "d1", approve: true, userCode: "ABCD-EFGH", scopes: ["write"] }),
    ).rejects.toThrow(/can't be granted to this account/);
    expect(await run({ requestId: "d1", approve: true, userCode: "ABCD-EFGH" })).toEqual({
      redirectUrl: null,
    });
    expect(
      await t.mutation(components.mcp.oauth.pollDevice, {
        deviceCodeHash: "dc1",
        clientId: "mcp-agent",
        accessHash: "dat",
        accessTtlMs: 60_000,
      }),
    ).toEqual({ ok: true, scopes: ["read"] });
  });

  test("a hook that throws refuses the approval and leaves the request pending", async () => {
    const { run, redirect, status } = await setup(() => {
      throw new Error("policy lookup failed");
    });
    await redirect("r1");
    await expect(run({ requestId: "r1", approve: true })).rejects.toThrow(/policy lookup failed/);
    expect(await status("r1")).toBe("pending");
  });

  test("an explicit empty list is refused even with a hook", async () => {
    const { run, redirect, status } = await setup(() => ["read", "write"]);
    await redirect("r1");
    await expect(run({ requestId: "r1", approve: true, scopes: [] })).rejects.toThrow(
      /empty list of scopes/,
    );
    expect(await status("r1")).toBe("pending");
  });

  describe("createApiKey", () => {
    async function keys(hook?: (ctx: any, userId: string, requested: string[]) => any) {
      const t = initConvexTest();
      const api = server({}).api({ getUserId: async () => "user1", approvableScopes: hook }) as any;
      const ctx = {
        runQuery: (ref: any, a: any) => t.query(ref, a),
        runMutation: (ref: any, a: any) => t.mutation(ref, a),
      };
      const create = (args: Record<string, unknown>) =>
        api.createApiKey._handler(ctx, { name: "k", ...args });
      const grants = () => t.query(components.mcp.grants.list, { userId: "user1" });
      return { create, grants };
    }

    test("omitted scopes: all of the server's, limited by the hook", async () => {
      const { create, grants } = await keys((_c, _u, requested) => {
        expect(requested).toEqual(["read", "write"]);
        return ["read"];
      });
      await create({});
      expect((await grants())[0].scopes).toEqual(["read"]);
    });

    test("explicit scopes outside the hook's result are refused, creating nothing", async () => {
      const { create, grants } = await keys(() => ["read"]);
      await expect(create({ scopes: ["read", "write"] })).rejects.toThrow(
        /can't be granted to this account/,
      );
      expect(await grants()).toEqual([]);
      await create({ scopes: ["read"] });
      expect((await grants())[0].scopes).toEqual(["read"]);
    });

    test("an empty intersection is refused", async () => {
      const { create, grants } = await keys(() => []);
      await expect(create({})).rejects.toThrow(/None of the requested scopes/);
      expect(await grants()).toEqual([]);
    });

    test("an explicit empty list still creates a scopeless key under a hook", async () => {
      const { create, grants } = await keys(() => ["read"]);
      await create({ scopes: [] });
      expect((await grants())[0].scopes).toEqual([]);
    });

    test("with no server scopes, omitted scopes are refused but an explicit [] works", async () => {
      const t = initConvexTest();
      const noScopes = new McpServer(components.mcp, {
        name: "test",
        version: "1",
        consentUrl: "https://app.example/connect",
        siteUrl: "https://site.example",
        tools: {},
      });
      const api = noScopes.api({ getUserId: async () => "user1", approvableScopes: () => [] }) as any;
      const ctx = {
        runQuery: (ref: any, a: any) => t.query(ref, a),
        runMutation: (ref: any, a: any) => t.mutation(ref, a),
      };
      await expect(api.createApiKey._handler(ctx, { name: "k" })).rejects.toThrow(
        /None of the requested scopes/,
      );
      await api.createApiKey._handler(ctx, { name: "k", scopes: [] });
      expect((await t.query(components.mcp.grants.list, { userId: "user1" }))[0].scopes).toEqual([]);
    });

    test("without a hook, nothing changes", async () => {
      const { create, grants } = await keys();
      await create({});
      expect((await grants())[0].scopes).toEqual(["read", "write"]);
    });
  });
});
