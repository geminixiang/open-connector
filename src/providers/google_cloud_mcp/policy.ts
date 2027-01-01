import type { ExecutionContext, OAuthCredential } from "../../core/types.ts";

import { verifiedCloudAccount } from "../../oauth/verified-account.ts";
import { ProviderRequestError } from "../provider-runtime.ts";
import { resolveCloudMcpServer } from "./servers.ts";

export interface AllowedServer {
  server: string;
  title: string;
  documentation: string;
  endpoint: string;
  tools: string[];
  quotaProject?: string;
}

export function allowedServers(context: ExecutionContext, credential: OAuthCredential): readonly AllowedServer[] {
  const client = context.oauthClient;
  if (
    !client?.clientId ||
    credential.metadata.oauthClientId !== client.clientId ||
    credential.metadata.providerAccountVerified !== true ||
    !verifiedCloudAccount(credential.profile.accountId, credential.verifiedAccount)
  )
    throw new ProviderRequestError(403, "A verified Google Cloud MCP account and its original client are required.");
  const quotaProject = client.extra.quotaProject?.trim() || undefined;
  if (quotaProject && !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(quotaProject))
    throw new ProviderRequestError(403, "Invalid Google Cloud MCP quota project.");
  const result = new Map<string, AllowedServer>();
  for (const line of (client.extra.mcpTools ?? "").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [key, tool, extra] = line.trim().split(/\s+/);
    const entry = resolveCloudMcpServer(key!);
    if (!entry || extra || (tool && !/^[a-zA-Z0-9_.-]{1,128}$/.test(tool)))
      throw new ProviderRequestError(403, "Invalid Google Cloud MCP server or tool in operator configuration.");
    const item = result.get(entry.server) ?? { ...entry, quotaProject, tools: [] as string[] };
    if (tool && !item.tools.includes(tool)) item.tools.push(tool);
    result.set(entry.server, item);
  }
  return [...result.values()];
}
