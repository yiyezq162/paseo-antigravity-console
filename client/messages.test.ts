vi.mock("@getpaseo/plugin/client", () => ({ defineTranslations: (value: unknown) => value }));

import { failureReasonSchema } from "../shared/contracts";
import en from "./locales/en.json";
import zhCN from "./locales/zh-CN.json";
import {
  accountStatusBadgeKey,
  classifyAccountError,
  errorMessage,
  isAccountUnavailable,
  isRegionLimited,
  stripSignedInRejectedPrefix,
} from "./messages";

describe("errorMessage", () => {
  it("strips Paseo RPC wrapper prefix and trailing metadata pairs", () => {
    const error = new Error(
      "Request failed: Signed in, but Antigravity rejected this account: Eligibility check failed: account not eligible requestType=plugin.rpc.invoke.request code=handler_error",
    );
    expect(errorMessage(error)).toBe(
      "Signed in, but Antigravity rejected this account: Eligibility check failed: account not eligible",
    );
  });

  it("handles case-insensitive prefix, optional spacing, and standalone trailing metadata", () => {
    expect(errorMessage(new Error("request failed:Something went wrong code=handler_error"))).toBe(
      "Something went wrong",
    );
    expect(errorMessage(new Error("REQUEST FAILED:   Timed out requestType=plugin.rpc.invoke.request"))).toBe(
      "Timed out",
    );
    expect(errorMessage(new Error("Backend unavailable code=handler_error"))).toBe(
      "Backend unavailable",
    );
    expect(errorMessage(new Error("Daemon rejected call requestId=req_123 requestType=plugin.rpc.invoke.request code=handler_error"))).toBe(
      "Daemon rejected call",
    );
  });

  it("preserves the retryable Invalid input prefix after stripping RPC wrappers", () => {
    const error = new Error(
      "Request failed: Invalid input: Paste the full callback URL requestType=plugin.rpc.invoke.request code=handler_error",
    );
    expect(errorMessage(error)).toBe("Invalid input: Paste the full callback URL");
  });

  it("keeps plain Error messages and non-Error values intact", () => {
    expect(errorMessage(new Error("Could not open browser"))).toBe("Could not open browser");
    expect(errorMessage("Network offline")).toBe("Network offline");
    expect(errorMessage(404)).toBe("404");
    expect(
      errorMessage(new Error("Invalid input: expected callback https://localhost/cb?code=abc123")),
    ).toBe("Invalid input: expected callback https://localhost/cb?code=abc123");
  });

  it("falls back to original text when only RPC wrapper tokens are present", () => {
    expect(errorMessage(new Error("Request failed:"))).toBe("Request failed:");
    expect(errorMessage(new Error("Request failed:   "))).toBe("Request failed:");
    expect(
      errorMessage(new Error("Request failed: requestType=plugin.rpc.invoke.request code=handler_error")),
    ).toBe("Request failed: requestType=plugin.rpc.invoke.request code=handler_error");
    expect(errorMessage("code=handler_error")).toBe("code=handler_error");
  });
});

describe("stripSignedInRejectedPrefix", () => {
  it("strips the sign-in rejection wrapper while keeping the inner detail", () => {
    expect(
      stripSignedInRejectedPrefix(
        "Signed in, but Antigravity rejected this account: Eligibility check failed: not available",
      ),
    ).toBe("Eligibility check failed: not available");
    expect(stripSignedInRejectedPrefix("Signed in, but Antigravity rejected this account:   ")).toBe(
      "Signed in, but Antigravity rejected this account:",
    );
  });
});

describe("classifyAccountError", () => {
  it("classifies unsupported region errors and prioritizes region over generic ineligible", () => {
    const raw =
      "Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.";
    expect(classifyAccountError(raw)).toBe("region");
    expect(
      classifyAccountError(`Signed in, but Antigravity rejected this account: ${raw}`),
    ).toBe("region");
    expect(classifyAccountError("Unsupported country for Antigravity")).toBe("region");
    expect(classifyAccountError("Your country is not supported")).toBe("region");
    expect(classifyAccountError("Antigravity is not available in your country.")).toBe("region");
    expect(classifyAccountError("This feature is not available in your region.")).toBe("region");
    expect(classifyAccountError("Your location is currently not supported.")).toBe("region");
    expect(classifyAccountError("Region is not supported for this account.")).toBe("region");
  });

  it("classifies 18+ age verification errors", () => {
    expect(
      classifyAccountError("Eligibility check failed: Age verification is required to use this service."),
    ).toBe("age");
    expect(classifyAccountError("Users under 18 cannot access Antigravity.")).toBe("age");
    expect(classifyAccountError("Account is not old enough.")).toBe("age");
  });

  it("classifies Workspace and managed organization errors", () => {
    expect(
      classifyAccountError("Eligibility check failed: Google Workspace accounts are blocked by admin policy."),
    ).toBe("workspace");
    expect(classifyAccountError("Signed in, but Antigravity rejected this account: Managed account disabled by administrator.")).toBe(
      "workspace",
    );
    expect(classifyAccountError("School account cannot enroll.")).toBe("workspace");
  });

  it("classifies suspended, banned, or restricted account errors", () => {
    expect(classifyAccountError("Account has been suspended due to Terms of Service violation.")).toBe("restricted");
    expect(classifyAccountError("HTTP 403 PERMISSION_DENIED: access was revoked")).toBe("restricted");
    expect(classifyAccountError("This account is banned or terminated.")).toBe("restricted");
    expect(
      classifyAccountError(
        "transport error (PermissionDenied, HTTP 403): This service has been disabled in this account for violation of Terms of Service.",
      ),
    ).toBe("restricted");
  });

  it("classifies generic eligibility failures when no more specific cause matches", () => {
    expect(
      classifyAccountError("Signed in, but Antigravity rejected this account: Eligibility check failed: unknown reason."),
    ).toBe("ineligible");
    expect(classifyAccountError("Your current account is not eligible for Antigravity.")).toBe("ineligible");
    expect(classifyAccountError("Account is ineligible.")).toBe("ineligible");
  });

  it("classifies network, timeout, and upstream 5xx errors", () => {
    expect(classifyAccountError("agy did not answer within 15s")).toBe("network");
    expect(classifyAccountError("Request timed out while contacting backend")).toBe("network");
    expect(classifyAccountError("fetch failed: ECONNRESET")).toBe("network");
    expect(classifyAccountError("Upstream returned 503 Service Unavailable")).toBe("network");
  });

  it("returns null for empty or unrecognized errors", () => {
    expect(classifyAccountError(null)).toBeNull();
    expect(classifyAccountError(undefined)).toBeNull();
    expect(classifyAccountError("")).toBeNull();
    expect(classifyAccountError("   ")).toBeNull();
    expect(classifyAccountError("Unexpected JSON parse failure")).toBeNull();
  });
});

