import { cloudOAuth } from "../google_cloud/oauth.ts";
export { credentialValidators } from "../google_cloud/oauth.ts";
export const oauth: ReturnType<typeof cloudOAuth> = cloudOAuth("google_cloud_mcp");
