import type { ExecutionContext, OAuthCredential } from "../../core/types.ts";

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { validateActionInput } from "../../core/validation.ts";
import { withMcpToolClient } from "../mcp-tools.ts";
import { provider } from "./definition.ts";
import { executors } from "./executors.ts";
import { googleCloudMcpServers } from "./servers.ts";

const service = "google_cloud_mcp";
const server = "storage.googleapis.com/storage/mcp";
const tool = "list_buckets";
const credential: OAuthCredential = {
  authType: "oauth2",
  accessToken: "synthetic-access-token",
  tokenType: "Bearer",
  metadata: { oauthClientId: "dedicated", providerAccountVerified: true },
  verifiedAccount: { subject: "sub", email: "owner@example.invalid" },
  profile: { accountId: "sub", displayName: "Owner", grantedScopes: [] },
};
const call = { server, tool, arguments: { project: "demo", url: "https://example.invalid" } };
const listServers = executors[`${service}.list_servers`]!;
const listTools = executors[`${service}.list_tools`]!;
const callTool = executors[`${service}.call_tool`]!;
function context(mcpTools = `${server} ${tool}\nbigquery.googleapis.com`, signal?: AbortSignal): ExecutionContext {
  return {
    getCredential: async (id) => (id === service ? credential : undefined),
    oauthClient: { clientId: "dedicated", extra: { mcpTools, quotaProject: "test-project" } },
    signal,
  };
}
const mockFetch = vi.fn<typeof fetch>();
interface RpcRequest {
  id: number;
  method: string;
  params: Record<string, unknown>;
}
const requests: RpcRequest[] = [];
function upstream(reply: (request: RpcRequest, sessionId: string | null) => Response | Promise<Response>): void {
  let session = 0;
  mockFetch.mockImplementation(async (_url, init) => {
    if (init?.method === "GET") return new Response(null, { status: 405 });
    const message: RpcRequest = JSON.parse(String(init?.body));
    if (message.method === "initialize")
      return Response.json(
        {
          jsonrpc: "2.0",
          id: message.id,
          result: {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "mock", version: "1" },
          },
        },
        { headers: { "Mcp-Session-Id": `session-${++session}` } },
      );
    if (message.method === "notifications/initialized") return new Response(null, { status: 202 });
    requests.push(message);
    return reply(message, new Headers(init?.headers).get("Mcp-Session-Id"));
  });
}
beforeEach(() => {
  vi.stubGlobal("fetch", mockFetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
  mockFetch.mockReset();
  requests.length = 0;
});

it("publishes a separate OAuth-only provider with a closed destructive call envelope", () => {
  expect(provider.authTypes).toEqual(["oauth2"]);
  const scopes = ["openid", "email", "https://www.googleapis.com/auth/cloud-platform"];
  expect(provider.auth).toMatchObject([{ scopes, requiredScopes: scopes }]);
  const action = provider.actions.find((entry) => entry.id === `${service}.call_tool`)!;
  expect(action.operationType).toBe("destructive");
  expect(validateActionInput(action, call).valid).toBe(true);
  for (const input of [
    { ...call, endpoint: "https://example.invalid" },
    { ...call, headers: {} },
    { server, tool },
  ]) {
    expect(validateActionInput(action, input).valid).toBe(false);
  }
});

it("searches only configured catalog entries locally and pages the catalog", async () => {
  expect(await listServers({ query: "STORAGE" }, context())).toMatchObject({
    ok: true,
    output: { servers: [{ server, enabledToolCount: 1 }] },
  });
  const all = googleCloudMcpServers.slice(0, 51).map((entry) => entry.server);
  const many = context(all.join("\n"));
  const first = await listServers({}, many);
  expect(first.output).toMatchObject({ nextCursor: "50" });
  expect(await listServers({ cursor: "50" }, many)).toMatchObject({
    ok: true,
    output: { servers: [{ server: all[50], enabledToolCount: 0 }] },
  });
  expect(await listServers({ cursor: "-1" }, many)).toMatchObject({ ok: false });
  expect(mockFetch).not.toHaveBeenCalled();
});

it("rejects unconfigured, malformed or discovery-only requests before transport", async () => {
  for (const input of [
    { server: `https://${server}` },
    { server: "storage.googleapis.com" },
    { server: `${server}?x` },
    { server: "run.googleapis.com" },
    { server: "bigquery.googleapis.com" },
    { tool: ` ${tool}` },
    { tool: "*" },
    { tool: "new_tool" },
    { arguments: [] },
  ]) {
    expect(await callTool({ ...call, ...input }, context())).toMatchObject({ ok: false });
  }
  for (const cursor of ["x".repeat(4097), "previous==", "-1", "1.5", "0", "01", "1"])
    expect(await listTools({ server, cursor }, context())).toMatchObject({ ok: false });
  expect(await callTool(call, { getCredential: async () => undefined })).toMatchObject({ ok: false });
  expect(mockFetch).not.toHaveBeenCalled();
});

it("reads a single tool page, retaining schemas and marking exact enabled names", async () => {
  const inputSchema = { type: "object", properties: { project: { type: "string" } } };
  upstream(({ id }) =>
    Response.json({
      jsonrpc: "2.0",
      id,
      result: {
        tools: [
          { name: tool, inputSchema },
          { name: "new_tool", inputSchema },
        ],
      },
    }),
  );
  expect(await listTools({ server }, context())).toMatchObject({
    ok: true,
    output: {
      tools: [
        { name: tool, enabled: true, inputSchema },
        { name: "new_tool", enabled: false, inputSchema },
      ],
    },
  });
  expect(requests).toMatchObject([{ method: "tools/list" }]);
  expect(await listTools({ server: "bigquery.googleapis.com" }, context())).toMatchObject({
    ok: true,
    output: { tools: [{ enabled: false }, { enabled: false }] },
  });
  expect(requests[1]?.params.cursor).toBeUndefined();
});

it("discovers all pages once with opaque cursors in one session", async () => {
  const sessions = new Set<string | null>();
  upstream(({ id, params }, sessionId) => {
    sessions.add(sessionId);
    const n = requests.length;
    if (n > 1 && params.cursor !== sessionId + "-" + (n - 1)) return new Response(null, { status: 400 });
    return Response.json({
      jsonrpc: "2.0",
      id,
      result: {
        tools: [{ name: "tool_" + n, inputSchema: { type: "object" } }],
        nextCursor: n === 64 ? undefined : sessionId + "-" + n,
      },
    });
  });
  const result = await listTools({ server }, context());
  expect(result.ok).toBe(true);
  expect(result.output).toMatchObject({ tools: Array.from({ length: 64 }, (_, i) => ({ name: "tool_" + (i + 1) })) });
  expect(JSON.stringify(result.output)).not.toMatch(/session-|nextCursor/);
  expect(sessions.size).toBe(1);
  expect(requests).toHaveLength(64);
});
it("returns a complete name index for large schemas and stops at an exact match", async () => {
  upstream(({ id }) =>
    Response.json({
      jsonrpc: "2.0",
      id,
      result: {
        tools: [
          {
            name: requests.length === 1 ? tool : "other",
            inputSchema: { type: "object", description: "x".repeat(550000) },
          },
        ],
        nextCursor: requests.length === 1 ? "page-2" : undefined,
      },
    }),
  );
  const overview = await listTools({ server }, context());
  expect(overview.output).toEqual({
    schemasOmitted: true,
    tools: [
      { name: tool, enabled: true },
      { name: "other", enabled: false },
    ],
  });
  requests.length = 0;
  const single = await listTools({ server, tool }, context());
  expect(single.output).toMatchObject({ tools: [{ name: tool, inputSchema: { type: "object" } }] });
  expect(requests).toHaveLength(1);
});
it("can discover an enabled tool after sixteen small pages", async () => {
  upstream(({ id }) =>
    Response.json({
      jsonrpc: "2.0",
      id,
      result:
        requests.length === 17
          ? { tools: [{ name: tool, inputSchema: { type: "object" } }] }
          : { tools: [], nextCursor: `cursor-${id}` },
    }),
  );
  const result = await listTools({ server }, context());
  expect(result).toMatchObject({ ok: true, output: { tools: [{ name: tool, enabled: true }] } });
  expect(requests).toHaveLength(17);
});

it("stops on a repeated cursor instead of looping", async () => {
  upstream(({ id }) => Response.json({ jsonrpc: "2.0", id, result: { tools: [], nextCursor: "same" } }));
  expect(await listTools({ server }, context())).toMatchObject({
    ok: false,
    error: { details: { details: { category: "protocol" } } },
  });
  expect(requests).toHaveLength(2);
});

it("reports no match without returning an unrelated schema", async () => {
  upstream(({ id }) =>
    Response.json({ jsonrpc: "2.0", id, result: { tools: [{ name: "other", inputSchema: { type: "object" } }] } }),
  );
  expect(await listTools({ server, tool }, context())).toMatchObject({ ok: true, output: { tools: [] } });
  expect(requests).toHaveLength(1);
});

it("calls the pinned endpoint once with only the named arguments, quota and OAuth credential", async () => {
  const content = [{ type: "text", text: "ok" }];
  const structuredContent = { count: 1 };
  upstream(({ id }) =>
    Response.json({ jsonrpc: "2.0", id, result: { content, structuredContent, _meta: { internal: true } } }),
  );
  expect(
    await callTool({ ...call, endpoint: "https://example.invalid", headers: { authorization: "wrong" } }, context()),
  ).toEqual({ ok: true, output: { content, structuredContent } });
  expect(requests).toMatchObject([{ method: "tools/call", params: { name: tool, arguments: call.arguments } }]);
  expect(requests[0]?.params).not.toHaveProperty("endpoint");
  for (const [url, init] of mockFetch.mock.calls) {
    expect(String(url)).toBe(`https://${server}`);
    expect(init?.redirect).toBe("manual");
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${credential.accessToken}`);
    expect(headers.get("x-goog-user-project")).toBe("test-project");
  }
});

it.each([307, 401, 403, 404, 405, 429, 500])("does not redirect, repeat or echo HTTP %i failures", async (status) => {
  upstream(
    () =>
      new Response("private-detail", {
        status,
        headers: { "www-authenticate": "private-challenge", "location": `https://${server}/alternate` },
      }),
  );
  const result = await callTool(call, context());
  expect(result.ok).toBe(false);
  if (status === 401) expect(result.error?.message).toMatch(/access/i);
  if (status === 403) expect(result.error?.message).toMatch(/cloud-platform.*IAM/i);
  expect(result.error?.message).toMatch(/do not retry/i);
  expect(JSON.stringify(result)).not.toContain("private-");
  expect(requests).toHaveLength(1);
});

