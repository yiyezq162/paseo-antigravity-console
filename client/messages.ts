import { defineTranslations } from "@getpaseo/plugin/client";
import en from "./locales/en.json";
import zhCN from "./locales/zh-CN.json";

export const messages = defineTranslations({ resources: { en, "zh-CN": zhCN } });

const RPC_ERROR_PREFIX = /^(?:request failed:\s*)+/i;
const RPC_ERROR_SUFFIX = /(?:^|\s+)(?:requestType|requestId|code)=\S+(?:\s+(?:requestType|requestId|code)=\S+)*$/;

export function errorMessage(error: unknown) {
  const raw = (error instanceof Error ? error.message : String(error)).trim();
  const cleaned = raw
    .replace(RPC_ERROR_PREFIX, "")
    .replace(RPC_ERROR_SUFFIX, "")
    .trim();
  return cleaned || raw;
}
