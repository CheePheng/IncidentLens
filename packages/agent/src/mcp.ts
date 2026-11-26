import {
  createIncidentLensServer,
  type IncidentContext,
  loadBundledSkills,
} from "@incidentlens/mcp-server";
import type { TelemetryBackend } from "@incidentlens/telemetry";
import { Client } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import type { SkillProvider, ToolCallOutcome, ToolProvider } from "./tools.js";

/** Adapts a connected MCP client to the agent's tool provider interface. */
export function mcpToolProvider(client: Client): ToolProvider {
  return {
    async listTools() {
      const out = [];
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor ? { cursor } : {});
        for (const t of page.tools) {
          out.push({
            name: t.name,
            description: t.description ?? "",
            inputSchema: t.inputSchema as Record<string, unknown>,
            readOnly: t.annotations?.readOnlyHint === true,
          });
        }
        cursor = page.nextCursor;
      } while (cursor);
      return out;
    },
    async callTool(name, args, signal): Promise<ToolCallOutcome> {
      const res = await client.callTool(
        { name, arguments: (args ?? {}) as Record<string, unknown> },
        signal ? { signal } : undefined,
      );
      const text = res.content
        .map((c) => (c.type === "text" ? c.text : `[${c.type} content omitted]`))
        .join("\n");
      return { text, isError: res.isError === true };
    },
  };
}

/** Skills served over the MCP skills extension, or undefined when the server has none. */
export async function mcpSkillProvider(client: Client): Promise<SkillProvider | undefined> {
  const skills = new SkillsClient(client);
  if (!skills.supported) return undefined;
  const listing = await skills.list();
  const byName = new Map(listing.skills.map((s) => [s.frontmatter.name, s]));
  return {
    async list() {
      return listing.skills.map((s) => ({
        name: s.frontmatter.name,
        description: s.frontmatter.description,
      }));
    },
    async read(name) {
      const skill = byName.get(name);
      if (!skill) return undefined;
      const file = await skills.read(skill);
      return file.text ?? new TextDecoder().decode(file.bytes);
    },
  };
}

export interface InProcessConnection {
  tools: ToolProvider;
  skills: SkillProvider | undefined;
  close(): Promise<void>;
}

/**
 * Runs the IncidentLens MCP server in-process and connects an MCP client to it,
 * so the agent uses exactly the tools external MCP clients see.
 */
export async function connectInProcess(opts: {
  backend: TelemetryBackend;
  incident?: IncidentContext;
  now?: () => number;
  skills?: boolean;
  /** Upper bound for one tool result in characters (see the server option). */
  maxOutputChars?: number;
}): Promise<InProcessConnection> {
  const serverOpts: Parameters<typeof createIncidentLensServer>[0] = { backend: opts.backend };
  if (opts.incident) serverOpts.incident = opts.incident;
  if (opts.now) serverOpts.now = opts.now;
  if (opts.maxOutputChars !== undefined) serverOpts.maxOutputChars = opts.maxOutputChars;
  if (opts.skills !== false) serverOpts.skills = await loadBundledSkills();
  const server = createIncidentLensServer(serverOpts);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "incidentlens-agent", version: "0.1.0" });
  await client.connect(clientTransport);
  return {
    tools: mcpToolProvider(client),
    skills: opts.skills === false ? undefined : await mcpSkillProvider(client),
    async close() {
      await client.close();
      await server.close();
    },
  };
}
