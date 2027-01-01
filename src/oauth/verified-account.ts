import type { VerifiedAccount } from "../core/types.ts";

export function verifiedCloudAccount(
  subject: string | undefined,
  proof: VerifiedAccount | undefined,
): VerifiedAccount | undefined {
  if (
    !proof ||
    typeof subject !== "string" ||
    !/^[!-~]{1,255}$/.test(subject) ||
    subject !== proof.subject ||
    typeof proof.email !== "string" ||
    proof.email.length > 254 ||
    !/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(proof.email)
  )
    return;
  return { subject, email: proof.email };
}

export function isCloudService(service: string): boolean {
  return service === "google_cloud" || service === "google_cloud_mcp";
}
