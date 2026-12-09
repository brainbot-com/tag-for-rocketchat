import { describe, expect, it } from "vitest";
import { helpText, parseCommand } from "../src/core/commands.js";

describe("parseCommand", () => {
  it("parses commands with and without a mention", () => {
    expect(parseCommand("@claude !fast on", "claude")).toEqual({ name: "fast", args: "on" });
    expect(parseCommand("@Claude: !status", "claude")).toEqual({ name: "status", args: "" });
    expect(parseCommand("!fork #ops make a runbook\nwith steps", "claude")).toEqual({ name: "fork", args: "#ops make a runbook\nwith steps" });
    expect(parseCommand("  !HELP ", "claude")).toEqual({ name: "help", args: "" });
  });

  it("ignores unknown commands and ordinary text", () => {
    expect(parseCommand("!important please read", "claude")).toBeNull();
    expect(parseCommand("@claude what is !help", "claude")).toBeNull();
    expect(parseCommand("hello", "claude")).toBeNull();
  });

  it("documents every command", () => {
    const help = helpText("claude");
    for (const c of ["!help", "!status", "!stop", "!restart", "!fast", "!mute", "!configure", "!routines", "!fork", "!approve", "!feedback"]) {
      expect(help).toContain(c);
    }
    expect(help).not.toContain("\u2014");
  });
});
