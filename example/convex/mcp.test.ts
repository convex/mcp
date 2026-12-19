import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { api, internal } from "./_generated/api.js";
import { initConvexTest } from "./setup.test.js";
import { mcp } from "./mcp.js";

beforeAll(() => {
  process.env.CONVEX_SITE_URL = "https://example.convex.site";
});
afterAll(() => {
  delete process.env.CONVEX_SITE_URL;
});

type T = ReturnType<typeof initConvexTest>;

async function newUser(t: T, scopes?: string[]) {
  const userId = await t.run((ctx) => ctx.db.insert("users", {}));
  const asUser = t.withIdentity({ subject: `${userId}|session` });
  const listId = await asUser.mutation(api.lists.ensureDefault, {});
  const { apiKey } = await asUser.action(api.mcp.createApiKey, { name: "test", scopes });
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await t.fetch("/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "MCP-Protocol-Version": "2025-06-18",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      }),
    });
    return { status: res.status, body: await res.json() };
  };
  return { userId, asUser, listId, apiKey, call };
}

describe("MCP server in an app", () => {
  test("has no risky tool setups", () => {
    expect(mcp.lint()).toEqual([]);
  });

  test("rejects requests without credentials", async () => {
    const t = initConvexTest();
    const res = await t.fetch("/mcp", {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain(
      'resource_metadata="https://example.convex.site/.well-known/oauth-protected-resource/mcp"',
    );
  });

  describe("/mcp/oauth/authorize", () => {
    const callback = "https://agent.example/cb";

    async function authorizeWith(t: T, overrides: Record<string, string | undefined>) {
      const registered = await t.fetch("/mcp/oauth/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ redirect_uris: [callback] }),
      });
      expect(registered.status).toBe(201);
      const { client_id } = await registered.json();
      const params = {
        client_id,
        redirect_uri: callback,
        response_type: "code",
        code_challenge: "a".repeat(43),
        code_challenge_method: "S256",
        ...overrides,
      };
      const query = new URLSearchParams(
        Object.entries(params).filter((e): e is [string, string] => e[1] !== undefined),
      );
      return () => t.fetch(`/mcp/oauth/authorize?${query}`, { redirect: "manual" });
    }

    test.each([
      ["wrong response_type", { response_type: "nope" }],
      ["missing PKCE challenge", { code_challenge: undefined }],
      ["plain PKCE method", { code_challenge_method: "plain" }],
      ["wrong resource", { resource: "https://other.example/mcp" }],
      ["unknown scope", { scope: "nope" }],
    ])("%s shows an error page, not a redirect to the client", async (_name, overrides) => {
      const authorize = await authorizeWith(initConvexTest(), overrides);
      const res = await authorize();
      expect(res.headers.get("Location")).toBeNull();
      expect(res.status).toBe(400);
      expect(res.headers.get("Content-Type")).toContain("text/html");
    });

    test("rate limiting shows an error page, not a redirect to the client", async () => {
      const authorize = await authorizeWith(initConvexTest(), {});
      let res = await authorize();
      for (let i = 0; i < 200 && res.status === 302; i++) {
        expect(res.headers.get("Location")).not.toContain(callback);
        res = await authorize();
      }
      expect(res.status).toBe(429);
      expect(res.headers.get("Location")).toBeNull();
    });

    test("a valid request goes to the consent page", async () => {
      const authorize = await authorizeWith(initConvexTest(), {});
      const res = await authorize();
      expect(res.status).toBe(302);
      const location = new URL(res.headers.get("Location")!);
      expect(location.origin).not.toBe(new URL(callback).origin);
      expect(location.searchParams.get("request")).toMatch(/^mcp_req_/);
    });
  });

  test("tools and the UI see the same data", async () => {
    const t = initConvexTest();
    const a = await newUser(t);
    const added = await a.call("add_todo", { listId: a.listId, text: "Write tests" });
    expect(added.body.result.structuredContent).toMatchObject({ text: "Write tests", done: false });
    expect(await a.asUser.query(api.todos.list, { listId: a.listId })).toHaveLength(1);
    const lists = await a.call("list_lists");
    expect(lists.body.result.structuredContent.lists).toEqual([
      { id: a.listId, name: "My todos", role: "owner" },
    ]);
  });

  test("another user's list is invisible, by UI and by agent", async () => {
    const t = initConvexTest();
    const a = await newUser(t);
    const b = await newUser(t);
    const viaAgent = await b.call("add_todo", { listId: a.listId, text: "x" });
    expect(viaAgent.body.result.isError).toBe(true);
    expect(viaAgent.body.result.content[0].text).toBe(`No list with id ${a.listId}`);
    await expect(b.asUser.mutation(api.todos.add, { listId: a.listId, text: "x" })).rejects.toThrow(
      /No list with id/,
    );
  });

  test("sharing: a viewer can read but not edit — in the UI and through an agent", async () => {
    const t = initConvexTest();
    const a = await newUser(t);
    const b = await newUser(t);
    await a.call("add_todo", { listId: a.listId, text: "Shared" });
    const [mine] = await a.asUser.query(api.lists.mine, {});
    await b.asUser.mutation(api.lists.join, { code: mine.viewerCode! });

    const read = await b.call("list_todos", { listId: a.listId });
    expect(read.body.result.structuredContent.todos).toHaveLength(1);
    const write = await b.call("add_todo", { listId: a.listId, text: "nope" });
    expect(write.body.result.isError).toBe(true);
    await expect(b.asUser.mutation(api.todos.add, { listId: a.listId, text: "nope" })).rejects.toThrow();

    // Upgrading to editor lets both paths write.
    await b.asUser.mutation(api.lists.join, { code: mine.editorCode! });
    const ok = await b.call("add_todo", { listId: a.listId, text: "from B's agent" });
    expect(ok.body.result.structuredContent.text).toBe("from B's agent");
  });

  test("a read-only connection acts as a viewer even on the user's own list", async () => {
    const t = initConvexTest();
    const a = await newUser(t, ["todos:read"]);
    const list = await a.call("list_todos", { listId: a.listId });
    expect(list.status).toBe(200);
    // The tool itself is out of scope (403); the access helper would also refuse.
    const write = await a.call("add_todo", { listId: a.listId, text: "x" });
    expect(write.status).toBe(403);
  });

  test("connections can be listed and revoked", async () => {
    const t = initConvexTest();
    const a = await newUser(t);
    const [connection] = await a.asUser.query(api.mcp.listConnections, {});
    expect(connection).toMatchObject({ kind: "apiKey", name: "test" });
    await a.asUser.mutation(api.mcp.revokeConnection, { id: connection.id });
    expect((await a.call("list_lists")).status).toBe(401);
  });

  test("operators can mint a key for a user from the CLI", async () => {
    const t = initConvexTest();
    const userId = await t.run((ctx) => ctx.db.insert("users", {}));
    const { apiKey } = await t.action(internal.mcp.createApiKeyForUser, { userId });
    const res = await t.fetch("/mcp", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "MCP-Protocol-Version": "2025-06-18" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "list_lists", arguments: {} },
      }),
    });
    expect((await res.json()).result.structuredContent).toEqual({ lists: [] });
  });

  test("serves discovery metadata", async () => {
    const t = initConvexTest();
    const res = await t.fetch("/.well-known/oauth-authorization-server");
    expect(await res.json()).toMatchObject({
      issuer: "https://example.convex.site",
      token_endpoint: "https://example.convex.site/mcp/oauth/token",
      code_challenge_methods_supported: ["S256"],
      scopes_supported: ["todos:read", "todos:write"],
    });
  });
});

