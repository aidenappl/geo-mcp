// Starts index.js over stdio like an MCP client would and checks it lists
// every tool and prompt. No network: no tool is called. `node --test` runs it
// too (it lives under test/).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import { TOOLS, PROMPTS } from "../index.js";

const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../index.js", import.meta.url))],
    env: { ...process.env, GEO_API_TOKEN: "smoke-test", GEO_API_URL: "http://127.0.0.1:9" },
});
const client = new Client({ name: "smoke", version: "0" });
await client.connect(transport);
const tools = (await client.listTools()).tools;
const prompts = (await client.listPrompts()).prompts;
const instructions = client.getInstructions() || "";
await client.close();
if (tools.length !== TOOLS.length || prompts.length !== PROMPTS.length) {
    console.error(`listed ${tools.length} tools / ${prompts.length} prompts, want ${TOOLS.length} / ${PROMPTS.length}`);
    process.exit(1);
}
if (!instructions.includes("not HERE")) {
    console.error("server instructions are missing the not-HERE note");
    process.exit(1);
}
console.log(`ok: ${tools.length} tools, ${prompts.length} prompts`);
