import fs from "node:fs";
import { parseConfig } from "./model-config.js";
import type { AskAIConfig, ServerInfo } from "./types.js";

export { parseModels } from "./model-config.js";

let VERSION = "unknown";
try {
  const packageJson = JSON.parse(
    fs.readFileSync(new URL("../package.json", import.meta.url), "utf-8")
  );
  VERSION = packageJson.version;
} catch (error) {
  console.error("Failed to obtain version:", error);
}

export const SERVER_INFO: ServerInfo = {
  name: "ask-ai",
  version: VERSION,
};

export function getConfig(): AskAIConfig {
  return parseConfig(process.env);
}
