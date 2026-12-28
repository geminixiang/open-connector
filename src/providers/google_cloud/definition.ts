import type { ProviderDefinition } from "../../core/types.ts";

import { googleCloudTokenUrl } from "./endpoints.ts";

const identityScopes = ["openid", "email"];

export const provider: ProviderDefinition = {
  service: "google_cloud",
  displayName: "Google Cloud",
  description:
    "Read repository metadata and artifacts from Google Artifact Registry with a personal Google Cloud connection.",
  categories: ["Developer Tools"],
  homepageUrl: "https://cloud.google.com/artifact-registry",
  authTypes: ["oauth2"],
  auth: [
    {
      type: "oauth2",
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: googleCloudTokenUrl,
      revocationUrl: "https://oauth2.googleapis.com/revoke",
      tokenEndpointAuthMethod: "client_secret_post",
      authorizationParams: { access_type: "offline", prompt: "consent" },
      clientConfigFields: [
        {
          key: "garRepositories",
          label: "Allowed Artifact Registry repositories",
          inputType: "textarea",
          required: false,
          secret: false,
          description: "One exact HTTPS repository root per line, with no trailing slash. Empty disables downloads.",
        },
        {
          key: "garReadRepositories",
          label: "Allowed Artifact Registry repository metadata reads",
          inputType: "textarea",
          required: false,
          secret: false,
          description:
            "One exact HTTPS repository root per line, with no trailing slash. Empty disables repository reads. Does not grant downloads.",
        },
      ],
      requiredScopes: identityScopes,
      scopes: [...identityScopes, "https://www.googleapis.com/auth/cloud-platform.read-only"],
    },
  ],
  actions: [],
};
