vi.mock("@getpaseo/plugin/client", () => ({ defineTranslations: (value: unknown) => value }));

import { errorMessage } from "./messages";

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
