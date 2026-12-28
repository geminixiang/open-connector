import type { ProviderDownloadRequest } from "../../core/types.ts";
interface Artifact {
  origin: string;
  repository: string;
  path: string;
  kind: "metadata" | "simple" | "wheel" | "tgz";
}
const repositoryRoot =
  /^https:\/\/([a-z][a-z0-9-]{0,39}-(npm|python)\.pkg\.dev)\/([a-z][a-z0-9-]{4,28}[a-z0-9])\/([a-z][a-z0-9-]{0,61}[a-z0-9]|[a-z])$/;
function classify(format: string, resource: string): Artifact["kind"] | undefined {
  if (format === "python") {
    if (/^simple\/[a-z0-9]+(?:-[a-z0-9]+)*\/$/.test(resource)) return "simple";
    if (/^files\/[A-Za-z0-9][a-zA-Z0-9_.+-]*\.whl$/.test(resource)) return "wheel";
    return;
  }
  if (/^(?:@[a-z0-9][a-z0-9._-]*%2[fF])?[a-z0-9][a-z0-9._-]*$/.test(resource)) return "metadata";
  const match = /^(?:@[a-z0-9][a-z0-9._-]*\/)?([a-z0-9][a-z0-9._-]*)\/-\/([a-z0-9][a-z0-9._+-]*\.tgz)$/.exec(resource);
  return match && match[2]!.startsWith(match[1] + "-") ? "tgz" : undefined;
}
export function parseArtifactPath(path: string): Artifact | undefined {
  if (path.length > 2048 || !path.startsWith("/")) return;
  const [, host, project, repo, ...parts] = path.split("/");
  if (!host || !project || !repo) return;
  const origin = "https://" + host;
  const repository = `${origin}/${project}/${repo}`;
  const match = repositoryRoot.exec(repository);
  if (!match) return;
  const kind = classify(match[2]!, parts.join("/"));
  if (!kind) return;
  return { origin, repository, path: path.slice(host.length + 1), kind };
}
export function allowsRepository(
  request: Pick<ProviderDownloadRequest, "oauthClientExtra">,
  repository: string,
): boolean {
  const entries = request.oauthClientExtra?.garRepositories
    ?.split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return !!entries && entries.includes(repository) && entries.every((entry) => repositoryRoot.test(entry));
}
export function approvedRedirect(repository: string, location: string): string | undefined {
  const root = repositoryRoot.exec(repository);
  if (!root || root[2] !== "npm") return;
  const origin = "https://" + root[1];
  const prefix = `/artifacts-downloads/namespaces/${root[3]}/repositories/${root[4]}/downloads/`;
  const path = location.startsWith(origin) ? location.slice(origin.length) : location;
  if (!path.startsWith(prefix) || !/^[a-zA-Z0-9_-]{1,256}$/.test(path.slice(prefix.length))) return;
  return origin + path;
}
