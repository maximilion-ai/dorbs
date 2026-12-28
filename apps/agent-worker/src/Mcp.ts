import type * as Acp from "@dorbs/protocol/acp";
import type { JsonRpcFrame } from "@dorbs/protocol/jsonrpc";
import * as Schema from "effect/Schema";

import { toMessage, type ConnectionId } from "./rpc.ts";

/** An MCP server the client serves over ACP itself, as T3 serves its own as `t3-code`. */
export type AcpMcpServer = { readonly name: string; readonly serverId: string };

export const acpServers = (servers: ReadonlyArray<Acp.McpServer>): AcpMcpServer[] =>
  servers.flatMap((server) =>
    "type" in server && server.type === "acp"
      ? [{ name: server.name, serverId: server.serverId }]
      : [],
  );

const McpTool = Schema.Struct({
  name: Schema.String,
  description: Schema.optionalKey(Schema.String),
  inputSchema: Schema.Record(Schema.String, Schema.Json),
});
type McpTool = typeof McpTool.Type;

const decodeConnected = Schema.decodeUnknownSync(Schema.Struct({ connectionId: Schema.String }));
const decodeTools = Schema.decodeUnknownSync(Schema.Struct({ tools: Schema.Array(McpTool) }));
const decodeCall = Schema.decodeUnknownSync(
  Schema.Struct({
    content: Schema.Array(
      Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) }),
    ),
    isError: Schema.optionalKey(Schema.Boolean),
  }),
);

/** The MCP connection one ACP connection's client opened for a server, and the tools it listed then. */
export type Opened = {
  readonly connection: ConnectionId;
  readonly serverId: string;
  readonly connectionId: string;
  readonly tools: ReadonlyArray<McpTool>;
};

/** One tool of the client's MCP servers, named apart from the workspace tools. */
export type ServedTool = {
  readonly name: string;
  readonly description: string;
  readonly parameters: { readonly [key: string]: Schema.Json };
  /** Calls the tool and resolves with its text; rejects with the tool's error text, or once `signal` aborts. */
  readonly call: (
    args: { readonly [key: string]: Schema.Json },
    signal: AbortSignal | undefined,
  ) => Promise<string>;
};

/** What MCP over ACP needs from the session that hosts it. */
export type McpHost = {
  readonly servers: () => ReadonlyArray<AcpMcpServer>;
  readonly attached: () => ConnectionId | undefined;
  readonly opened: () => ReadonlyArray<Opened>;
  readonly saveOpened: (opened: ReadonlyArray<Opened>) => void;
  /** Sends one message to a connection's client, a request's response to come back by `request`; false once it is gone. */
  readonly send: (connection: ConnectionId, message: string, request?: string) => Promise<boolean>;
};

const MCP_VERSION = "2025-06-18";

// Providers take tool names of letters, digits, _ and - only.
const toolName = (server: AcpMcpServer, tool: string) =>
  `mcp__${server.name}__${tool}`.replace(/[^A-Za-z0-9_-]/gu, "_");

const resultText = (content: ReturnType<typeof decodeCall>["content"]): string =>
  content
    .map((item) => (item.type === "text" ? (item.text ?? "") : `[${item.type} content not shown]`))
    .join("\n");

/**
 * MCP over ACP: the session asks its client to `mcp/connect` to a server and sends MCP through `mcp/message`. A
 * connectionId belongs to the ACP connection that opened it, so a session attached to another connection opens a new
 * one. Requests wait in memory; a connection that drops fails them, and a restart forgets them with the call.
 */
