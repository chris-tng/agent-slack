import type { CliContext } from "./context.ts";
import {
  fetchRawMessage,
  fetchThread,
  fetchChannelHistory,
  summarizeMessage,
  toCompactMessage,
} from "../slack/messages.ts";
import { pruneEmpty } from "../lib/compact-json.ts";
import { getString } from "../lib/object-type-guards.ts";
import { parseMsgTarget } from "./targets.ts";
import { normalizeChannelInput, resolveChannelId, resolveChannelName } from "../slack/channels.ts";
import { downloadMessageFiles } from "./message-file-downloads.ts";
import { warnOnTruncatedSlackUrl } from "./message-url-warning.ts";
import { getThreadSummary, toThreadListMessage } from "./message-thread-info.ts";
import type { MessageCommandOptions } from "./message-actions.ts";
import {
  parseLimit,
  parseReactionFilters,
  requireOldestWhenReactionFiltersUsed,
} from "./message-actions.ts";
import {
  collectReferencedUserIds,
  resolveUsersById,
  toReferencedUsers,
} from "../slack/user-cache.ts";

type ReadInput = { ctx: CliContext; targetInput: string; options: MessageCommandOptions };

export function handleMessageGet(input: ReadInput) {
  return readMessages(input, "get");
}

export function handleMessageList(input: ReadInput) {
  return readMessages(input, "list");
}

async function readMessages(
  { ctx, targetInput, options }: ReadInput,
  mode: "get" | "list",
): Promise<Record<string, unknown>> {
  const target = parseMsgTarget(targetInput);
  if (target.kind === "user") {
    throw new Error(
      `message ${mode} does not support user ID targets. Use a channel name, channel ID, or message URL.`,
    );
  }
  const urlRef = target.kind === "url" ? target.ref : undefined;
  const workspaceUrl = urlRef?.workspace_url ?? ctx.effectiveWorkspaceUrl(options.workspace);
  const ts = urlRef?.message_ts ?? options.ts?.trim();
  const threadTs = options.threadTs?.trim();
  const history = mode === "list" && !ts && !threadTs;
  const { cursor } = options;
  if (mode === "get" && !ts) {
    throw new Error('When targeting a channel, you must pass --ts "<seconds>.<micros>"');
  }
  if (cursor !== undefined) {
    if (!cursor.trim()) {
      throw new Error("--cursor must not be blank");
    }
    if (!history) {
      throw new Error("--cursor is only supported for channel history, not threads");
    }
  }
  const withReactions = parseReactionFilters(options.withReaction);
  const withoutReactions = parseReactionFilters(options.withoutReaction);
  const hasReactionFilters = withReactions.length > 0 || withoutReactions.length > 0;
  if (!history && hasReactionFilters) {
    throw new Error("Reaction filters are only supported for channel history mode (not threads)");
  }
  if (urlRef) {
    warnOnTruncatedSlackUrl(urlRef);
  }
  return ctx.withAutoRefresh({
    workspaceUrl,
    work: async () => {
      if (target.kind !== "url") {
        await ctx.assertWorkspaceSpecifiedForChannelNames({
          workspaceUrl,
          channels: [target.channel],
        });
      }
      const { client, auth, workspace_url } = await ctx.getClientForWorkspace(workspaceUrl);
      const channelId =
        target.kind === "url"
          ? target.ref.channel_id
          : await resolveChannelId(client, target.channel);
      const includeReactions = Boolean(options.includeReactions);
      const envelope = { workspace_url, channel_id: channelId };
      let rows: Record<string, unknown>[];
      let pagination = {};
      if (history) {
        let channelName: string | undefined;
        if (
          options.raw &&
          target.kind !== "url" &&
          normalizeChannelInput(target.channel).kind === "name"
        ) {
          channelName = await resolveChannelName(client, channelId);
          if (channelName !== normalizeChannelInput(target.channel).value) {
            throw new Error("Channel name could not be verified");
          }
        }
        const { messages, ...page } = await fetchChannelHistory(client, {
          channelId,
          limit: parseLimit(options.limit),
          cursor,
          latest: options.latest?.trim(),
          oldest: requireOldestWhenReactionFiltersUsed({
            oldest: options.oldest,
            withReactions,
            withoutReactions,
          }),
          includeReactions: includeReactions || hasReactionFilters,
          withReactions,
          withoutReactions,
        });
        if (options.raw) {
          return { ...envelope, channel_name: channelName, ...page, messages };
        }
        rows = messages;
        pagination = page;
      } else {
        const getMessage = () =>
          fetchRawMessage(client, {
            ref: urlRef ?? {
              workspace_url: workspace_url ?? workspaceUrl ?? "",
              channel_id: channelId,
              message_ts: ts!,
              thread_ts_hint: threadTs || undefined,
              raw: targetInput,
            },
            includeReactions,
          });
        if (mode === "get") {
          const message = await getMessage();
          if (options.raw) {
            return { ...envelope, message };
          }
          rows = [message];
        } else {
          let rootTs = threadTs;
          if (urlRef || !rootTs) {
            const message = await getMessage();
            rootTs = getString(message.thread_ts) ?? ts!;
          }
          rows = await fetchThread(client, { channelId, threadTs: rootTs, includeReactions });
          if (options.raw) {
            return { ...envelope, messages: rows };
          }
        }
      }

      const messages = [];
      for (const row of rows) {
        messages.push(await summarizeMessage(client, { channelId, msg: row }));
      }
      const thread =
        mode === "get" ? await getThreadSummary(client, { channelId, msg: messages[0]! }) : null;
      const downloadedPaths = await downloadMessageFiles({ auth, messages });
      const maxBodyChars = Number.parseInt(options.maxBodyChars, 10);
      const referencedUserIds = collectReferencedUserIds(messages, { includeReactions });
      const usersById =
        options.resolveUsers || options.refreshUsers
          ? await resolveUsersById({
              client,
              workspaceUrl: workspace_url ?? workspaceUrl ?? "",
              userIds: referencedUserIds,
              forceRefresh: Boolean(options.refreshUsers),
            })
          : new Map();
      const referenced_users = toReferencedUsers(referencedUserIds, usersById);
      const compact = messages.map((m) =>
        toCompactMessage(m, { maxBodyChars, includeReactions, downloadedPaths }),
      );
      if (history) {
        return {
          channel_id: channelId,
          ...pagination,
          messages: compact.map((m) => pruneEmpty(m)),
          ...pruneEmpty({ referenced_users }),
        };
      }
      return pruneEmpty(
        mode === "get"
          ? { message: compact[0], thread, referenced_users }
          : { messages: compact.map(toThreadListMessage), referenced_users },
      ) as Record<string, unknown>;
    },
  });
}
