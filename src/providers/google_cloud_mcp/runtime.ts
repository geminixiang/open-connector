import type { OAuthProviderContext, ProviderActionHandlers, ProviderRuntimeHandler } from "../provider-executors.ts";
import type { ProviderFetch } from "../provider-runtime.ts";
import type { AllowedServer } from "./policy.ts";
import type { Client, ListToolsResult } from "@modelcontextprotocol/client";

import { isInputRequiredResult } from "@modelcontextprotocol/client";
import { optionalString, requiredRawString, requiredRecord } from "../../core/cast.ts";
import { withMcpToolClient } from "../mcp-tools.ts";
import {
  providerInputError,
  ProviderRequestError,
  providerResponseError,
  runProviderRequest,
} from "../provider-runtime.ts";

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

async function readToolPage(client: Client, signal: AbortSignal, pageIndex: number): Promise<ListToolsResult> {
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page <= pageIndex; page++) {
    signal.throwIfAborted();
    const result: ListToolsResult = await client.request({ method: "tools/list", params: { cursor } }, { signal });
    const next = result.nextCursor;
    if (next !== undefined && (!next || seen.has(next) || next.length > maxCursorLength))
      throw providerResponseError("Invalid tool page cursor.");
    if (page === pageIndex) return result;
    if (!next) break;
    seen.add(next);
    cursor = next;
  }
  throw providerResponseError("Requested tool page is no longer available.");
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
        enabledToolCount: tools.length,
      })),
      nextCursor: offset + pageSize < matches.length ? String(offset + pageSize) : undefined,
    };
  },
  async list_tools(input, context) {
    const server = configuredServer(context, input.server);
    const pageIndex = continuationIndex(input.cursor, Number.MAX_SAFE_INTEGER);
    return withServer({ context, server, method: "tools/list" }, async (client, signal) => {
      const { tools, nextCursor } = await readToolPage(client, signal, pageIndex);
      return {
        tools: tools.map(({ name, title, description, inputSchema, outputSchema, annotations }) => ({
          name,
          title,
          description,
          inputSchema,
          outputSchema,
          annotations,
          enabled: server.tools.includes(name),
        })),
        nextCursor: nextCursor !== undefined ? String(pageIndex + 1) : undefined,
      };
    });
  },
  async call_tool(input, context) {
    const server = configuredServer(context, input.server);
    const name = requiredRawString(input.tool, "tool", providerInputError);
    if (!server.tools.includes(name)) throw providerInputError("This tool is not enabled for this server.");
    const args = requiredRecord(input.arguments, "arguments", providerInputError);
    return withServer({ context, server, method: "tools/call" }, async (client, signal) => {
      const result = await client.request(
        { method: "tools/call", params: { name, arguments: args } },
        { signal, allowInputRequired: true },
      );
      if (isInputRequiredResult(result) || result.isError) throw providerResponseError("The tool reported an error.");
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
    if (String(url) !== server.endpoint) throw providerResponseError("Unexpected MCP destination.");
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
      void response.body?.cancel().catch(() => undefined);
      throw new ProviderRequestError(response.status, "Google Cloud MCP request rejected.");
    }
    return response;
  };
}

function withServer(
  { context, server, method }: ServerRequest,
  run: (client: Client, signal: AbortSignal) => Promise<object>,
): Promise<object> {
  return runProviderRequest({ signal: context.signal, label: "Google Cloud MCP" }, async (signal) => {
    try {
      signal.throwIfAborted();
      const output = await withMcpToolClient(
        {
          service: "google_cloud_mcp",
          endpoint: server.endpoint,
          redirect: "manual",
          maxResponseBytes,
          maxSessionBytes: discoveryBudget,
          signal,
          fetcher: pinnedTransport(context, server, signal),
        },
        (client) => run(client, signal),
      );
      const json = JSON.stringify(output);
      if (json.includes(context.accessToken) || new TextEncoder().encode(json).byteLength > maxResponseBytes)
        throw providerResponseError("Invalid Google Cloud MCP output.");
      return output;
    } catch (error) {
      const status = signal.aborted ? 504 : error instanceof ProviderRequestError ? error.status : 502;
      const hint = method === "tools/call" ? " Outcome may be unknown. Do not retry without verifying the result." : "";
      if (status === 401)
        throw new ProviderRequestError(401, `Google rejected the access token. Check the connection.${hint}`);
      if (status === 403)
        throw new ProviderRequestError(
          403,
          `Google denied access. Check the cloud-platform OAuth scope, IAM and API enablement.${hint}`,
        );
      if (status === 429) throw providerResponseError(`Google Cloud MCP quota or rate limit reached.${hint}`);
      if (status === 504) throw new ProviderRequestError(504, `Google Cloud MCP request interrupted.${hint}`);
      throw providerResponseError(`Google Cloud MCP request failed.${hint}`);
    }
  });
}
