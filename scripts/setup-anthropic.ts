/**
 * One-time (idempotent) setup: creates the Managed Agents environment and the two
 * agents (channel router and thread worker) and records their IDs in the state file.
 * Re-running updates an agent only when its definition in code changed.
 *
 *   ANTHROPIC_API_KEY=... CONFIG_PATH=config.yaml npm run setup
 */
import Anthropic from "@anthropic-ai/sdk";
import { loadConfig } from "../src/config.js";
import { ensureAnthropicResources } from "../src/runtime/managed-agents.js";

const config = loadConfig(process.env.CONFIG_PATH ?? "config.yaml");
const state = await ensureAnthropicResources(new Anthropic(), config);
console.log(JSON.stringify(state, null, 2));
console.log(`State written to ${config.anthropic.stateFile}`);
