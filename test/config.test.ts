import { describe, expect, it } from "vitest";
import { parseConfig, resolveSettings } from "../src/config.js";

const base = { rocketchat: { url: "http://rc:3000", username: "claude", password: "pw" } };

describe("config", () => {
  it("applies defaults", () => {
    const c = parseConfig(base);
    expect(c.runtime).toBe("managed-agents");
    expect(c.anthropic.defaultModel).toBe("claude-opus-5-5");
    expect(c.sessions.channelSessions).toBe(true);
    expect(c.routines.minIntervalMinutes).toBe(60);
  });

  it("interpolates environment variables and drops empty credentials", () => {
    const c = parseConfig(
      { rocketchat: { url: "${RC_URL}", username: "claude", password: "${RC_PASSWORD}", authToken: "${RC_TOKEN}" } },
      { RC_URL: "http://rc:3000", RC_PASSWORD: "secret" },
    );
    expect(c.rocketchat.url).toBe("http://rc:3000");
    expect(c.rocketchat.password).toBe("secret");
    expect(c.rocketchat.authToken).toBeUndefined();
  });

  it("requires credentials", () => {
    expect(() => parseConfig({ rocketchat: { url: "http://rc:3000", username: "claude" } })).toThrow(/password/);
  });

  it("rejects unknown bundles", () => {
    expect(() => parseConfig({ ...base, channels: { "#eng": { bundles: ["nope"] } } })).toThrow(/Unknown bundle/);
  });

  it("merges defaults, bundles and channel blocks", () => {
    const c = parseConfig({
      ...base,
      defaults: { webSearch: true, instructions: "Be brief.", mcpServers: [{ name: "docs", url: "https://docs.example.com/mcp" }] },
      bundles: {
        engineering: {
          mcpServers: [{ name: "github", url: "https://api.githubcopilot.com/mcp/", permission: "auto" }],
          repositories: [{ url: "https://github.com/acme/app", tokenEnv: "GH_TOKEN" }],
        },
      },
      channels: {
        "#eng": { bundles: ["engineering"], participation: "mention_only", instructions: "Use the runbook." },
        ROOMID123: { model: "claude-sonnet-5-5" },
      },
      directMessages: { webSearch: false },
    });
    const eng = resolveSettings(c, { id: "X", name: "eng", type: "c" });
    expect(eng.mcpServers.map((m) => m.name)).toEqual(["docs", "github"]);
    expect(eng.mcpServers[0].permission).toBe("always_ask");
    expect(eng.repositories).toHaveLength(1);
    expect(eng.participation).toBe("mention_only");
    expect(eng.instructions).toEqual(["Be brief.", "Use the runbook."]);
    expect(eng.webSearch).toBe(true);

    const byId = resolveSettings(c, { id: "ROOMID123", name: "whatever", type: "p" });
    expect(byId.model).toBe("claude-sonnet-5-5");
    expect(byId.mcpServers.map((m) => m.name)).toEqual(["docs"]);

    const dm = resolveSettings(c, { id: "D", type: "d" });
    expect(dm.webSearch).toBe(false);

    const other = resolveSettings(c, { id: "Y", name: "random", type: "c" });
    expect(other.participation).toBe("auto");
    expect(other.hash).not.toBe(eng.hash);
    expect(resolveSettings(c, { id: "Y", name: "random", type: "c" }).hash).toBe(other.hash);
  });
});