describe("selective scope approval", () => {
  const callback = "https://agent.example/cb";
  const verifier = "v".repeat(64);
  const form = (params: Record<string, string>) => ({
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  });

  async function challenge() {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    return Buffer.from(digest).toString("base64url");
  }

  /** Starts a code-flow request as a client; returns the consent request ID. */
  async function startRedirect(t: T, scope?: string) {
    const registered = await t.fetch("/mcp/oauth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: [callback] }),
    });
    const { client_id } = await registered.json();
    const query = new URLSearchParams({
      client_id,
      redirect_uri: callback,
      response_type: "code",
      code_challenge: await challenge(),
      code_challenge_method: "S256",
      ...(scope ? { scope } : {}),
    });
    const res = await t.fetch(`/mcp/oauth/authorize?${query}`, { redirect: "manual" });
    const requestId = new URL(res.headers.get("Location")!).searchParams.get("request")!;
    return { client_id, requestId };
  }

  async function exchange(t: T, client_id: string, redirectUrl: string) {
    const code = new URL(redirectUrl).searchParams.get("code")!;
    const res = await t.fetch(
      "/mcp/oauth/token",
      form({
        grant_type: "authorization_code",
        client_id,
        code,
        redirect_uri: callback,
        code_verifier: verifier,
      }),
    );
    return { status: res.status, body: await res.json() };
  }

  const rpc = (t: T, token: string, method: string, params?: unknown) =>
    t.fetch("/mcp", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "MCP-Protocol-Version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });

  const toolNames = async (t: T, token: string) =>
    ((await (await rpc(t, token, "tools/list")).json()).result.tools as { name: string }[])
      .map((x) => x.name)
      .sort();

  async function signedIn(t: T) {
    const userId = await t.run((ctx) => ctx.db.insert("users", {}));
    return t.withIdentity({ subject: `${userId}|session` });
  }

  test("the token, verification and tool listing carry only the approved subset", async () => {
    const t = initConvexTest();
    const asUser = await signedIn(t);
    const { client_id, requestId } = await startRedirect(t); // asks for everything
    // The consent page still sees what was requested.
    const request = await asUser.query(api.mcp.getAuthRequest, { requestId });
    expect(request!.scopes.map((s) => s.name)).toEqual(["todos:read", "todos:write"]);

    const { redirectUrl } = await asUser.action(api.mcp.authorize, {
      requestId,
      approve: true,
      scopes: ["todos:read"],
    });
    const token = await exchange(t, client_id, redirectUrl!);
    expect(token.status).toBe(200);
    expect(token.body.scope).toBe("todos:read");

    const [connection] = await asUser.query(api.mcp.listConnections, {});
    expect(connection.scopes).toEqual(["todos:read"]);
    expect(await toolNames(t, token.body.access_token)).toEqual(["list_lists", "list_todos"]);
    const denied = await rpc(t, token.body.access_token, "tools/call", {
      name: "add_todo",
      arguments: { listId: "x", text: "x" },
    });
    expect(denied.status).toBe(403);
    expect(denied.headers.get("WWW-Authenticate")).toContain("insufficient_scope");
    const allowed = await rpc(t, token.body.access_token, "tools/call", {
      name: "list_lists",
      arguments: {},
    });
    expect(allowed.status).toBe(200);
  });

  test("a narrowed grant stays narrowed on refresh, even if the client asks for more", async () => {
    const t = initConvexTest();
    const asUser = await signedIn(t);
    const { client_id, requestId } = await startRedirect(t, "todos:read todos:write");
    const { redirectUrl } = await asUser.action(api.mcp.authorize, {
      requestId,
      approve: true,
      scopes: ["todos:read"],
    });
    const first = await exchange(t, client_id, redirectUrl!);
    const refreshed = await t.fetch(
      "/mcp/oauth/token",
      form({
        grant_type: "refresh_token",
        client_id,
        refresh_token: first.body.refresh_token,
        scope: "todos:read todos:write",
      }),
    );
    const body = await refreshed.json();
    expect(refreshed.status).toBe(200);
    expect(body.scope).toBe("todos:read");
    expect(await toolNames(t, body.access_token)).toEqual(["list_lists", "list_todos"]);
    const [connection] = await asUser.query(api.mcp.listConnections, {});
    expect(connection.scopes).toEqual(["todos:read"]);
  });

  test("omitting scopes approves everything requested, as before", async () => {
    const t = initConvexTest();
    const asUser = await signedIn(t);
    const all = await startRedirect(t);
    const a = await asUser.action(api.mcp.authorize, { requestId: all.requestId, approve: true });
    expect((await exchange(t, all.client_id, a.redirectUrl!)).body.scope).toBe(
      "todos:read todos:write",
    );
    const some = await startRedirect(t, "todos:write");
    const b = await asUser.action(api.mcp.authorize, { requestId: some.requestId, approve: true });
    expect((await exchange(t, some.client_id, b.redirectUrl!)).body.scope).toBe("todos:write");
  });

  test("scopes outside the request, unknown scopes and an empty list are refused, approving nothing", async () => {
    const t = initConvexTest();
    const asUser = await signedIn(t);
    const { client_id, requestId } = await startRedirect(t, "todos:read");
    for (const [scopes, message] of [
      [["todos:read", "todos:write"], /didn't ask for/],
      [["nope"], /didn't ask for/],
      [[], /empty list of scopes/],
    ] as const) {
      await expect(
        asUser.action(api.mcp.authorize, { requestId, approve: true, scopes: [...scopes] }),
      ).rejects.toThrow(message);
    }
    // Still pending, and nothing was granted.
    expect((await asUser.query(api.mcp.getAuthRequest, { requestId }))!.status).toBe("pending");
    expect(await asUser.query(api.mcp.listConnections, {})).toEqual([]);
    // A valid approval still works afterwards.
    const { redirectUrl } = await asUser.action(api.mcp.authorize, {
      requestId,
      approve: true,
      scopes: ["todos:read"],
    });
    expect((await exchange(t, client_id, redirectUrl!)).body.scope).toBe("todos:read");
  });

  test("denying ignores scopes", async () => {
    const t = initConvexTest();
    const asUser = await signedIn(t);
    const { requestId } = await startRedirect(t);
    const { redirectUrl } = await asUser.action(api.mcp.authorize, {
      requestId,
      approve: false,
      scopes: [],
    });
    expect(new URL(redirectUrl!).searchParams.get("error")).toBe("access_denied");
  });

  describe("device flow", () => {
    const poll = async (t: T, deviceCode: string) => {
      const res = await t.fetch(
        "/mcp/oauth/token",
        form({
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
          client_id: "mcp-agent",
          device_code: deviceCode,
        }),
      );
      return { status: res.status, body: await res.json() };
    };
    async function startDevice(t: T, scope?: string) {
      const res = await t.fetch(
        "/mcp/oauth/device",
        form({ client_id: "mcp-agent", ...(scope ? { scope } : {}) }),
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      return {
        requestId: new URL(body.verification_uri_complete).searchParams.get("request")!,
        userCode: body.user_code as string,
        deviceCode: body.device_code as string,
      };
    }

    test("a narrowed approval narrows the token", async () => {
      const t = initConvexTest();
      const asUser = await signedIn(t);
      const { requestId, userCode, deviceCode } = await startDevice(t);
      await asUser.action(api.mcp.authorize, {
        requestId,
        approve: true,
        userCode,
        scopes: ["todos:read"],
      });
      const token = await poll(t, deviceCode);
      expect(token.status).toBe(200);
      expect(token.body.scope).toBe("todos:read");
      expect(await toolNames(t, token.body.access_token)).toEqual(["list_lists", "list_todos"]);
    });

    test("a superset is refused and the request stays pending", async () => {
      const t = initConvexTest();
      const asUser = await signedIn(t);
      const { requestId, userCode, deviceCode } = await startDevice(t, "todos:read");
      await expect(
        asUser.action(api.mcp.authorize, {
          requestId,
          approve: true,
          userCode,
          scopes: ["todos:read", "todos:write"],
        }),
      ).rejects.toThrow(/didn't ask for/);
      expect((await poll(t, deviceCode)).body.error).toBe("authorization_pending");
    });
  });

  describe("with a server-side scope policy (approvableScopes)", () => {
    beforeAll(() => {
      process.env.MCP_WITHHELD_SCOPES = "todos:write";
    });
    afterAll(() => {
      delete process.env.MCP_WITHHELD_SCOPES;
    });

    test("an approval that omits scopes can't get a withheld scope", async () => {
      const t = initConvexTest();
      const asUser = await signedIn(t);
      const { client_id, requestId } = await startRedirect(t); // asks for everything
      const { redirectUrl } = await asUser.action(api.mcp.authorize, { requestId, approve: true });
      const token = await exchange(t, client_id, redirectUrl!);
      expect(token.body.scope).toBe("todos:read");
      expect(await toolNames(t, token.body.access_token)).toEqual(["list_lists", "list_todos"]);
      const denied = await rpc(t, token.body.access_token, "tools/call", {
        name: "add_todo",
        arguments: { listId: "x", text: "x" },
      });
      expect(denied.status).toBe(403);
      // Refreshing doesn't bring it back, even when asked for.
      const refreshed = await t.fetch(
        "/mcp/oauth/token",
        form({
          grant_type: "refresh_token",
          client_id,
          refresh_token: token.body.refresh_token,
          scope: "todos:read todos:write",
        }),
      );
      expect((await refreshed.json()).scope).toBe("todos:read");
    });

    test("asking for a withheld scope directly is refused, approving nothing", async () => {
      const t = initConvexTest();
      const asUser = await signedIn(t);
      const { requestId } = await startRedirect(t);
      await expect(
        asUser.action(api.mcp.authorize, { requestId, approve: true, scopes: ["todos:write"] }),
      ).rejects.toThrow(/can't be granted to this account/);
      expect((await asUser.query(api.mcp.getAuthRequest, { requestId }))!.status).toBe("pending");
      expect(await asUser.query(api.mcp.listConnections, {})).toEqual([]);
    });

    test("API keys are limited too", async () => {
      const t = initConvexTest();
      const asUser = await signedIn(t);
      await expect(
        asUser.action(api.mcp.createApiKey, { name: "k", scopes: ["todos:write"] }),
      ).rejects.toThrow(/can't be granted to this account/);
      const { apiKey } = await asUser.action(api.mcp.createApiKey, { name: "k" });
      expect(await toolNames(t, apiKey)).toEqual(["list_lists", "list_todos"]);
      const [connection] = await asUser.query(api.mcp.listConnections, {});
      expect(connection.scopes).toEqual(["todos:read"]);
    });

    test("operators can still mint a key with every scope", async () => {
      const t = initConvexTest();
      const userId = await t.run((ctx) => ctx.db.insert("users", {}));
      const { apiKey } = await t.action(internal.mcp.createApiKeyForUser, { userId });
      expect(await toolNames(t, apiKey)).toContain("add_todo");
    });
  });
});
