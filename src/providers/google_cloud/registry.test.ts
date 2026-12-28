import { expect, it } from "vitest";
import { allowsRepository, approvedRedirect, parseArtifactPath } from "./registry.ts";
const npm = "/us-central1-npm.pkg.dev/cloud-lab-1234/private";
const py = "/us-central1-python.pkg.dev/cloud-lab-1234/private";
const repo = "https:/" + npm;
const target = "/artifacts-downloads/namespaces/cloud-lab-1234/repositories/private/downloads/opaque_123-4";
it.each([
  [npm + "/@bound%2Ftool", "metadata"],
  [npm + "/@bound%2ftool", "metadata"],
  [npm + "/tool", "metadata"],
  [npm + "/tool/-/tool-1.0.0.tgz", "tgz"],
  [npm + "/@bound/tool/-/tool-1.0.0.tgz", "tgz"],
  [npm + "/@bound/tool/-/@bound/tool-1.0.0.tgz", "tgz"],
  [py + "/tool-lib/tool_lib-1.2.3-py3-none-any.whl", "wheel"],
  [py + "/other/Other-1.0.0-py3-none-any.whl", "wheel"],
  [py + "/simple/tool-lib/", "simple"],
  [py + "/files/tool_lib-1.2.3-py3-none-any.whl", "wheel"],
])("accepts only a classified route: %s", (path, kind) => {
  const hit = parseArtifactPath(path);
  expect(hit?.kind).toBe(kind);
  expect(hit?.origin + String(hit?.path)).toBe("https:/" + path);
});
it.each([
  npm + "/../other",
  npm + "/tool?q=x",
  npm + "/@bound%252ftool",
  npm + "/@bound%2f..",
  npm + "/@bound%2Ftool/other",
  npm + "/tool/-/other-1.tgz",
  npm.replace(".dev/", ".dev.invalid/") + "/tool",
  py + "/files/../other.whl",
  npm + "/@bound/tool/-/@other/tool-1.tgz",
  npm + "/@bound/tool/-/@bound/other-1.tgz",
  npm + "/tool/-/@bound/tool-1.tgz",
  py + "/other/tool_lib-1.0-py3-none-any.whl",
  py + "/tool-lib/tool_lib-1.0.whl?query",
  py + "/tool-lib/other/tool_lib-1.0.whl",
  py + "/tool-lib/tool_lib-1.0.tar.gz",
  py + "/simple/tool/extra/",
  py + "/simple/../",
  py + "/simple/Tool.Lib/",
  py + "/files/%2Fother.whl",
  py + "/files/other.tar.gz",
  py + "/simple/tool/#hash",
  npm + "/tool\n",
])("rejects malformed or unsupported route %s", (path) => expect(parseArtifactPath(path)).toBeUndefined());
it.each([
  "/tool/-/tool-1.0.0-RC.1.tgz",
  "/tool/-/tool-1.0.0-rc+BUILD.tgz",
  "/@bound/tool/-/tool-2.3.4-rc.Alpha-2+rev.3.tgz",
])("accepts mixed-case tarball versions and preserves the exact path %s", (resource) => {
  const path = npm + resource;
  expect(parseArtifactPath(path)).toMatchObject({
    kind: "tgz",
    repository: repo,
    path: path.slice(path.indexOf("/", 1)),
  });
});

it.each(["/tool/-/tool-latest.tgz", "/@bound/tool/-/tool-1.0.0-beta.2.tgz"])(
  "preserves the existing lowercase tarball form %s",
  (resource) => {
    expect(parseArtifactPath(npm + resource)?.kind).toBe("tgz");
  },
);

it.each([
  "/Tool",
  "/@Bound%2Ftool",
  "/Tool/-/Tool-1.0.0-RC.1.tgz",
  "/@Bound/tool/-/tool-1.0.0-RC.1.tgz",
  "/tool/-/Tool-1.0.0-RC.1.tgz",
  "/tool/-/tool-.tgz",
  "/tool/-/other-1.0.0-RC.1.tgz",
  "/tool/-/tool-1.0.0-RC.1.TGZ",
  "/tool/-/tool-1.0.0-RC.1.tgz?query",
  "/tool/-/tool-1.0.0-RC%2F1.tgz",
  "/tool/-/tool-1.0.0-RC.1.tgz/extra",
])("keeps the exact npm package and tarball path %s", (resource) => {
  expect(parseArtifactPath(npm + resource)).toBeUndefined();
});

it("requires exact roots and denies the entire list on malformed config", () => {
  const allow = (garRepositories: string) => allowsRepository({ oauthClientExtra: { garRepositories } }, repo);
  expect(allow(repo + "\nhttps:/" + py)).toBe(true);
  for (const bad of [
    "",
    repo + "-alt",
    repo + "/",
    repo + "\n*",
    "http:/" + npm,
    repo + "?key=x",
    repo + "\nhttps://other.invalid/a/b",
  ])
    expect(allow(bad)).toBe(false);
});
it("accepts a single download object only in this repository", () => {
  const origin = "https://us-central1-npm.pkg.dev";
  for (const value of [target, origin + target]) expect(approvedRedirect(repo, value)).toBe(origin + target);
  for (const value of [
    target + "/next",
    target + "?q=x",
    target + "#x",
    target.replace("private", "private-alt"),
    target.replace("cloud-lab-1234", "cloud-lab-5678"),
    target.replace("opaque_123-4", ".."),
    "https://other.invalid" + target,
    "//other.invalid" + target,
  ])
    expect(approvedRedirect(repo, value)).toBeUndefined();
});
