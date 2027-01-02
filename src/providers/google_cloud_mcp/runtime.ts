import type { OAuthProviderContext, ProviderActionHandlers, ProviderRuntimeHandler } from "../provider-executors.ts";
import type { ProviderFetch } from "../provider-runtime.ts";
import type { AllowedServer } from "./config.ts";
import type { Client, ListToolsResult, Tool } from "@modelcontextprotocol/client";

import { isInputRequiredResult } from "@modelcontextprotocol/client";
import { Buffer } from "node:buffer";
import { optionalString, requiredRawString, requiredRecord } from "../../core/cast.ts";
import { McpResponseLimitError, withMcpToolClient } from "../mcp-tools.ts";
import {
  providerInputError,
  ProviderRequestError,
  readProviderErrorBody,
  runProviderRequest,
} from "../provider-runtime.ts";
import { CloudMcpError } from "./errors.ts";

interface CloudContext extends OAuthProviderContext {
  servers: readonly AllowedServer[];
}
const pageSize = 50;
const discoveryBudget = 16 * 1024 * 1024;
const maxCursorLength = 4096;
const maxResponseBytes = 1024 * 1024;

function configuredServer(context: CloudContext, server: unknown): AllowedServer {
  const entry = context.servers.find((item) => item.server === server);
  if (!entry) throw providerInputError("Use an exact configured server key from list_servers.");
  return entry;
}

function continuationIndex(cursor: unknown, limit: number, step = 1): number {
  if (cursor === undefined) return 0;
  const index = Number(cursor);
  if (!Number.isSafeInteger(index) || String(index) !== cursor || index <= 0 || index >= limit || index % step !== 0)
    throw providerInputError("Use nextCursor from the previous page.");
  return index;
}

async function discover(
  client: Client,
  signal: AbortSignal,
  server: AllowedServer,
  exact: unknown,
  token: string,
  prefix: string,
) {
  const seen = new Set<string>();
  const enabled = server.tools;
  const tools: Array<ReturnType<typeof describe>> = [];
  let index: { name: string; enabled: boolean }[] | undefined;
  let remaining = maxResponseBytes - '{"tools":[]}'.length;
  let cursor: string | undefined;
  do {
    signal.throwIfAborted();
    const result: ListToolsResult = await client.request({ method: "tools/list", params: { cursor } }, { signal });
    for (const entry of result.tools) {
      if (exact !== undefined ? entry.name !== exact : !entry.name.startsWith(prefix)) continue;
      const active = enabled.has(entry.name);
      if (!index) {
        const item = describe(entry, active);
        const json = JSON.stringify(item);
        if (json.includes(token)) throw new CloudMcpError("invalid_output");
        remaining -= Buffer.byteLength(json) + (tools.length ? 1 : 0);
        if (remaining >= 0) {
          tools.push(item);
          if (exact !== undefined) return { tools };
          continue;
        }
        if (exact !== undefined) throw new CloudMcpError("invalid_output");
        index = tools.map(({ name, enabled: flag }) => ({ name, enabled: flag }));
        tools.length = 0;
      }
      index.push({ name: entry.name, enabled: active });
    }
    cursor = result.nextCursor;
    if (cursor !== undefined) {
      if (!cursor || cursor.length > maxCursorLength || seen.has(cursor)) throw new CloudMcpError("protocol");
      seen.add(cursor);
    }
  } while (cursor !== undefined);
  if (!index) return { tools };
  const summary = { tools: index, schemasOmitted: true };
  const json = JSON.stringify(summary);
  if (json.includes(token)) throw new CloudMcpError("invalid_output");
  if (Buffer.byteLength(json) <= maxResponseBytes) return summary;
  let common = index[0]!.name;
  for (const { name } of index) {
    let end = prefix.length;
    while (end < common.length && common[end] === name[end]) end++;
    common = common.slice(0, end);
    if (end === prefix.length) break;
  }
  const prefixes = new Set<string>();
  const matches = [];
  for (const item of index) {
    if (item.name === common) matches.push(item);
    else prefixes.add(item.name.slice(0, common.length + 1));
  }
  const groups = { tools: matches, schemasOmitted: true, prefixes: [...prefixes].sort() };
  checkOutput(groups, token);
  return groups;
}

function describe({ name, title, description, inputSchema, outputSchema, annotations }: Tool, enabled: boolean) {
  return { name, title, description, inputSchema, outputSchema, annotations, enabled };
}

