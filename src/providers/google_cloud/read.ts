import type { ProviderProxyExecutor } from "../../core/types.ts";

import { optionalRecord, optionalRawString } from "../../core/cast.ts";
import { readBoundedResponseBytes } from "../../core/request.ts";
import { verifiedCloudAccount } from "../../oauth/verified-account.ts";
import { providerFetch, ProviderRequestError, providerResponseError, runProviderRequest } from "../provider-runtime.ts";
import { registryOrigin } from "./endpoints.ts";
import { repositoryFormats } from "./registry.ts";

export const prepareRead: NonNullable<ProviderProxyExecutor["prepareRead"]> = (request) => {
  const { method, path, headers, oauthClientId, oauthClientExtra, expectedAccount } = request;
  if (method !== "GET" || request.body || headers.has("range")) return 400;
  const formats = repositoryFormats(path, oauthClientExtra?.garReadRepositories);
  if (!expectedAccount || !oauthClientId || !formats.length) return 403;
  const name = path.slice(1);
  return {
    async send(context) {
      const credential = await context.getCredential("google_cloud");
      if (
        credential?.authType !== "oauth2" ||
        !credential.accessToken?.trim() ||
        credential.metadata.oauthClientId !== oauthClientId ||
        verifiedCloudAccount(credential.profile.accountId, credential.verifiedAccount)?.subject !== expectedAccount
      )
        throw new ProviderRequestError(403, "Verified Google Cloud connection required.");
      return runProviderRequest(
        { label: "Artifact Registry", signal: context.signal ?? request.signal },
        async (signal) => {
          signal.throwIfAborted();
          const response = await providerFetch(`${registryOrigin}/v1/${name}`, {
            method,
            signal,
            redirect: "manual",
            headers: {
              "authorization": `Bearer ${credential.accessToken}`,
              "accept": "application/json",
              "accept-encoding": "identity",
            },
          });
          const { status, headers } = response;
          const type = headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
          const length = headers.get("content-length");
          if (
            status !== 200 ||
            type !== "application/json" ||
            headers.has("content-encoding") ||
            headers.has("content-range") ||
            (length !== null && !/^\d+$/.test(length))
          ) {
            void response.body?.cancel().catch(() => undefined);
            throw new ProviderRequestError(status >= 400 ? status : 502, "Repository read failed.");
          }
          const bytes = await readBoundedResponseBytes(response, {
            maxBytes: 64 * 1024,
            fieldName: "Repository",
            createError: providerResponseError,
            signal,
          });
          if (length !== null && bytes.byteLength !== Number(length))
            throw providerResponseError("Incomplete repository response.");
          const data = optionalRecord(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
          const format = optionalRawString(data?.format);
          if (data?.name !== name || !format || !formats.includes(format))
            throw providerResponseError("Unexpected repository.");
          return { name, format };
        },
      );
    },
  };
};