export const makeMcp = (host: McpHost) => {
  const waiting = new Map<
    string,
    { readonly connection: ConnectionId; readonly method: string } & PromiseWithResolvers<unknown>
  >();

  const request = async (
    connection: ConnectionId,
    method: string,
    params: unknown,
    signal?: AbortSignal,
  ) => {
    signal?.throwIfAborted();
    const id = `dorbs/${crypto.randomUUID()}`;
    const pending = { connection, method, ...Promise.withResolvers<unknown>() };
    waiting.set(id, pending);
    // A cancelled turn stops waiting; T3's late answer finds nothing to settle.
    signal?.addEventListener("abort", () => {
      if (waiting.delete(id)) pending.reject(new Error(`Cancelled while waiting on ${method}.`));
    });
    const frame: JsonRpcFrame = { jsonrpc: "2.0", id, method, params };
    if (!(await host.send(connection, toMessage(frame), id))) {
      waiting.delete(id);
      throw new Error(`The client is not connected, so ${method} could not be sent.`);
    }
    return pending.promise;
  };

  /** Settles the request a response answers. */
  const respond = (frame: JsonRpcFrame): void => {
    if (!("id" in frame) || typeof frame.id !== "string") return;
    const pending = waiting.get(frame.id);
    if (pending === undefined) return;
    waiting.delete(frame.id);
    if ("error" in frame)
      pending.reject(new Error(`${pending.method} failed: ${frame.error.message}`));
    else if ("result" in frame) pending.resolve(frame.result);
  };

  const fail = (failed: (connection: ConnectionId) => boolean, why: string) => {
    for (const [id, pending] of waiting) {
      if (!failed(pending.connection)) continue;
      waiting.delete(id);
      pending.reject(new Error(`${why} before the client answered ${pending.method}.`));
    }
  };

  /** Fails every request still waiting on a connection that closed. */
  const dropped = (connection: ConnectionId): void =>
    fail((on) => on === connection, "The connection closed");

  /**
   * Fails every request waiting on a connection other than the one the session now attaches, which may have restarted
   * without a close.
   */
  const attached = (connection: ConnectionId): void =>
    fail((on) => on !== connection, "The session moved to another connection");

  const connect = async (connection: ConnectionId, server: AcpMcpServer): Promise<Opened> => {
    const { connectionId } = decodeConnected(
      await request(connection, "mcp/connect", { serverId: server.serverId }),
    );
    await request(connection, "mcp/message", {
      connectionId,
      method: "initialize",
      params: {
        protocolVersion: MCP_VERSION,
        capabilities: {},
        clientInfo: { name: "dorbs", version: "0.1.0" },
      },
    });
    const initialized: JsonRpcFrame = {
      jsonrpc: "2.0",
      method: "mcp/message",
      params: { connectionId, method: "notifications/initialized" },
    };
    await host.send(connection, toMessage(initialized));
    const { tools } = decodeTools(
      await request(connection, "mcp/message", { connectionId, method: "tools/list" }),
    );
    const opened: Opened = { connection, serverId: server.serverId, connectionId, tools };
    host.saveOpened([...host.opened().filter((o) => o.serverId !== server.serverId), opened]);
    return opened;
  };

  // Calls at once share one connect.
  const opening = new Map<string, Promise<Opened>>();

  /** The server's connection on the attached connection, opened first if it has none. */
  const open = (server: AcpMcpServer): Promise<Opened> => {
    const connection = host.attached();
    if (connection === undefined) {
      return Promise.reject(
        new Error("No client is attached, so its MCP servers are out of reach."),
      );
    }
    const kept = host
      .opened()
      .find((o) => o.serverId === server.serverId && o.connection === connection);
    if (kept !== undefined) return Promise.resolve(kept);
    const key = `${connection}/${server.serverId}`;
    const started =
      opening.get(key) ?? connect(connection, server).finally(() => opening.delete(key));
    opening.set(key, started);
    return started;
  };

  const served = (server: AcpMcpServer, tool: McpTool): ServedTool => ({
    name: toolName(server, tool.name),
    description: tool.description ?? tool.name,
    parameters: tool.inputSchema,
    call: async (args, signal) => {
      const { connection, connectionId } = await open(server);
      const result = decodeCall(
        await request(
          connection,
          "mcp/message",
          { connectionId, method: "tools/call", params: { name: tool.name, arguments: args } },
          signal,
        ),
      );
      const text = resultText(result.content);
      if (result.isError === true) throw new Error(text);
      return text;
    },
  });

  const lastListed = (server: AcpMcpServer): ServedTool[] =>
    (host.opened().find((o) => o.serverId === server.serverId)?.tools ?? []).map((tool) =>
      served(server, tool),
    );

  /** The tools listed when each server was last opened, without opening any. */
  const known = (): ServedTool[] => host.servers().flatMap(lastListed);

  /** The tools of the session's servers, each opened on the attached connection; the last listed where one cannot be. */
  const tools = async (): Promise<ServedTool[]> => {
    const listed = await Promise.all(
      host.servers().map(async (server) => {
        try {
          return (await open(server)).tools.map((tool) => served(server, tool));
        } catch (error) {
          console.error(`Could not open MCP server ${server.name}`, error);
          return lastListed(server);
        }
      }),
    );
    return listed.flat();
  };

  return { respond, dropped, attached, known, tools };
};

export type Mcp = ReturnType<typeof makeMcp>;
