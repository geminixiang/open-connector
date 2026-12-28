import type { ProviderExecutors, ProviderProxyExecutor } from "../../core/types.ts";

import { defineProviderProxy } from "../provider-proxy.ts";
import { prepareDownload } from "./download.ts";
import { registryOrigin } from "./endpoints.ts";
import { prepareRead } from "./read.ts";
export { credentialValidators, oauth } from "./oauth.ts";
export const executors: ProviderExecutors = {};
export const proxy: ProviderProxyExecutor = defineProviderProxy({
  service: "google_cloud",
  auth: { type: "none" },
  baseUrl: registryOrigin,
  allowedEndpoint: () => false,
  prepareDownload,
  prepareRead,
});
