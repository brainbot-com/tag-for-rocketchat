import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { parseConfig, resolveSettings } from "../src/config.js";

describe("config.example.yaml", () => {
  it("parses against the schema", () => {
    const c = parseConfig(parse(readFileSync("config.example.yaml", "utf8")), { ROCKETCHAT_PASSWORD: "x" });
    expect(c.rocketchat.url).toBe("http://rc:3000");
    const eng = resolveSettings(c, { id: "1", name: "engineering", type: "c" });
    expect(eng.mcpServers.map((m) => m.name)).toEqual(["github"]);
    expect(resolveSettings(c, { id: "2", name: "leadership", type: "c" }).enabled).toBe(false);
    expect(resolveSettings(c, { id: "3", name: "support", type: "c" }).participation).toBe("thread_per_message");
  });
});
