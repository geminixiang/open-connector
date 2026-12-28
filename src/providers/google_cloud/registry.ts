import type { ProviderDownloadRequest } from "../../core/types.ts";
interface Artifact {
  origin: string;
  repository: string;
  path: string;
  kind: "metadata" | "simple" | "wheel" | "tgz";
}
const repositoryRoot =
  /^https:\/\/([a-z][a-z0-9-]{0,39})-(npm|python)\.pkg\.dev\/([a-z][a-z0-9-]{4,28}[a-z0-9])\/([a-z][a-z0-9-]{0,61}[a-z0-9]|[a-z])$/;
function classify(format: string, resource: string): Artifact["kind"] | undefined {
  if (format === "python") {
    if (/^simple\/[a-z0-9]+(?:-[a-z0-9]+)*\/$/.test(resource)) return "simple";
    if (/^files\/[A-Za-z0-9][a-zA-Z0-9_.+-]*\.whl$/.test(resource)) return "wheel";
    const wheel = /^([a-z0-9]+(?:-[a-z0-9]+)*)\/([A-Za-z0-9][A-Za-z0-9_.]*)-[A-Za-z0-9._+-]+\.whl$/.exec(resource);
    if (wheel && wheel[2].toLowerCase().replace(/[._]+/g, "-") === wheel[1]) return "wheel";
    return;
  }
  if (/^(?:@[a-z0-9][a-z0-9._-]*%2[fF])?[a-z0-9][a-z0-9._-]*$/.test(resource)) return "metadata";
  if (/^(@[a-z0-9][a-z0-9._-]*\/)?([a-z0-9][a-z0-9._-]*)\/-\/(?:\1)?\2-[A-Za-z0-9._+-]+\.tgz$/.test(resource))
    return "tgz";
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
function repositoryRoots(value: string | undefined): RegExpExecArray[] {
  const roots: RegExpExecArray[] = [];
  for (const line of value?.split(/\r?\n/) ?? []) {
    const entry = line.trim();
    if (!entry) continue;
    const root = repositoryRoot.exec(entry);
    if (!root) return [];
    roots.push(root);
  }
  return roots;
}
export function allowsRepository(
  request: Pick<ProviderDownloadRequest, "oauthClientExtra">,
  repository: string,
): boolean {
  return repositoryRoots(request.oauthClientExtra?.garRepositories).some(([entry]) => entry === repository);
}

/** Only configured roots can supply an upstream resource name and its expected formats. */
export function repositoryFormats(path: string, roots: string | undefined): string[] {
  return repositoryRoots(roots)
    .filter(
      ([, location, , project, repository]) =>
        path === `/projects/${project}/locations/${location}/repositories/${repository}`,
    )
    .map(([, , format]) => format.toUpperCase());
}
export function approvedRedirect(repository: string, location: string): string | undefined {
  const root = repositoryRoot.exec(repository);
  if (!root) return;
  const origin = `https://${root[1]}-${root[2]}.pkg.dev`;
  const prefix = `/artifacts-downloads/namespaces/${root[3]}/repositories/${root[4]}/downloads/`;
  const path = location.startsWith(origin) ? location.slice(origin.length) : location;
  if (!path.startsWith(prefix) || !/^[a-zA-Z0-9_-]{1,256}$/.test(path.slice(prefix.length))) return;
  return origin + path;
}
