import { readFileSync } from "node:fs";
import { request } from "node:http";

// Node fetch's default headers timeout is shorter than a workspace tool.
function workspaceTool(url, signal, body) {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: "POST", signal }, (res) => {
      res.on("error", reject);
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        text += chunk;
        if (text.length > 3 * 1024 * 1024 + 4096)
          res.destroy(Error("Workspace response too large"));
      });
      res.on("end", () => {
        if (res.statusCode !== 200)
          reject(Error(`Workspace HTTP ${res.statusCode}`));
        else resolve(text);
      });
    });
    req.on("error", reject);
    req.setTimeout(670000, () => req.destroy(Error("Workspace timeout")));
    req.end(body);
  });
}
export default function extension(pi) {
  const { model_id: id, sandbox } = JSON.parse(readFileSync("config.json"));
  const endpoint = "http://127.0.0.1:18267";
  const anthropic = id.startsWith("claude-");
  pi.registerProvider("agent-plane", {
    baseUrl: anthropic ? endpoint : `${endpoint}/v1`,
    api: anthropic ? "anthropic-messages" : "openai-completions",
    apiKey: "local-relay",
    models: [
      {
        id,
        name: id,
        reasoning: false,
        input: ["text"],
        contextWindow: 64000,
        maxTokens: 8192,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      },
    ],
  });
  if (!sandbox) return;
  for (const [name, fields] of Object.entries({
    read: ["path"],
    write: ["path", "content"],
    edit: ["path", "oldText", "newText"],
    bash: ["command"],
  })) {
    pi.registerTool({
      name,
      label: name,
      description: `${name} in the remote workspace. Use relative paths.`,
      parameters: {
        type: "object",
        required: fields,
        properties: Object.fromEntries(
          fields.map((k) => [k, { type: "string" }]),
        ),
        additionalProperties: false,
      },
      async execute(_, args, signal) {
        const result = JSON.parse(
          await workspaceTool(
            `${endpoint}/v1/tools`,
            signal,
            JSON.stringify({ tool: name, arguments: args }),
          ),
        );
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          details: {},
        };
      },
    });
  }
}
