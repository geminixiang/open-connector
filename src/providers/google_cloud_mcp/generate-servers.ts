import { readFile } from "node:fs/promises";
import { format } from "oxfmt";

interface Product {
  title: string;
  documentation: string;
  hosts: string[];
  paths: string[];
}

interface RegionalTemplate {
  service: string;
  title: string;
  documentation: string;
}

interface CloudCatalog {
  products: Product[];
  regionalTemplates: RegionalTemplate[];
}

interface Endpoint {
  title: string;
  documentation: string;
  host: string;
  path: string;
}

const endpointPattern =
  /^https:\/\/([a-z][a-z0-9-]*(?:\.[a-z0-9-]+\.rep)?\.googleapis\.com)(\/mcp(?:\/[a-z0-9_-]+)?|\/storage\/mcp)$/;
const templatePattern = /^https:\/\/([a-z][a-z0-9-]*)\.<var\b[^>]*>REGION<\/var>\.rep\.googleapis\.com\/mcp$/;

function reference(cell: string, host: string): string {
  const links = Array.from(cell.matchAll(/<a href="([^"]+)"/g), (match) => match[1]);
  const link = host === "memorystore.googleapis.com" ? links.find((href) => href.includes("/valkey/")) : links[0];
  if (!link || !/^(?:https:\/\/(?:firebase\.google\.com|docs\.cloud\.google\.com))?(?:\/[\w-]+)+$/.test(link)) {
    throw new Error(`Unexpected MCP reference for ${host}`);
  }
  return new URL(link, "https://docs.cloud.google.com").href;
}

export function parseCloudProducts(html: string): CloudCatalog {
  const sections = html.split(/<h2\b[^>]* id="google-cloud-mcp-servers"[^>]*>/);
  const section = sections[1]?.split(/<h2\b/)[0];
  const body = section?.match(/<tbody\b[^>]*>(.*?)<\/tbody>/s)?.[1];
  if (sections.length !== 2 || !body || section?.match(/<table\b/g)?.length !== 1) {
    throw new Error("Expected the Google Cloud MCP servers table");
  }
  const endpoints = new Map<string, Endpoint>();
  const regionalTemplates: RegionalTemplate[] = [];
  const rows = body.trim().split(/<\/tr>\s*/);
  if (rows.pop() !== "") throw new Error("Incomplete Google Cloud MCP table");
  for (const row of rows) {
    const cells = Array.from(row.matchAll(/<td>(.*?)<\/td>/gs), (match) => match[1].trim());
    const [title, urls, docs] = cells;
    if (!row.startsWith("<tr>") || cells.length < 3 || cells.length > 4 || !/^[\w @()/.-]+$/.test(title)) {
      throw new Error("Unexpected Cloud product row");
    }
    const codes = Array.from(urls.matchAll(/<code\b[^>]*>(.*?)<\/code>/gs), (match) => match[1]);
    if (!codes.length || codes.length !== urls.match(/https?:\/\//g)?.length) {
      throw new Error(`Missing endpoint for ${title}`);
    }
    for (const url of codes) {
      const service = templatePattern.exec(url)?.[1];
      if (service) {
        if (regionalTemplates.some((template) => template.service === service)) {
          throw new Error(`Duplicate regional template for ${service}`);
        }
        regionalTemplates.push({ service, title, documentation: reference(docs, service) });
        continue;
      }
      const match = endpointPattern.exec(url);
      if (!match || (match[2] === "/storage/mcp" && match[1] !== "storage.googleapis.com")) {
        throw new Error(`Unexpected endpoint for ${title}`);
      }
      const [, host, path] = match;
      const prior = endpoints.get(url);
      if (prior) prior.title += ` / ${title}`;
      else endpoints.set(url, { title, documentation: reference(docs, host), host, path });
    }
  }
  if (!endpoints.size) throw new Error("No concrete Google Cloud MCP endpoints");
  const hosts = Map.groupBy(endpoints.values(), ({ host }) => host);
  const groups = new Map<string, Product>();
  for (const [host, entries] of hosts) {
    const { title, documentation } = entries[0];
    if (entries.some((entry) => entry.title !== title || entry.documentation !== documentation)) {
      throw new Error(`Different products share ${host}; review before updating`);
    }
    const paths = entries.map(({ path }) => path).sort();
    const key = JSON.stringify([title, documentation, paths]);
    const product = groups.get(key);
    if (product) product.hosts.push(host);
    else groups.set(key, { title, documentation, hosts: [host], paths });
  }
  return { products: [...groups.values()], regionalTemplates };
}

if (import.meta.main) {
  if (process.argv.length !== 3) {
    throw new Error("Usage: node generate-servers.ts supported-products.html > candidate.ts");
  }
  const { products, regionalTemplates } = parseCloudProducts(await readFile(process.argv[2], "utf8"));
  const source = `interface GoogleCloudMcpServer {
    server: string;
    title: string;
    endpoint: string;
    documentation: string;
  }

  const products = ${JSON.stringify(products)};

  export const googleCloudMcpServers: readonly GoogleCloudMcpServer[] = products.flatMap(({title, documentation, hosts, paths}) =>
    hosts.flatMap((host) => paths.map((path) => ({
        server: path === "/mcp" ? host : host + path,
        title,
        endpoint: "https://" + host + path,
        documentation,
      }))),
  );

  const regionalTemplates = ${JSON.stringify(regionalTemplates)};

  const byServer = new Map(googleCloudMcpServers.map((entry)=>[entry.server,entry]));

export function resolveCloudMcpServer(key: string): GoogleCloudMcpServer | undefined {
    const concrete = byServer.get(key);
    if (concrete) return concrete;
    const [service, region] = key.split(".", 2);
    if (!region || region.length > 63 || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(region)) return undefined;
    const template = regionalTemplates.find((entry) => entry.service === service);
    if (!template) return undefined;
    const server = template.service + "." + region + ".rep.googleapis.com";
    if (server !== key) return undefined;
    return {server, title: template.title, endpoint: "https://" + server + "/mcp", documentation: template.documentation};
  }`;
  const result = await format("servers.ts", source, { printWidth: 120, trailingComma: "all" });
  if (result.errors.length) throw new Error(result.errors[0].message);
  process.stdout.write(result.code);
}