export const handlers: ProviderActionHandlers<"google_cloud_mcp", ProviderRuntimeHandler<CloudContext>> = {
  async list_servers(input, { servers }) {
    const query = optionalString(input.query)?.toLowerCase();
    const matches = query
      ? servers.filter(
          (entry) => entry.title.toLowerCase().includes(query) || entry.server.toLowerCase().includes(query),
        )
      : servers;
    const offset = continuationIndex(input.cursor, matches.length, pageSize);
    return {
      servers: matches.slice(offset, offset + pageSize).map(({ server, title, documentation, tools }) => ({
        server,
        title,
        documentation,
        enabledToolCount: tools.size,
      })),
      nextCursor: offset + pageSize < matches.length ? String(offset + pageSize) : undefined,
    };
  },
  async list_tools(input, context) {
    const server = configuredServer(context, input.server);
    if (input.cursor !== undefined)
      throw providerInputError("Tool discovery now follows cursors internally. Omit cursor.");
    if (input.tool !== undefined) requiredRawString(input.tool, "tool", providerInputError);
    const prefix = input.prefix === undefined ? "" : requiredRawString(input.prefix, "prefix", providerInputError);
    if (prefix && input.tool !== undefined) throw providerInputError("Choose either tool or prefix.");
    return withServer({ context, server, method: "tools/list" }, (client, signal) =>
      discover(client, signal, server, input.tool, context.accessToken, prefix),
    );
  },
  async call_tool(input, context) {
    const server = configuredServer(context, input.server);
    const name = requiredRawString(input.tool, "tool", providerInputError);
    if (!server.tools.has(name)) throw providerInputError("This tool is not enabled for this server.");
    const args = requiredRecord(input.arguments, "arguments", providerInputError);
    return withServer({ context, server, method: "tools/call" }, async (client, signal) => {
      const result = await client.request(
        { method: "tools/call", params: { name, arguments: args } },
        { signal, allowInputRequired: true },
      );
      if (isInputRequiredResult(result)) throw new CloudMcpError("input_required");
      if (result.isError) throw CloudMcpError.tool(result);
      return { content: result.content, structuredContent: result.structuredContent };
    });
  },
};

interface ServerRequest {
  context: CloudContext;
  server: AllowedServer;
  method: "tools/list" | "tools/call";
}

function pinnedTransport(context: CloudContext, server: AllowedServer, signal: AbortSignal): ProviderFetch {
  return async (url, init) => {
    if (String(url) !== server.endpoint) throw new CloudMcpError("protocol");
    if (init?.method !== "POST") return new Response(null, { status: 405 });
    signal.throwIfAborted();
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${context.accessToken}`);
    if (server.quotaProject) headers.set("x-goog-user-project", server.quotaProject);
    const response = await context.fetcher(server.endpoint, {
      ...init,
      headers,
      redirect: "manual",
      signal: init.signal ? AbortSignal.any([signal, init.signal]) : signal,
    });
    if (!response.ok) {
      const body = await readProviderErrorBody(response, "Google Cloud MCP", signal);
      throw CloudMcpError.http(response.status, body);
    }
    return response;
  };
}

function withServer(
  { context, server, method }: ServerRequest,
  run: (client: Client, signal: AbortSignal) => Promise<object>,
): Promise<object> {
  return runProviderRequest({ signal: context.signal, label: "Google Cloud MCP" }, async (signal) => {
    let phase = "initialization";
    try {
      signal.throwIfAborted();
      const output = await withMcpToolClient(
        {
          service: "google_cloud_mcp",
          endpoint: server.endpoint,
          redirect: "manual",
          maxResponseBytes,
          maxSessionBytes: discoveryBudget,
          protocolError: CloudMcpError.protocol,
          signal,
          fetcher: pinnedTransport(context, server, signal),
        },
        (client) => {
          phase = method;
          return run(client, signal);
        },
      );
      if (method === "tools/call") checkOutput(output, context.accessToken);
      return output;
    } catch (error) {
      const status = signal.aborted ? 504 : error instanceof ProviderRequestError ? error.status : 502;
      const failure =
        !signal.aborted && error instanceof CloudMcpError
          ? error
          : new CloudMcpError(
              status === 504
                ? "interrupted"
                : error instanceof McpResponseLimitError
                  ? "invalid_output"
                  : "request_failed",
            );
      const hint = method === "tools/call" ? " Outcome may be unknown. Do not retry without verifying the result." : "";
      throw new ProviderRequestError(
        status === 401 || status === 403 || status === 504 ? status : 502,
        `Google Cloud MCP ${phase}: ${failure.message}${hint}`,
        { category: failure.category },
      );
    }
  });
}

function checkOutput(output: object, token: string) {
  const json = JSON.stringify(output);
  if (json.includes(token) || Buffer.byteLength(json) > maxResponseBytes) throw new CloudMcpError("invalid_output");
}
