import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { createCliContext } from "../src/cli/context.ts";
import { registerMessageCommand } from "../src/cli/message-command.ts";
import { handleMessageList } from "../src/cli/message-read-actions.ts";
import { fetchChannelHistory, fetchThread } from "../src/slack/messages.ts";
import { withEnvironment } from "./helpers/environment.ts";

describe("channel history", () => {
  const channelId = "C12345678";
  const stamp = (n: number) => `1800000000.${String(n).padStart(6, "0")}`;

  test("message list resumes a 28-post backlog with unchanged bounds and exact timestamps", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-slack-pages-"));
    const ctx = createCliContext();
    const posts = Array.from({ length: 28 }, (_, i) => ({ ts: stamp(28 - i), text: "alert" }));
    const cursors = [undefined, "older+10=", "older+20="];
    const client = {
      async api(method: string, params: Record<string, unknown>) {
        expect(method).toBe("conversations.history");
        expect(params).toMatchObject({
          channel: channelId,
          limit: 10,
          oldest: stamp(0),
          latest: stamp(29),
        });
        const page = cursors.indexOf(params.cursor as string | undefined);
        expect(page).toBeGreaterThanOrEqual(0);
        return {
          messages: posts.slice(page * 10, page * 10 + 10),
          has_more: page < 2,
          response_metadata: { next_cursor: cursors[page + 1] ?? "" },
        };
      },
    };
    ctx.getClientForWorkspace = async () => ({
      client: client as never,
      auth: { auth_type: "standard", token: "fixture" },
    });
    const { log } = console;
    const { exitCode } = process;
    try {
      await withEnvironment({ XDG_RUNTIME_DIR: dir }, async () => {
        let cursor: string | undefined;
        for (let i = 0; i < 3; i++) {
          const program = new Command().exitOverride();
          registerMessageCommand({ program, ctx });
          let output = "";
          console.log = (line: string) => {
            output = line;
          };
          const args = [
            "message",
            "list",
            channelId,
            "--limit",
            "10",
            "--oldest",
            stamp(0),
            "--latest",
            stamp(29),
          ];
          if (cursor) {
            args.push("--cursor", cursor);
          }
          await program.parseAsync(args, { from: "user" });
          const page = JSON.parse(output);
          expect(page.channel_id).toBe(channelId);
          expect(page.messages.map((m: { ts: string }) => m.ts)).toEqual(
            posts
              .slice(i * 10, i * 10 + 10)
              .reverse()
              .map((m) => m.ts),
          );
          expect(page.has_more).toBe(i < 2);
          expect(page.next_cursor).toBe(cursors[i + 1]);
          cursor = page.next_cursor;
        }
      });
    } finally {
      console.log = log;
      process.exitCode = exitCode;
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("raw reads preserve Slack fields and pagination without file lookups or rendering", async () => {
    const post = {
      ts: stamp(1),
      text: `Critical <@U12345678> ${"a".repeat(8100)}`,
      blocks: [{ type: "section", text: { type: "plain_text", text: "Service down" } }],
      attachments: [{ color: "danger", fields: [{ title: "Alert", value: null }] }],
      files: [{ id: "F12345678", size: 0, empty: [], extra: { preview: "" } }],
    };
    const reply = { ts: stamp(2), thread_ts: stamp(1), text: "", files: post.files };
    const ctx = createCliContext();
    const calls: string[] = [];
    const client = {
      async api(method: string) {
        calls.push(method);
        if (method === "conversations.replies") {
          return { messages: [post, reply] };
        }
        if (method === "conversations.info") {
          return { channel: { name: "alerts" } };
        }
        if (method === "search.messages") {
          return { messages: { matches: [{ channel: { id: channelId } }] } };
        }
        return { messages: [post], has_more: true, response_metadata: { next_cursor: "older" } };
      },
    };
    ctx.assertWorkspaceSpecifiedForChannelNames = async () => {};
    ctx.getClientForWorkspace = async () => ({
      client: client as never,
      auth: { auth_type: "standard", token: "fixture" },
      workspace_url: "https://example.slack.com",
    });
    const { log } = console;
    const { exitCode } = process;
    async function read(...args: string[]) {
      const program = new Command().exitOverride();
      registerMessageCommand({ program, ctx });
      let output = "";
      console.log = (line: string) => {
        output = line;
      };
      await program.parseAsync(["message", ...args, "--raw", "--max-body-chars", "1"], {
        from: "user",
      });
      return JSON.parse(output);
    }
    try {
      expect(await read("list", "#alerts")).toEqual({
        workspace_url: "https://example.slack.com",
        channel_id: channelId,
        channel_name: "alerts",
        messages: [post],
        has_more: true,
        next_cursor: "older",
      });
      expect((await read("get", channelId, "--ts", stamp(1))).message).toEqual(post);
      expect((await read("list", channelId, "--thread-ts", stamp(1))).messages).toEqual([
        post,
        reply,
      ]);
      expect(calls).not.toContain("files.info");
      await expect(
        handleMessageList({
          ctx,
          targetInput: "#other",
          options: { raw: true, maxBodyChars: "8000" },
        }),
      ).rejects.toThrow("could not be verified");
    } finally {
      console.log = log;
      process.exitCode = exitCode;
    }
  });

  test("a continuation, not page length, determines completion", async () => {
    for (const messages of [[], [{ ts: stamp(1) }]]) {
      const client = {
        api: async () => ({ messages, response_metadata: { next_cursor: "more" } }),
      };
      const page = await fetchChannelHistory(client as never, { channelId });
      expect(page).toMatchObject({ has_more: true, next_cursor: "more" });
    }
    const client = { api: async () => ({ messages: [], has_more: false }) };
    expect(await fetchChannelHistory(client as never, { channelId })).toMatchObject({
      messages: [],
      has_more: false,
    });
  });

  test("rejects malformed or stalled pages instead of reporting successful completion", async () => {
    for (const response of [
      { has_more: false },
      { messages: [] },
      { messages: [null], has_more: false },
      { messages: [{ ts: 123 }], has_more: false },
      { messages: [], has_more: true },
      { messages: [], has_more: false, response_metadata: { next_cursor: "more" } },
      { messages: [], has_more: true, response_metadata: { next_cursor: "current" } },
    ]) {
      const client = { api: async () => response };
      await expect(
        fetchChannelHistory(client as never, { channelId, cursor: "current" }),
      ).rejects.toThrow("conversations.history");
    }
  });

  test("filtered history resumes within the page without skipping a match", async () => {
    const match = (n: number) => ({ ts: stamp(n), reactions: [{ name: "eyes" }] });
    const client = {
      async api(_: string, params: Record<string, unknown>) {
        if (params.latest === stamp(2)) {
          return { messages: [match(1)], has_more: false };
        }
        if (params.cursor === "next") {
          return { messages: [match(2), match(1)], has_more: false };
        }
        return {
          messages: [match(4), { ts: stamp(3) }],
          has_more: true,
          response_metadata: { next_cursor: "next" },
        };
      },
    };
    const query = { channelId, oldest: stamp(0), withReactions: ["eyes"], limit: 2 };
    const first = await fetchChannelHistory(client as never, query);
    expect(first.messages.map((m) => m.ts)).toEqual([stamp(2), stamp(4)]);
    expect(first.has_more).toBe(true);
    expect(first.next_cursor).toBeUndefined();
    expect(first.next_latest).toBe(stamp(2));
    const last = await fetchChannelHistory(client as never, {
      ...query,
      latest: first.next_latest,
    });
    expect(last.messages.map((m) => m.ts)).toEqual([stamp(1)]);
    expect(last.has_more).toBe(false);
  });

  test("filtered history fails on a cursor cycle instead of returning partial matches", async () => {
    const cursors = ["a", "b", "a"];
    const client = {
      api: async () => ({
        messages: [],
        has_more: true,
        response_metadata: { next_cursor: cursors.shift() },
      }),
    };
    await expect(
      fetchChannelHistory(client as never, {
        channelId,
        oldest: stamp(0),
        withReactions: ["eyes"],
      }),
    ).rejects.toThrow("Repeated conversations.history cursor");
  });

  test("thread and blank cursors fail before client selection", async () => {
    const ctx = createCliContext();
    ctx.getClientForWorkspace = async () => {
      throw new Error("Unexpected client selection");
    };
    const link = "https://example.slack.com/archives/C12345678/p1800000000000001";
    for (const [targetInput, options] of [
      [channelId, { cursor: " " }],
      [channelId, { cursor: "c", ts: stamp(1) }],
      [channelId, { cursor: "c", threadTs: stamp(1) }],
      [link, { cursor: "c" }],
    ] as const) {
      await expect(
        handleMessageList({ ctx, targetInput, options: { ...options, maxBodyChars: "8000" } }),
      ).rejects.toThrow("--cursor");
    }
  });
});

describe("fetchThread", () => {
  test("returns the thread root and replies in chronological order", async () => {
    const calls: { method: string; params: Record<string, unknown> }[] = [];
    const client = {
      api: async (method: string, params: Record<string, unknown>) => {
        calls.push({ method, params });
        return {
          messages: [
            { ts: "2.000002", thread_ts: "1.000001", text: "reply", user: "U22222222" },
            { ts: "1.000001", text: "root", user: "U11111111" },
          ],
        };
      },
    };

    const messages = await fetchThread(client as never, {
      channelId: "C12345678",
      threadTs: "1.000001",
    });

    expect(calls).toEqual([
      {
        method: "conversations.replies",
        params: {
          channel: "C12345678",
          ts: "1.000001",
          limit: 200,
          cursor: undefined,
          include_all_metadata: undefined,
        },
      },
    ]);
    expect(messages.map(({ ts, text }) => ({ ts, text }))).toEqual([
      { ts: "1.000001", text: "root" },
      { ts: "2.000002", text: "reply" },
    ]);
  });
});