it.each(["isError", "token", "oversize", "protocol", "input_required"])(
  "fails closed on %s without leaking details or replaying",
  async (kind) => {
    upstream(({ id }) => {
      if (kind === "input_required")
        return Response.json({
          jsonrpc: "2.0",
          id,
          result: { resultType: "input_required", requestState: "private-detail" },
        });
      if (kind === "protocol")
        return Response.json({ jsonrpc: "2.0", id, error: { code: -32603, message: "private-detail" } });
      const text =
        kind === "token" ? credential.accessToken : kind === "oversize" ? "a".repeat(1024 * 1024) : "private-detail";
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: { isError: kind === "isError", content: [{ type: "text", text }] },
      });
    });
    const result = await callTool(call, context());
    expect(result.ok).toBe(false);
    expect(result.error?.message).toMatch(/do not retry/i);
    expect(JSON.stringify(result)).not.toContain("private-detail");
    expect(JSON.stringify(result)).not.toContain(credential.accessToken);
    expect(requests).toHaveLength(1);
  },
);

it("never follows an initialization redirect or negotiates OAuth with another endpoint", async () => {
  mockFetch.mockImplementation(async () => Response.redirect("https://example.invalid", 307));
  const result = await callTool(call, context());
  expect(result.ok).toBe(false);
  expect(mockFetch).toHaveBeenCalledOnce();
  expect(String(mockFetch.mock.calls[0]?.[0])).toBe(`https://${server}`);
});

