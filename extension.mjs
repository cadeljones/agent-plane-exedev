import { readFileSync } from "node:fs";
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
        const res = await fetch(`${endpoint}/v1/tools`, {
          method: "POST",
          signal,
          body: JSON.stringify({ tool: name, arguments: args }),
        });
        if (!res.ok) throw Error(`Workspace HTTP ${res.status}`);
        const result = await res.json();
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          details: {},
        };
      },
    });
  }
}
