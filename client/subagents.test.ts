vi.mock("@getpaseo/plugin/client", () => ({
  defineTranslations: (value: unknown) => value,
  useAgent: () => undefined,
  useRpc: () => async () => undefined,
  useTranslation: () => ({ t: (key: string) => key, locale: "en" }),
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  Icon: () => null,
  Markdown: () => null,
  ScrollView: () => null,
  TextInput: () => null,
  copyText: async () => undefined,
  useToast: () => ({ show: () => undefined }),
}));
vi.mock("@tanstack/react-query", () => ({
  useQuery: () => ({ data: undefined, isLoading: false, error: null }),
}));
vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  Platform: { select: (options: { default?: unknown }) => options.default ?? "" },
  Pressable: () => null,
  Text: () => null,
  View: () => null,
}));

import {
  formatSubagentPopoverMeta,
  subagentDisplayName,
  subagentElapsed,
  subagentIndent,
} from "./subagents";

describe("subagentDisplayName", () => {
  it("prefers role, then type, then the first 8 characters of id", () => {
    expect(subagentDisplayName({ role: "Frontend Engineer", type: "self", id: "12345678-abcd" })).toBe(
      "Frontend Engineer",
    );
    expect(subagentDisplayName({ role: null, type: "research", id: "12345678-abcd" })).toBe("research");
    expect(subagentDisplayName({ role: "   ", type: "  ", id: "12345678-abcd" })).toBe("12345678");
    expect(subagentDisplayName({ role: null, type: null, id: "abcdef01-2345" })).toBe("abcdef01");
  });
});

describe("subagentIndent", () => {
  it("returns zero indent for top-level subagents and caps deep nesting", () => {
    expect(subagentIndent(1)).toBe(0);
    expect(subagentIndent(0)).toBe(0);
    expect(subagentIndent(2)).toBe(12);
    expect(subagentIndent(3)).toBe(24);
    expect(subagentIndent(4)).toBe(36);
    expect(subagentIndent(7)).toBe(36);
  });

  it("uses tighter spacing and a lower cap in compact layout", () => {
    expect(subagentIndent(1, true)).toBe(0);
    expect(subagentIndent(2, true)).toBe(10);
    expect(subagentIndent(3, true)).toBe(20);
    expect(subagentIndent(6, true)).toBe(20);
  });
});

describe("subagentElapsed", () => {
  const startedAt = "2026-11-26T00:00:00.000Z";

  it("uses current time for running subagents", () => {
    const now = Date.parse("2026-11-26T00:00:15.000Z");
    expect(
      subagentElapsed(
        { state: "running", startedAt, reportedAt: null, updatedAt: "2026-11-26T00:00:02.000Z" },
        "en",
        now,
      ),
    ).toBe("15s");
    expect(
      subagentElapsed(
        { state: "running", startedAt, reportedAt: null, updatedAt: null },
        "zh-CN",
        now,
      ),
    ).toBe("15秒");
  });

  it("uses the later of reportedAt and updatedAt for completed subagents", () => {
    expect(
      subagentElapsed(
        {
          state: "done",
          startedAt,
          reportedAt: "2026-11-26T00:00:40.000Z",
          updatedAt: "2026-11-26T00:00:25.000Z",
        },
        "en",
      ),
    ).toBe("40s");
    expect(
      subagentElapsed(
        {
          state: "failed",
          startedAt,
          reportedAt: null,
          updatedAt: "2026-11-26T00:02:00.000Z",
        },
        "en",
      ),
    ).toBe("2m");
  });

  it("returns null when timestamps are missing or reversed", () => {
    expect(subagentElapsed({ state: "done", startedAt: null, reportedAt: startedAt, updatedAt: null }, "en")).toBeNull();
    expect(subagentElapsed({ state: "done", startedAt, reportedAt: null, updatedAt: null }, "en")).toBeNull();
    expect(
      subagentElapsed(
        { state: "running", startedAt, reportedAt: null, updatedAt: null },
        "en",
        Date.parse("2026-11-25T23:59:50.000Z"),
      ),
    ).toBeNull();
  });
});

describe("formatSubagentPopoverMeta", () => {
  const formatStepsEn = (count: number) => (count === 1 ? "1 step" : `${count} steps`);
  const formatStepsZh = (count: number) => `${count} 步`;
  const startedAt = "2026-11-26T00:00:00.000Z";

  it("joins steps and duration cleanly across locales", () => {
    expect(
      formatSubagentPopoverMeta(
        {
          steps: 3,
          state: "done",
          startedAt,
          reportedAt: "2026-11-26T00:00:12.000Z",
          updatedAt: null,
        },
        { formatSteps: formatStepsEn, locale: "en" },
      ),
    ).toBe("3 steps · 12s");

    expect(
      formatSubagentPopoverMeta(
        {
          steps: 3,
          state: "done",
          startedAt,
          reportedAt: "2026-11-26T00:00:12.000Z",
          updatedAt: null,
        },
        { formatSteps: formatStepsZh, locale: "zh-CN" },
      ),
    ).toBe("3 步 · 12秒");
  });

  it("computes live duration while running", () => {
    expect(
      formatSubagentPopoverMeta(
        {
          steps: 1,
          state: "running",
          startedAt,
          reportedAt: null,
          updatedAt: "2026-11-26T00:00:02.000Z",
        },
        { formatSteps: formatStepsEn, locale: "en", now: Date.parse("2026-11-26T00:00:22.000Z") },
      ),
    ).toBe("1 step · 22s");
  });

  it("omits missing steps or duration without leaving an orphan separator", () => {
    expect(
      formatSubagentPopoverMeta(
        { steps: 4, state: "done", startedAt: null, reportedAt: null, updatedAt: null },
        { formatSteps: formatStepsEn, locale: "en" },
      ),
    ).toBe("4 steps");

    expect(
      formatSubagentPopoverMeta(
        {
          steps: 0,
          state: "running",
          startedAt,
          reportedAt: null,
          updatedAt: null,
        },
        { formatSteps: formatStepsEn, locale: "en", now: Date.parse("2026-11-26T00:00:08.000Z") },
      ),
    ).toBe("8s");

    expect(
      formatSubagentPopoverMeta(
        { steps: 0, state: "idle", startedAt: null, reportedAt: null, updatedAt: null },
        { formatSteps: formatStepsEn, locale: "en" },
      ),
    ).toBe("");
  });
});
