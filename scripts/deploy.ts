/**
 * Package the app and install or update it on a Rocket.Chat server, granting the
 * permissions from app.json (the REST API grants none unless they are sent).
 *
 *   RC_URL=https://chat.example.com RC_USER_ID=... RC_TOKEN=... npm run deploy
 *
 * Options: --skip-package (use the existing zip), --no-enable (leave it disabled).
 * Needs a workspace that allows private apps: Rocket.Chat Starter, Pro or Enterprise.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { RcClient, RcError, appManifest, packagePath } from "./rc-client";

const LICENSE_HELP = [
  "This Rocket.Chat workspace does not allow private apps.",
  "Since Rocket.Chat 7.0, uploading and enabling private apps needs a Starter (free for small",
  "workspaces), Pro or Enterprise license. See https://docs.rocket.chat/docs/rocketchat-private-apps",
].join("\n");

export interface DeployResult {
  appId: string;
  status: string;
  installed: "installed" | "updated";
}

export async function deploy(rc: RcClient, opts: { skipPackage?: boolean; enable?: boolean; log?: (s: string) => void } = {}): Promise<DeployResult> {
  const log = opts.log || ((s: string) => console.log(s));
  const m = appManifest();
  if (!opts.skipPackage) {
    const r = spawnSync("npm", ["run", "package"], { stdio: "inherit" });
    if (r.status !== 0) throw new Error("packaging failed");
  }
  const zip = packagePath(m);
  if (!existsSync(zip)) throw new Error(`No package at ${zip}; run npm run package first.`);

  let existing = false;
  try {
    await rc.api("GET", `/api/apps/${m.id}`);
    existing = true;
  } catch (err) {
    if (!(err instanceof RcError && err.status === 404)) throw err;
  }

  const form = new FormData();
  form.append("app", new Blob([readFileSync(zip)], { type: "application/zip" }), basename(zip));
  form.append("permissions", JSON.stringify(m.permissions));
  let res: any;
  try {
    res = await rc.api("POST", existing ? `/api/apps/${m.id}` : "/api/apps", form);
  } catch (err) {
    const body = err instanceof RcError ? JSON.stringify(err.body) : "";
    if (/Cannot_Update_Exempt_App|private_app_install_disabled|license/i.test(body)) throw new Error(`${LICENSE_HELP}\n(${(err as Error).message})`);
    throw err;
  }
  let status: string = (res.app && res.app.status) || "unknown";
  log(`${existing ? "Updated" : "Installed"} ${m.name} ${m.version} (${m.id}): ${status}`);

  if (opts.enable !== false && !/enabled/.test(status)) {
    try {
      const r = await rc.api("POST", `/api/apps/${m.id}/status`, { status: "manually_enabled" });
      status = r.status || status;
      log(`Enabled: ${status}`);
    } catch (err) {
      if (/license/i.test(String((err as Error).message))) throw new Error(`${LICENSE_HELP}\n(${(err as Error).message})`);
      throw err;
    }
  }
  if (!/enabled/.test(status)) log(`Warning: the app is ${status}. Check Administration > Apps > ${m.name} > Logs.`);
  log(`Health check: ${rc.url}/api/apps/public/${m.id}/health`);
  return { appId: m.id, status, installed: existing ? "updated" : "installed" };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  RcClient.fromEnv()
    .then((rc) => deploy(rc, { skipPackage: args.includes("--skip-package"), enable: !args.includes("--no-enable") }))
    .catch((err) => {
      console.error(String((err as Error).message || err));
      process.exit(1);
    });
}
