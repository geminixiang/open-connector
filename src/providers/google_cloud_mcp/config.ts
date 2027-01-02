import { resolveCloudMcpServer } from "./servers.ts";

export interface AllowedServer {
  server: string;
  title: string;
  documentation: string;
  endpoint: string;
  tools: Set<string>;
  quotaProject?: string;
}

export function parseCloudMcpPolicy(
  config: Readonly<Record<string, unknown>>,
  invalid: (message: string) => Error,
): AllowedServer[] {
  const { mcpTools, quotaProject: project } = config;
  if (project !== undefined && typeof project !== "string") throw invalid("quotaProject must be text.");
  if (mcpTools !== undefined && typeof mcpTools !== "string") throw invalid("mcpTools must be text.");
  const quotaProject = project?.trim() || undefined;
  if (quotaProject && !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(quotaProject))
    throw invalid("Invalid Google Cloud MCP quota project.");
  const result = new Map<string, AllowedServer>();
  let lineNumber = 0;
  for (const line of (mcpTools ?? "").split("\n")) {
    lineNumber++;
    const text = line.trim();
    if (!text) continue;
    const split = text.search(/\s/);
    const key = split < 0 ? text : text.slice(0, split);
    const tool = split < 0 ? undefined : text.slice(split).trimStart();
    const current = result.get(key);
    const entry = current ?? resolveCloudMcpServer(key);
    if (!entry || (tool && !/^[a-zA-Z0-9_.-]{1,128}$/.test(tool)))
      throw invalid(
        `Invalid Google Cloud MCP server or tool at line ${lineNumber}. Use one exact server key and an optional tool name.`,
      );
    const item = current ?? { ...entry, quotaProject, tools: new Set<string>() };
    if (tool) item.tools.add(tool);
    if (!current) result.set(key, item);
  }
  return [...result.values()];
}
