import { defineTranslations } from "@getpaseo/plugin/client";
import type { AccountSummary } from "../shared/contracts";
import en from "./locales/en.json";
import zhCN from "./locales/zh-CN.json";

export const messages = defineTranslations({ resources: { en, "zh-CN": zhCN } });

const RPC_ERROR_PREFIX = /^(?:request failed:\s*)+/i;
const RPC_ERROR_SUFFIX = /(?:^|\s+)(?:requestType|requestId|code)=\S+(?:\s+(?:requestType|requestId|code)=\S+)*$/;
const SIGNED_IN_REJECTED_PREFIX = /^signed in,\s*but antigravity rejected this account:\s*/i;

export type AccountErrorKind = "region" | "age" | "workspace" | "restricted" | "ineligible" | "network";

const ACCOUNT_ERROR_PATTERNS: ReadonlyArray<readonly [AccountErrorKind, RegExp]> = [
  [
    "region",
    /not (?:currently )?available in your (?:location|country|region)|unsupported (?:region|location|country)|(?:location|country|region)[^.\n]*not supported/i,
  ],
  ["age", /age\s*(?:verif|require|restrict)|under\s*18|not old enough/i],
  ["workspace", /workspace|organization|administrator|admin policy|managed account|enterprise|school account/i],
  ["restricted", /suspend|banned|disabled|violation|terms of service|permission.?denied|\b403\b|access.*revoked|blocked|terminated/i],
  ["ineligible", /eligibility check failed|not eligible|ineligible/i],
  ["network", /did not answer within|timed? ?out|econn|enotfound|network|socket|fetch failed|\b5\d\d\b|unavailable/i],
];

export type AccountStatusBadgeKey =
  | "callout.unusableTitle"
  | "status.signed-in"
  | "status.limited"
  | "status.limitedRegion"
  | "status.banned"
  | "status.signed-out"
  | "status.unknown"
  | "status.error"
  | `errorKind.${AccountErrorKind}.badge`;

export function stripSignedInRejectedPrefix(detail: string): string {
  const trimmed = detail.trim();
  const stripped = trimmed.replace(SIGNED_IN_REJECTED_PREFIX, "").trim();
  return stripped || trimmed;
}

export function classifyAccountError(detail: string | null | undefined): AccountErrorKind | null {
  if (!detail) return null;
  const text = stripSignedInRejectedPrefix(detail);
  if (!text) return null;
  for (const [kind, pattern] of ACCOUNT_ERROR_PATTERNS) {
    if (pattern.test(text)) return kind;
  }
  return null;
}

export function isRegionLimited(account: Pick<AccountSummary, "status" | "statusDetail">): boolean {
  return account.status === "limited" && classifyAccountError(account.statusDetail) === "region";
}

export function isAccountUnavailable(account: Pick<AccountSummary, "usable" | "status">): boolean {
  return !account.usable || account.status === "signed-out" || account.status === "banned";
}

export function accountStatusBadgeKey(
  account: Pick<AccountSummary, "usable" | "status" | "statusDetail">,
): AccountStatusBadgeKey {
  if (!account.usable) return "callout.unusableTitle";
  if (account.status === "limited") {
    return isRegionLimited(account) ? "status.limitedRegion" : "status.limited";
  }
  if (account.status === "error") {
    const errorKind = classifyAccountError(account.statusDetail);
    if (errorKind) return `errorKind.${errorKind}.badge`;
  }
  return `status.${account.status}`;
}

export function errorMessage(error: unknown) {
  const raw = (error instanceof Error ? error.message : String(error)).trim();
  const cleaned = raw
    .replace(RPC_ERROR_PREFIX, "")
    .replace(RPC_ERROR_SUFFIX, "")
    .trim();
  return cleaned || raw;
}
