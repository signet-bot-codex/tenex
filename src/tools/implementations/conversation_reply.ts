import type { ToolExecutionContext } from "@/tools/types";
import { createEventContext } from "@/services/event-context";
import type { AISdkTool } from "@/tools/types";
import { isHexPrefix, resolvePrefixToId } from "@/utils/nostr-entity-parser";
import { tool } from "ai";
import { nip19 } from "nostr-tools";
import { z } from "zod";

function normalizeEventId(input: string): string | null {
    const trimmed = input.trim();
    const cleaned = trimmed.startsWith("nostr:") ? trimmed.slice(6) : trimmed;

    if (/^[0-9a-f]{64}$/i.test(cleaned)) {
        return cleaned.toLowerCase();
    }

    if (isHexPrefix(cleaned)) {
        return resolvePrefixToId(cleaned);
    }

    try {
        const decoded = nip19.decode(cleaned);
        if (decoded.type === "note") {
            return (decoded.data as string).toLowerCase();
        }
        if (decoded.type === "nevent") {
            return (decoded.data as { id: string }).id.toLowerCase();
        }
    } catch {
        // Fall through to invalid input handling below.
    }

    return null;
}

const conversationReplySchema = z.object({
    reply_to_event_id: z
        .string()
        .describe(
            "The event ID you are replying to in the current conversation. Accepts full 64-char hex IDs, 12-character hex prefixes from conversation transcripts, and note1.../nevent1... formats."
        ),
    message: z
        .string()
        .describe("The in-thread reply to send to the author of that event"),
});

type ConversationReplyInput = z.infer<typeof conversationReplySchema>;

interface ConversationReplyOutput {
    success: boolean;
    message: string;
    replyEventId: string;
    replyToEventId: string;
    recipientPubkey: string;
}

async function executeConversationReply(
    input: ConversationReplyInput,
    context: ToolExecutionContext
): Promise<ConversationReplyOutput> {
    const conversation = context.getConversation();
    if (!conversation) {
        throw new Error("conversation_reply requires an active conversation context.");
    }

    const replyToEventId = normalizeEventId(input.reply_to_event_id);
    if (!replyToEventId) {
        throw new Error(
            `Could not resolve event ID "${input.reply_to_event_id}". Expected 64-char hex, 12-char hex prefix, or note1/nevent1 format.`
        );
    }

    const targetMessage = conversation
        .getAllMessages()
        .find((entry) => entry.eventId === replyToEventId && entry.messageType === "text");

    if (!targetMessage) {
        throw new Error(
            `Event ${replyToEventId} is not a text message in the current conversation. conversation_reply only targets existing in-thread messages.`
        );
    }

    if (targetMessage.pubkey === context.agent.pubkey) {
        throw new Error("conversation_reply cannot target your own message. Reply to another participant's event.");
    }

    const eventContext = createEventContext(context);
    const replyEventId = await context.agentPublisher.conversationReply(
        {
            recipient: targetMessage.pubkey,
            content: input.message,
            replyToEventId,
        },
        eventContext
    );

    return {
        success: true,
        message: "Reply sent in the current conversation thread.",
        replyEventId,
        replyToEventId,
        recipientPubkey: targetMessage.pubkey,
    };
}

export function createConversationReplyTool(context: ToolExecutionContext): AISdkTool {
    const aiTool = tool({
        description:
            "Reply to a specific existing message in the current conversation thread. " +
            "Use this to address another participant already in the thread without creating a delegation.",
        inputSchema: conversationReplySchema,
        execute: async (input: ConversationReplyInput) => {
            return await executeConversationReply(input, context);
        },
    });

    Object.defineProperty(aiTool, "transcriptArgsToInclude", {
        value: [{ key: "reply_to_event_id" }],
        enumerable: false,
        configurable: true,
    });

    Object.defineProperty(aiTool, "hasSideEffects", {
        value: true,
        enumerable: false,
        configurable: true,
    });

    return aiTool as AISdkTool;
}
