import { expect, test } from "vitest";
import { parseCloudProducts } from "./generate-servers.ts";
import { googleCloudMcpServers, resolveCloudMcpServer } from "./servers.ts";

function row(title: string, ...urls: string[]) {
  return `<tr><td>${title}</td><td>${urls.map((url) => `<code>${url}</code>`).join("")}</td>
    <td><a href="/example/reference/mcp">Reference</a></td></tr>`;
}

function page(rows: string) {
  return `<h2 id="google-cloud-mcp-servers">Google Cloud MCP servers</h2>
    <table><tbody>${rows}</tbody></table>
    <h2 id="google-mcp-servers">Google MCP servers</h2>
    <table><tbody>${row("Other", "https://other.googleapis.com/mcp")}</tbody></table>`;
}

test("only includes concrete Cloud endpoints, without creating unlisted host and path combinations", () => {
  const global = "https://one.googleapis.com/mcp";
  const regional = "https://one.us-central1.rep.googleapis.com/mcp";
  const template = "https://two.<var>REGION</var>.rep.googleapis.com/mcp";
  const html = page(
    row("One", global, regional, `${regional}/generate`) + row("Other name", global) + row("Two", template),
  );
  const { products, regionalTemplates } = parseCloudProducts(html);
  expect(regionalTemplates).toEqual([
    { service: "two", title: "Two", documentation: "https://docs.cloud.google.com/example/reference/mcp" },
  ]);
  expect(products).toEqual([
    {
      title: "One / Other name",
      documentation: "https://docs.cloud.google.com/example/reference/mcp",
      hosts: ["one.googleapis.com"],
      paths: ["/mcp"],
    },
    {
      title: "One",
      documentation: "https://docs.cloud.google.com/example/reference/mcp",
      hosts: ["one.us-central1.rep.googleapis.com"],
      paths: ["/mcp", "/mcp/generate"],
    },
  ]);
});

test.each([
  "http://one.googleapis.com/mcp",
  "https://one.googleapis.com.example.com/mcp",
  "https://a@one.googleapis.com/mcp",
  "https://one.googleapis.com:443/mcp",
  "https://one.googleapis.com/../mcp",
  "https://one.googleapis.com/mcp?foo",
  "https://one.googleapis.com/mcp#foo",
  "https://one.googleapis.com/mcp/%2e",
  "https://one.googleapis.com/other",
])("rejects non-canonical or unsupported endpoints: %s", (url) => {
  expect(() => parseCloudProducts(page(row("One", url)))).toThrow(/endpoint/);
});

test("fails closed on missing Cloud rows or an external reference", () => {
  const html = page(row("One", "https://one.googleapis.com/mcp"));
  expect(() => parseCloudProducts(html.replace("google-cloud-mcp-servers", "missing"))).toThrow();
  expect(() => parseCloudProducts(html.replace("/example/", "//example.com/"))).toThrow();
  expect(() => parseCloudProducts(html.replace("</tr>", ""))).toThrow();
  expect(() => parseCloudProducts(page(""))).toThrow();
});

test("the published server IDs uniquely identify the exact URL, including non-default paths", () => {
  const servers = new Map(googleCloudMcpServers.map((entry) => [entry.server, entry.endpoint]));
  expect(servers.size).toBe(googleCloudMcpServers.length);
  for (const [server, endpoint] of servers) {
    expect(endpoint).toBe(`https://${server}${server.includes("/") ? "" : "/mcp"}`);
    expect(new URL(endpoint).hostname).toMatch(/^[a-z0-9.-]+\.googleapis\.com$/);
  }
  expect(servers.get("storage.googleapis.com/storage/mcp")).toBe("https://storage.googleapis.com/storage/mcp");
  expect(servers.get("dataplex.googleapis.com")).toBe("https://dataplex.googleapis.com/mcp");
  expect(servers.get("dataplex.googleapis.com/mcp/data-products")).toBe(
    "https://dataplex.googleapis.com/mcp/data-products",
  );
  expect(servers.get("aiplatform.us.rep.googleapis.com/mcp/generate")).toBe(
    "https://aiplatform.us.rep.googleapis.com/mcp/generate",
  );
  expect(servers.has("aiplatform.googleapis.com")).toBe(false);
  expect(servers.has("androidmanagement.googleapis.com")).toBe(false);
});

test("admin resolution preserves concrete entries and never adds regional hosts to the static catalog", () => {
  for (const entry of googleCloudMcpServers) expect(resolveCloudMcpServer(entry.server)).toBe(entry);
  const templates = [
    ["alloydb", "AlloyDB for PostgreSQL", "/alloydb/docs/reference/mcp/alloydb/mcp"],
    ["apihub", "Apigee API hub", "/apigee/docs/reference/apis/apihub/mcp"],
    ["chronicle", "Google Security Operations", "/chronicle/docs/reference/mcp"],
    ["composer", "Managed Service for Apache Airflow", "/composer/docs/reference/mcp"],
  ];
  for (const [service, title, reference] of templates) {
    const server = `${service}.us-central1.rep.googleapis.com`;
    expect(resolveCloudMcpServer(server)).toEqual({
      server,
      title,
      endpoint: `https://${server}/mcp`,
      documentation: `https://docs.cloud.google.com${reference}`,
    });
    expect(googleCloudMcpServers.some((entry) => entry.server === server)).toBe(false);
  }
  expect(googleCloudMcpServers).toHaveLength(679);
});

test("rejects noncanonical admin keys, unlisted services and unsafe region substitutions", () => {
  const host = "composer.us-central1.rep.googleapis.com";
  for (const key of [
    `https://${host}`,
    `${host}:443`,
    `${host}/mcp`,
    `${host}/other`,
    `${host}.example.com`,
    `${host}?query`,
    `${host}#fragment`,
    `${host}\n`,
    ` ${host}`,
    `user@${host}`,
    "composer.googleapis.com",
    "alloydb.googleapis.com/mcp",
    "bigquery.us-central1.rep.googleapis.com",
    "storage.googleapis.com",
    "COMPOSER.us-central1.rep.googleapis.com",
  ])
    expect(resolveCloudMcpServer(key)).toBeUndefined();
  for (const region of [
    "",
    "*",
    "REGION",
    "UPPER",
    "us.east1",
    "us@east",
    "us/east",
    "us%2eeast",
    "us_east",
    "\u00e9",
    "-abc",
    "abc-",
    "xn--test",
    "a".repeat(64),
  ]) {
    expect(resolveCloudMcpServer(`composer.${region}.rep.googleapis.com`)).toBeUndefined();
  }
});
