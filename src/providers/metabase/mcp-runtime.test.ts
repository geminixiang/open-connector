import type { ActionDefinition, ExecutionContext, ResolvedCredential } from "../../core/types.ts";

import { afterEach, describe, expect, it, vi } from "vitest";
import { ActionPolicyService } from "../../core/action-policy.ts";
import { readSchemaProperties } from "../../core/json-schema.ts";
import { validateActionInput } from "../../core/validation.ts";
import { executors } from "./executors.ts";
import { metabaseMcpActions } from "./mcp-actions.ts";

const endpoint = "https://metabase.example.com/bi/api/metabase-mcp";
const credential: ResolvedCredential = {
  authType: "api_key",
  apiKey: "synthetic-api-key",
  values: { instanceUrl: "https://metabase.example.com/bi" },
  metadata: { apiBaseUrl: "https://metabase.example.com/bi/api" },
  profile: { accountId: "1", displayName: "Test", grantedScopes: [] },
};
const context: ExecutionContext = { getCredential: async () => credential };
const readToolNames = [
  "browse_data",
  "browse_collection",
  "search",
  "get_content",
  "get_parameter_values",
  "glossary",
  "learn",
  "execute_query",
  "run_saved_question",
];
const nativeRejection = "Native queries are not supported here; use execute_sql instead.";
const nestedArguments = { text: "  keep  ", nested: { list: [1, { empty: null }] }, flag: false };
const sqlArguments = {
  database_id: 1,
  sql: "  DELETE FROM orders WHERE id = {{id}};\n-- sent as written ",
  template_tag_values: { id: 7 },
  validate_only: false,
};

interface ToolCall {
  name: string;
  arguments?: Record<string, unknown>;
}

interface RpcAnswer {
  result?: unknown;
  error?: { code: number; message: string };
}

type Answer = (call: ToolCall, signal: AbortSignal | null | undefined) => Promise<RpcAnswer | Response>;

interface NamedInput {
  label: string;
  input: Record<string, unknown>;
}

function textAnswer(text: string, isError = false): RpcAnswer {
  return { result: { content: [{ type: "text", text }], isError } };
}