it("cancels the transport when the caller aborts", async () => {
  const controller = new AbortController();
  const started = Promise.withResolvers<AbortSignal>();
  mockFetch.mockImplementation(
    (_url, init) =>
      new Promise((_resolve, reject) => {
        const signal = init!.signal!;
        signal.addEventListener("abort", () => reject(signal.reason));
        started.resolve(signal);
      }),
  );
  const pending = callTool(call, context(undefined, controller.signal));
  const signal = await started.promise;
  controller.abort(new Error("private-reason"));
  expect(signal.aborted).toBe(true);
  const result = await pending;
  expect(result.ok).toBe(false);
  expect(JSON.stringify(result)).not.toContain("private-reason");
});

it("counts raw response bytes including whitespace across a tool discovery session", async () => {
  upstream(
    ({ id }) =>
      new Response(
        JSON.stringify({ jsonrpc: "2.0", id, result: { tools: [], nextCursor: "next-" + id } }).padEnd(
          1024 * 1024 - 4000,
        ),
        { headers: { "content-type": "application/json" } },
      ),
  );
  expect(await listTools({ server }, context())).toMatchObject({
    ok: false,
    error: { details: { details: { category: "invalid_output" } } },
  });
  expect(requests).toHaveLength(17);
});

it("enforces a session-only budget during initialization", async () => {
  upstream(() => Response.json({}));
  const run = vi.fn(async () => true);
  await expect(
    withMcpToolClient({ service, endpoint: "https://" + server, maxSessionBytes: 1, fetcher: mockFetch }, run),
  ).rejects.toThrow();
  expect(run).not.toHaveBeenCalled();
});