describe("account status helpers", () => {
  const regionDetail =
    "Eligibility check failed: Your current account is not eligible for Antigravity, because it is not currently available in your location.";
  const banDetail =
    "transport error (PermissionDenied, HTTP 403): This service has been disabled in this account for violation of Terms of Service.";

  it("identifies region-limited accounts only when status is limited and detail matches region", () => {
    expect(isRegionLimited({ status: "limited", statusDetail: regionDetail })).toBe(true);
    expect(isRegionLimited({ status: "limited", statusDetail: "Eligibility check failed: unknown" })).toBe(false);
    expect(isRegionLimited({ status: "error", statusDetail: regionDetail })).toBe(false);
    expect(isRegionLimited({ status: "signed-in", statusDetail: null })).toBe(false);
  });

  it("treats signed-in and limited accounts as available, and banned/signed-out/unusable accounts as unavailable", () => {
    expect(isAccountUnavailable({ usable: true, status: "signed-in" })).toBe(false);
    expect(isAccountUnavailable({ usable: true, status: "limited" })).toBe(false);
    expect(isAccountUnavailable({ usable: true, status: "unknown" })).toBe(false);
    expect(isAccountUnavailable({ usable: true, status: "banned" })).toBe(true);
    expect(isAccountUnavailable({ usable: true, status: "signed-out" })).toBe(true);
    expect(isAccountUnavailable({ usable: false, status: "signed-in" })).toBe(true);
  });

  it("selects the right status badge translation key for each account state", () => {
    expect(accountStatusBadgeKey({ usable: false, status: "signed-in", statusDetail: null })).toBe(
      "callout.unusableTitle",
    );
    expect(accountStatusBadgeKey({ usable: true, status: "signed-in", statusDetail: null })).toBe("status.signed-in");
    expect(accountStatusBadgeKey({ usable: true, status: "limited", statusDetail: regionDetail })).toBe(
      "status.limitedRegion",
    );
    expect(accountStatusBadgeKey({ usable: true, status: "limited", statusDetail: "Eligibility check failed" })).toBe(
      "status.limited",
    );
    expect(accountStatusBadgeKey({ usable: true, status: "banned", statusDetail: banDetail })).toBe("status.banned");
    expect(accountStatusBadgeKey({ usable: true, status: "signed-out", statusDetail: null })).toBe("status.signed-out");
    expect(accountStatusBadgeKey({ usable: true, status: "unknown", statusDetail: null })).toBe("status.unknown");
    expect(accountStatusBadgeKey({ usable: true, status: "error", statusDetail: "Request timed out" })).toBe(
      "errorKind.network.badge",
    );
    expect(accountStatusBadgeKey({ usable: true, status: "error", statusDetail: "Unexpected failure" })).toBe(
      "status.error",
    );
  });
});

describe("locales", () => {
  it("cover all failure reasons and fallback/default-mode settings keys in both en and zh-CN", () => {
    for (const reason of failureReasonSchema.options) {
      expect(en.fallback.reason[reason]).toBeTruthy();
      expect(zhCN.fallback.reason[reason]).toBeTruthy();
    }
    expect(en.fallback.throttled).toContain("{{from}}");
    expect(zhCN.fallback.throttled).toContain("{{from}}");
    expect(en.overview.defaultLastUsed).toContain("{{label}}");
    expect(zhCN.overview.defaultLastUsed).toContain("{{label}}");
    expect(en.settings.softQuota).toBeTruthy();
    expect(zhCN.settings.softQuota).toBeTruthy();
    expect(en.settings.softQuotaOff).toBeTruthy();
    expect(zhCN.settings.softQuotaOff).toBeTruthy();
    expect(en.settings.maxSwitches).toBeTruthy();
    expect(zhCN.settings.maxSwitches).toBeTruthy();
    expect(en.settings.maxSwitchesUnlimited).toBeTruthy();
    expect(zhCN.settings.maxSwitchesUnlimited).toBeTruthy();
    expect(en.settings.maxSwitchesCount_one).toContain("{{count}}");
    expect(en.settings.maxSwitchesCount_other).toContain("{{count}}");
    expect(zhCN.settings.maxSwitchesCount_other).toContain("{{count}}");
  });
});