function untilAborted(signal: AbortSignal | null | undefined): Promise<never> {
  if (!signal) throw new Error("the upstream request carries no abort signal");
  return new Promise((_resolve, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

function stubMetabaseMcp(answer: Answer = async () => textAnswer('{"ok":true}')) {
  const methods: string[] = [];
  const toolCalls: ToolCall[] = [];
  const urls = new Set<string>();
  const apiKeys = new Set<string | null>();
  vi.stubGlobal("fetch", async (url: URL | string, init?: RequestInit) => {
    urls.add(String(url));
    apiKeys.add(new Headers(init?.headers).get("x-api-key"));
    if (init?.method === "GET") return new Response(null, { status: 405 });
    const request = JSON.parse(String(init?.body));
    methods.push(request.method);
    if (request.id === undefined) return new Response(null, { status: 202 });
    const reply = (body: RpcAnswer) => Response.json({ jsonrpc: "2.0", id: request.id, ...body });
    if (request.method === "initialize")
      return reply({
        result: {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "Metabase", version: "0.66.0" },
        },
      });
    if (request.method === "tools/list")
      return reply({
        result: {
          tools: [
            { name: "question_write", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
            { name: "search", inputSchema: { type: "object" }, annotations: { destructiveHint: true } },
          ],
        },
      });
    toolCalls.push(request.params);
    const answered = await answer(request.params, init?.signal);
    return answered instanceof Response ? answered : reply(answered);
  });
  return { methods, toolCalls, urls, apiKeys };
}

function action(name: string): ActionDefinition {
  return metabaseMcpActions.find((candidate) => candidate.name === name)!;
}

function run(name: string, input: Record<string, unknown>, executionContext = context) {
  return executors[`metabase.${name}`]!(input, executionContext);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Metabase call_read_tool allowlist", () => {
  it("declares the fixed read tools as the only accepted tool names", () => {
    const definition = action("call_read_tool");
    expect(definition.operationType).toBe("read");
    expect(readSchemaProperties(definition.inputSchema).toolName?.enum).toEqual(readToolNames);
    expect(definition.outputSchema).toEqual(action("call_tool").outputSchema);
    for (const toolName of readToolNames) expect(validateActionInput(definition, { toolName }).valid).toBe(true);
    for (const toolName of ["question_write", "execute_sql", "Search", " search"])
      expect(validateActionInput(definition, { toolName }).valid).toBe(false);
  });

  it.each(readToolNames)("forwards %s and its arguments unchanged in one tool call", async (toolName) => {
    const upstream = stubMetabaseMcp();
    await expect(run("call_read_tool", { toolName, arguments: nestedArguments })).resolves.toEqual({
      ok: true,
      output: { result: { ok: true } },
    });
    expect(upstream.toolCalls).toEqual([{ name: toolName, arguments: nestedArguments }]);
    expect([...upstream.urls]).toEqual([endpoint]);
    expect([...upstream.apiKeys]).toEqual(["synthetic-api-key"]);
  });

  it("sends empty arguments when none are given", async () => {
    const upstream = stubMetabaseMcp();
    await expect(run("call_read_tool", { toolName: "glossary" })).resolves.toMatchObject({ ok: true });
    expect(upstream.toolCalls).toEqual([{ name: "glossary", arguments: {} }]);
  });

  it("returns the same output as call_tool for the same upstream answer", async () => {
    stubMetabaseMcp(async () => textAnswer('{"rows":[[1]]}\nPass next_cursor to continue.'));
    const input = { toolName: "execute_query", arguments: { cursor: "next" } };
    const viaReadTool = await run("call_read_tool", input);
    expect(viaReadTool).toEqual({
      ok: true,
      output: { result: { rows: [[1]] }, notes: "Pass next_cursor to continue." },
    });
    await expect(run("call_tool", input)).resolves.toEqual(viaReadTool);
  });

  it("decides by its own list and never asks Metabase for tool annotations", async () => {
    const upstream = stubMetabaseMcp();
    await expect(run("call_read_tool", { toolName: "question_write" })).resolves.toMatchObject({ ok: false });
    expect(upstream.methods).toEqual([]);
    await expect(run("call_read_tool", { toolName: "search" })).resolves.toMatchObject({ ok: true });
    expect(upstream.methods).not.toContain("tools/list");
    expect(upstream.toolCalls).toEqual([{ name: "search", arguments: {} }]);
  });
});

const rejectedToolNames: Array<{ label: string; toolName: unknown }> = [
  ...["no_such_tool", "list_tools", "call_tool", "visualize_query", "render_drill_through"].map((toolName) => ({
    label: `unknown tool ${toolName}`,
    toolName,
  })),
  ...[
    "execute_sql",
    "question_write",
    "dashboard_write",
    "collection_write",
    "document_write",
    "metric_write",
    "measure_write",
    "segment_write",
    "alert_write",
    "subscription_write",
    "bookmark_content",
    "duplicate_content",
    "construct_native_query",
  ].map((toolName) => ({ label: `write tool ${toolName}`, toolName })),
  ...["Search", "SEARCH", "Execute_Query", "browse_Data", "LEARN"].map((toolName) => ({
    label: `case variant ${toolName}`,
    toolName,
  })),
  ...[" search", "search ", "search\n", "\tget_content", "exe cute_query", "search\u00a0", "search\u200b", ""].map(
    (toolName) => ({ label: `whitespace variant ${JSON.stringify(toolName)}`, toolName }),
  ),
  ...["constructor", "__proto__", "toString", "search,question_write", "search\u0000"].map((toolName) => ({
    label: `lookalike ${JSON.stringify(toolName)}`,
    toolName,
  })),
  ...[undefined, null, 7, true, ["search"], { name: "search" }].map((toolName) => ({
    label: `non-string ${JSON.stringify(toolName)}`,
    toolName,
  })),
];

describe("Metabase call_read_tool rejections", () => {
  it.each(rejectedToolNames)("rejects $label before any upstream request", async ({ toolName }) => {
    const upstream = stubMetabaseMcp();
    await expect(run("call_read_tool", { toolName, arguments: nestedArguments })).resolves.toMatchObject({
      ok: false,
      error: { code: "invalid_input", details: { status: 400 } },
    });
    expect(upstream.methods).toEqual([]);
    expect(upstream.urls.size).toBe(0);
  });
});

const nativeStage = { "lib/type": "mbql.stage/native", "native": "DELETE FROM orders" };
const nativeQueries: NamedInput[] = [
  {
    label: "an MBQL 5 native stage",
    input: { query: { "lib/type": "mbql/query", "database": 1, "stages": [nativeStage] } },
  },
  {
    label: "a legacy native query",
    input: { query: { database: 1, type: "native", native: { query: "DELETE FROM orders" } } },
  },
  {
    label: "a native stage nested in a join",
    input: {
      query: {
        "lib/type": "mbql/query",
        "database": 1,
        "stages": [{ "lib/type": "mbql.stage/mbql", "source-table": 2, "joins": [{ stages: [nativeStage] }] }],
      },
    },
  },
  {
    label: "a legacy nested source-query",
    input: { query: { database: 1, type: "query", query: { "source-query": { native: "SELECT 1" } } } },
  },
  {
    label: "a JSON-text native query",
    input: { query: JSON.stringify({ "lib/type": "mbql/query", "stages": [nativeStage] }) },
  },
  { label: "an execute_sql query handle", input: { query_handle: "6f1c2d3e-0000-4000-8000-000000000000" } },
];

describe("Metabase execute_query native SQL through call_read_tool", () => {
  it.each(nativeQueries)("forwards $label uninspected and surfaces Metabase's rejection", async ({ input }) => {
    const upstream = stubMetabaseMcp(async () => textAnswer(nativeRejection, true));
    await expect(run("call_read_tool", { toolName: "execute_query", arguments: input })).resolves.toMatchObject({
      ok: false,
      error: {
        code: "provider_error",
        message: expect.stringContaining(nativeRejection),
        details: { status: 502 },
      },
    });
    expect(upstream.toolCalls).toEqual([{ name: "execute_query", arguments: input }]);
  });

  it.each(nativeQueries)("adds no native SQL check of its own for $label", async ({ input }) => {
    const upstream = stubMetabaseMcp(async () => textAnswer('{"rows":[[1]]}'));
    await expect(run("call_read_tool", { toolName: "execute_query", arguments: input })).resolves.toEqual({
      ok: true,
      output: { result: { rows: [[1]] } },
    });
    expect(upstream.toolCalls).toEqual([{ name: "execute_query", arguments: input }]);
  });
});

describe("Metabase execute_sql", () => {
  it("is declared destructive and states that the SQL runs verbatim under the database account", () => {
    const definition = action("execute_sql");
    expect(definition.operationType).toBe("destructive");
    expect(definition.description).toContain("verbatim");
    expect(definition.description).toContain("database account");
    expect(definition.outputSchema).toEqual(action("call_tool").outputSchema);
    expect(validateActionInput(definition, { arguments: sqlArguments }).valid).toBe(true);
    expect(validateActionInput(definition, {}).valid).toBe(false);
  });

  it("always calls the upstream execute_sql tool with the arguments unchanged", async () => {
    const upstream = stubMetabaseMcp(async () => textAnswer('{"rows":[]}\nNo rows.'));
    await expect(run("execute_sql", { arguments: sqlArguments })).resolves.toEqual({
      ok: true,
      output: { result: { rows: [] }, notes: "No rows." },
    });
    await expect(run("execute_sql", { toolName: "question_write", arguments: sqlArguments })).resolves.toMatchObject({
      ok: true,
    });
    expect(upstream.toolCalls).toEqual([
      { name: "execute_sql", arguments: sqlArguments },
      { name: "execute_sql", arguments: sqlArguments },
    ]);
    expect(upstream.methods).not.toContain("tools/list");
    expect([...upstream.urls]).toEqual([endpoint]);
  });

  it.each([undefined, null, "SELECT 1", ["SELECT 1"], 1].map((value) => ({ label: JSON.stringify(value), value })))(
    "rejects arguments $label before any upstream request",
    async ({ value }) => {
      const upstream = stubMetabaseMcp();
      await expect(run("execute_sql", { arguments: value })).resolves.toMatchObject({
        ok: false,
        error: { code: "invalid_input", details: { status: 400 } },
      });
      expect(upstream.methods).toEqual([]);
    },
  );
});

const toolCallingActions: NamedInput[] = [
  { label: "call_read_tool", input: { toolName: "search", arguments: { term_queries: ["orders"] } } },
  { label: "execute_sql", input: { arguments: sqlArguments } },
];

describe("Metabase tool-calling actions failures", () => {
  it.each(toolCallingActions)("$label maps an upstream tool error to a provider error", async ({ label, input }) => {
    const upstream = stubMetabaseMcp(async () => textAnswer("You do not have permission.", true));
    await expect(run(label, input)).resolves.toMatchObject({
      ok: false,
      error: {
        code: "provider_error",
        message: expect.stringContaining("You do not have permission."),
        details: { status: 502 },
      },
    });
    expect(upstream.toolCalls).toHaveLength(1);
  });

  it.each(toolCallingActions)("$label maps rejected arguments to invalid input", async ({ label, input }) => {
    stubMetabaseMcp(async () => ({ error: { code: -32602, message: "Invalid arguments" } }));
    await expect(run(label, input)).resolves.toMatchObject({
      ok: false,
      error: { code: "invalid_input", details: { status: 400 } },
    });
  });

  it.each(toolCallingActions)("$label keeps an upstream authentication failure", async ({ label, input }) => {
    stubMetabaseMcp(async () => new Response("Unauthenticated", { status: 401 }));
    await expect(run(label, input)).resolves.toMatchObject({ ok: false, error: { details: { status: 401 } } });
  });

  it.each(toolCallingActions)("$label stops when the caller aborts during the tool call", async ({ label, input }) => {
    const controller = new AbortController();
    const upstream = stubMetabaseMcp(async (_call, signal) => {
      controller.abort();
      return untilAborted(signal);
    });
    await expect(run(label, input, { ...context, signal: controller.signal })).resolves.toMatchObject({
      ok: false,
      error: { details: { status: 504 } },
    });
    expect(upstream.toolCalls).toHaveLength(1);
  });

  it.each(toolCallingActions)("$label sends no tool call for an already aborted request", async ({ label, input }) => {
    const upstream = stubMetabaseMcp();
    await expect(run(label, input, { ...context, signal: AbortSignal.abort() })).resolves.toMatchObject({ ok: false });
    expect(upstream.toolCalls).toEqual([]);
  });
});

describe("Metabase tool-calling action grants", () => {
  const actionNames = ["call_read_tool", "execute_sql", "call_tool"];

  it.each(actionNames)("grants metabase.%s without granting the other tool-calling actions", (granted) => {
    const snapshot = new ActionPolicyService({ allowedActions: [`metabase.${granted}`] }).createSnapshot();
    for (const name of actionNames) {
      expect(action(name).id).toBe(`metabase.${name}`);
      expect(snapshot.evaluate(action(name)).allowed).toBe(name === granted);
    }
  });
});