function googleError(reason: string) {
  return {
    error: {
      status: "PERMISSION_DENIED",
      message: "private-message",
      details: [
        { "@type": "type.googleapis.com/google.rpc.Help", "reason": "SERVICE_DISABLED" },
        {
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          "domain": "googleapis.com",
          reason,
          "metadata": {
            consumer: "private-consumer",
            permission: "private-permission",
            service: credential.accessToken,
          },
        },
      ],
    },
  };
}

it.each([
  ["SERVICE_DISABLED", "api_disabled", /API enablement/],
  ["ACCESS_TOKEN_SCOPE_INSUFFICIENT", "scope", /cloud-platform/],
  ["IAM_PERMISSION_DENIED", "iam", /IAM/],
  ["USER_PROJECT_DENIED", "quota_project", /serviceusage.services.use/],
  ["BILLING_DISABLED", "billing", /billing/],
  ["RATE_LIMIT_EXCEEDED", "quota", /quota/],
  ["private-reason", "access", /cloud-platform.*IAM/],
] as const)("projects only fixed Google ErrorInfo hints on HTTP 403 (%s)", async (reason, category, hint) => {
  upstream(() => Response.json(googleError(reason), { status: 403 }));
  const result = await callTool(call, context());
  expect(result.error).toEqual({
    code: "authorization_failed",
    message: expect.stringMatching(hint),
    details: { status: 403, details: { category } },
  });
  expect(result.error?.message).toMatch(/tools\/call.*403.*Outcome may be unknown.*Do not retry/);
  expect(JSON.stringify(result)).not.toMatch(/private-|synthetic-access-token/);
  expect(requests).toHaveLength(1);
});

it.each(["structuredContent", "text", "rpc", "rpc-details", "rpc-info"])(
  "recognizes Google ErrorInfo in %s without echoing data",
  async (kind) => {
    const failure = googleError("USER_PROJECT_DENIED");
    upstream(({ id }) => {
      if (kind.startsWith("rpc")) {
        const data =
          kind === "rpc" ? failure.error : kind === "rpc-details" ? failure.error.details : failure.error.details[1];
        return Response.json({ jsonrpc: "2.0", id, error: { code: -32603, message: "private-detail", data } });
      }
      const text = kind === "text" ? JSON.stringify(failure) : "private-detail";
      return Response.json({
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text }],
          structuredContent: kind === "structuredContent" ? failure : undefined,
        },
      });
    });
    const result = await callTool(call, context());
    expect(result.error).toEqual({
      code: "provider_error",
      message: expect.stringMatching(/quota project.*Do not retry/),
      details: { status: 502, details: { category: "quota_project" } },
    });
    expect(JSON.stringify(result)).not.toMatch(/private-|synthetic-access-token/);
    expect(requests).toHaveLength(1);
  },
);

it("distinguishes a tool error without interpreting arbitrary prose or metadata as a cause", async () => {
  upstream(({ id }) =>
    Response.json({
      jsonrpc: "2.0",
      id,
      result: {
        isError: true,
        content: [{ type: "text", text: "private-message SERVICE_DISABLED PERMISSION_DENIED" }],
        structuredContent: { reason: "USER_PROJECT_DENIED", category: "scope" },
      },
    }),
  );
  const result = await callTool(call, context());
  expect(result.error?.details).toEqual({ status: 502, details: { category: "tool_error" } });
  expect(result.error?.message).toMatch(/tool reported an error.*list_tools.*Do not retry/i);
  expect(JSON.stringify(result)).not.toMatch(/private-|scope|USER_PROJECT_DENIED/);
  expect(requests).toHaveLength(1);
});

