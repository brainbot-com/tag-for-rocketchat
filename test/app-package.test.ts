import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "fs";
import { join } from "path";
import { SETTINGS } from "../app/src/config/settings";

const root = join(__dirname, "..");
const appJson = JSON.parse(readFileSync(join(root, "app/app.json"), "utf8"));
const en = JSON.parse(readFileSync(join(root, "app/i18n/en.json"), "utf8"));

function files(dir: string, exts: string[]): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name === "dist" || name.startsWith(".")) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...files(p, exts));
    else if (exts.some((e) => name.endsWith(e))) out.push(p);
  }
  return out;
}

describe("app package", () => {
  it("declares the manifest Rocket.Chat needs", () => {
    expect(appJson).toMatchObject({ nameSlug: "claude", classFile: "ClaudeTagApp.ts", requiredApiVersion: "^1.67.0" });
    expect(appJson.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(appJson.description).toMatch(/not an official Anthropic product/);
    const perms = appJson.permissions.map((p: { name: string }) => p.name);
    for (const p of ["networking", "persistence", "scheduler", "slashcommand", "api", "ui.registerButtons", "ui.interact", "message.write", "room.read", "upload.write"]) {
      expect(perms).toContain(p);
    }
  });

  it("has a label for every setting, option and UI string", () => {
    const missing: string[] = [];
    for (const s of SETTINGS) {
      for (const key of [s.i18nLabel, s.i18nDescription, ...(s.values || []).map((v) => v.i18nLabel)]) if (key && !en[key]) missing.push(key);
      if (!en[s.section]) missing.push(s.section);
    }
    for (const key of ["claude_command_description", "claude_command_params", "claude_panel_button", "ask_claude_button"]) if (!en[key]) missing.push(key);
    expect(missing).toEqual([]);
  });

  it("never uses em dashes", () => {
    const offenders = files(root, [".ts", ".json", ".md", ".yml"])
      .filter((p) => !p.includes("package-lock.json"))
      .filter((p) => readFileSync(p, "utf8").includes(String.fromCharCode(0x2014)));
    expect(offenders).toEqual([]);
  });
});
