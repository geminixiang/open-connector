import type { ProviderExecutors, ProviderProxyExecutor } from "../../core/types.ts";

import { defineProviderProxy } from "../provider-proxy.ts";
import { prepareDownload } from "./download.ts";
export { credentialValidators, oauth } from "./oauth.ts";
export const executors: ProviderExecutors = {};
export const proxy: ProviderProxyExecutor = defineProviderProxy({
  service: "google_cloud",
  auth: { type: "none" },
  baseUrl: "https://artifactregistry.googleapis.com",
  allowedEndpoint: () => false,
  prepareDownload,
});
