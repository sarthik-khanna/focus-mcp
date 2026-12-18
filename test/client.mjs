// Integration test: spawns the built server over stdio and calls every tool.
// Exits with code 1 if any assertion fails (used by CI).
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../examples/sample-app");
const envFile = path.join(root, ".env");
fs.writeFileSync(envFile, "SECRET=should-never-be-readable\n"); // created at test time, never committed

const transport = new StdioClientTransport({
  command: "node",
  args: [path.resolve(here, "../dist/index.js")],
  env: { ...process.env, FOCUS_ROOT: root },
});
const client = new Client({ name: "focus-mcp-test", version: "1.0.0" });

let failed = 0;
const check = (name, cond, detail = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${cond ? "" : "  -> " + detail}`);
  if (!cond) failed++;
};
const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: args });
  return { text: r.content[0].text, isError: !!r.isError };
};

try {
  await client.connect(transport);

  const tools = (await client.listTools()).tools.map((t) => t.name).sort();
  check("exposes 4 tools", tools.join() === "find_target,get_component,get_lines,who_imports", tools.join());

  let r = await call("find_target", { query: "PricingCard" });
  check("find_target ranks the component file first", /1\. src\/components\/PricingCard\.tsx/.test(r.text), r.text);
  check("find_target gives symbol line range", /PricingCard L7-20/.test(r.text), r.text);

  r = await call("find_target", { query: "Get Started" });
  check("find_target matches visible text", /PricingCard\.tsx/.test(r.text) && /L17/.test(r.text), r.text);

  r = await call("find_target", { query: ".card-title" });
  check("find_target matches className in css and tsx", /pricing-card\.css/.test(r.text) && /PricingCard\.tsx/.test(r.text), r.text);

  r = await call("get_component", { file: "src/components/PricingCard.tsx", symbol: "PricingCard" });
  check("get_component returns only the component", /L7-20/.test(r.text) && !/PricingBadge/.test(r.text), r.text);
  check("get_component resolves used imports", /-> src\/components\/ui\/button\.tsx/.test(r.text) && /-> src\/lib\/format\.ts/.test(r.text), r.text);

  r = await call("get_component", { file: "src/components/PricingCard.tsx" });
  check("get_component outline lists symbols", /PricingCard/.test(r.text) && /PricingBadge/.test(r.text), r.text);

  r = await call("get_lines", { file: "src/components/pricing-card.css", start: 1, end: 3 });
  check("get_lines returns a numbered slice", /1\| \.pricing-card/.test(r.text), r.text);

  r = await call("who_imports", { file: "src/components/PricingCard.tsx" });
  check("who_imports finds the importer", /src\/app\/page\.tsx/.test(r.text), r.text);

  r = await call("get_lines", { file: ".env", start: 1, end: 5 });
  check("blocks .env", r.isError && !/should-never-be-readable/.test(r.text), r.text);

  r = await call("get_lines", { file: "../../package.json", start: 1, end: 5 });
  check("blocks paths outside root", r.isError, r.text);

  r = await call("find_target", { query: "should-never-be-readable" });
  check("search never leaks secrets", !/should-never-be-readable/.test(r.text) || /No match/.test(r.text), r.text);
} finally {
  await client.close().catch(() => {});
  fs.rmSync(envFile, { force: true });
}

console.log(failed ? `\n${failed} check(s) failed` : "\nAll checks passed");
process.exit(failed ? 1 : 0);