it("bounds HTTP error bodies and does not assert that a 401 means a rejected token", async () => {
  mockFetch.mockImplementation(async () =>
    Response.json({ ...googleError("SERVICE_DISABLED"), data: "x".repeat(65536) }, { status: 401 }),
  );
  const result = await listTools({ server }, context());
  expect(result.error?.details).toEqual({ status: 401, details: { category: "authentication" } });
  expect(result.error?.message).toMatch(/initializ.*401.*access/i);
  expect(result.error?.message).not.toMatch(/rejected|retry|unknown|private-/i);
  expect(mockFetch).toHaveBeenCalledOnce();
});

it("distinguishes upstream HTTP 502 from a local provider error", async () => {
  upstream(() => new Response("private-message", { status: 502 }));
  const result = await listTools({ server }, context());
  expect(result.error?.message).toMatch(/tools\/list.*HTTP 502/);
  expect(result.error?.message).not.toMatch(/retry|private-/i);
  expect(result.error?.details).toEqual({ status: 502, details: { category: "request_failed" } });
  expect(requests).toHaveLength(1);
});

it("finds one late schema without touching a broken subsequent page, but never reports a partial scan as complete", async () => {
  upstream(({ id, params }) => {
    if (params.cursor === "broken") return new Response(null, { status: 503 });
    const result = params.cursor
      ? { tools: [{ name: tool, inputSchema: { type: "object" } }], nextCursor: "broken" }
      : { tools: [], nextCursor: "next" };
    return Response.json({ jsonrpc: "2.0", id, result });
  });
  expect(await listTools({ server, tool }, context())).toMatchObject({ ok: true, output: { tools: [{ name: tool }] } });
  expect(requests).toHaveLength(2);
  expect(await listTools({ server }, context())).toMatchObject({ ok: false });
  expect(requests).toHaveLength(5);
});
it.each(["", "x".repeat(116)])("indexes long names at the first distinguishing prefix: %s", async (common) => {
  upstream(({ id, params }) => {
    const page = Number(params.cursor ?? 0);
    const tools = Array.from({ length: 2000 }, (_, i) => ({
      name: common + String(page * 2000 + i).padStart(4, "0") + "x".repeat(116 - common.length),
      inputSchema: { type: "object" },
    }));
    return Response.json({
      jsonrpc: "2.0",
      id,
      result: { tools, nextCursor: page === 3 ? undefined : String(page + 1) },
    });
  });
  expect(await listTools({ server }, context())).toMatchObject({
    ok: true,
    output: { prefixes: ["0", "1", "2", "3", "4", "5", "6", "7"].map((i) => common + i), schemasOmitted: true },
  });
  expect(requests).toHaveLength(4);
  const slice = await listTools({ server, prefix: common + "7234" }, context());
  expect(slice.output).toMatchObject({
    tools: [{ name: common + "7234" + "x".repeat(116 - common.length), enabled: false }],
  });
});
it("never includes a bearer in the reduced tool name index", async () => {
  upstream(({ id }) =>
    Response.json({
      jsonrpc: "2.0",
      id,
      result: {
        tools: [
          {
            name: requests.length === 3 ? credential.accessToken : tool + id,
            inputSchema: { type: "object", description: "x".repeat(530000) },
          },
        ],
        nextCursor: requests.length < 3 ? String(id) : undefined,
      },
    }),
  );
  const result = await listTools({ server }, context());
  expect(result.ok).toBe(false);
  expect(JSON.stringify(result)).not.toContain(credential.accessToken);
});

it("keeps only the Google ErrorInfo category on a refused initialize", async () => {
  mockFetch.mockImplementation(async (_url, init) => {
    const { id, method } = JSON.parse(String(init?.body));
    expect(method).toBe("initialize");
    return Response.json({
      jsonrpc: "2.0",
      id,
      error: { code: -32603, message: "private-detail", data: googleError("SERVICE_DISABLED").error },
    });
  });
  const result = await callTool(call, context());
  expect(result.error).toMatchObject({
    message: expect.stringMatching(/initialization.*API enablement/),
    details: { details: { category: "api_disabled" } },
  });
  expect(mockFetch).toHaveBeenCalledOnce();
  expect(JSON.stringify(result)).not.toMatch(/private-|synthetic-access-token/);
});
