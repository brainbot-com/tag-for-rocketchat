import { describe, expect, it } from "vitest";
import { attributionLine, footer, renderChecklist, splitMessage, transcriptLine } from "../src/core/format.js";

describe("format", () => {
  it("renders a checklist with a running hint", () => {
    const text = renderChecklist(
      [
        { text: "Read logs", status: "done" },
        { text: "Find cause", status: "in_progress" },
        { text: "Fix", status: "pending" },
      ],
      { title: "Checkout latency", running: true, stopHint: "working…" },
    );
    expect(text).toContain("*Checkout latency*");
    expect(text).toContain(":white_check_mark: Done: Read logs");
    expect(text).toContain(":hourglass_flowing_sand: In progress: Find cause");
    expect(text.split("\n").at(-1)).toBe("_working…_");
    expect(renderChecklist([{ text: "a", status: "done" }], { running: false, stopHint: "x" })).not.toContain("_x_");
  });

  it("splits long messages and keeps code fences balanced", () => {
    const code = "```\n" + "line of code\n".repeat(600) + "```";
    const parts = splitMessage(`Intro\n\n${code}\n\nOutro`, 1000);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) {
      expect(p.length).toBeLessThanOrEqual(1010);
      expect((p.match(/```/g) ?? []).length % 2).toBe(0);
    }
    expect(splitMessage("short")).toEqual(["short"]);
  });

  it("formats transcript lines, attribution and footer", () => {
    const line = transcriptLine(
      { _id: "m1", rid: "r", msg: "hi", ts: "2026-01-02T03:04:05Z", u: { _id: "u", username: "alice" }, file: { _id: "f", name: "a.png" } },
      "BOT",
    );
    expect(line).toBe("[2026-01-02 03:04 UTC | id m1] @alice: hi [files: a.png]");
    expect(attributionLine({ originLabel: "#eng", originLink: "https://x/y", requester: "alice" })).toBe("_Sent by Claude in [#eng](https://x/y) on behalf of @alice_");
    expect(attributionLine({ originLabel: "a direct message", approvedBy: "alice" })).toBe("_Sent by Claude, approved by @alice_");
    expect(footer("claude-opus-5-5", true)).toBe("_claude-opus-5-5 · fast · `!help`_");
  });
});
