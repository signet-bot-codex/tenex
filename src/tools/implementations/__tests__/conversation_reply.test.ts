import { beforeEach, describe, expect, it, mock } from "bun:test";
import type { ToolExecutionContext } from "@/tools/types";
import { createConversationReplyTool } from "../conversation_reply";

mock.module("@/utils/logger", () => ({
    logger: {
        info: () => {},
        debug: () => {},
        warn: () => {},
        error: () => {},
    },
}));

describe("conversation_reply tool", () => {
    const AGENT_PUBKEY = "hephaestus-pubkey";
    const OTHER_AGENT_PUBKEY = "athena-pubkey";
    const TARGET_EVENT_ID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const REPLY_EVENT_ID = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    let mockConversationReply: ReturnType<typeof mock>;

    function createContext(overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
        mockConversationReply = mock().mockResolvedValue(REPLY_EVENT_ID);

        return {
            agent: {
                name: "Hephaestus",
                slug: "hephaestus",
                pubkey: AGENT_PUBKEY,
                llmConfig: "test-model",
            } as any,
            conversationId: "conversation-1",
            triggeringEvent: {
                id: "triggering-event-id",
                pubkey: OTHER_AGENT_PUBKEY,
                tags: [],
            } as any,
            agentPublisher: {
                conversationReply: mockConversationReply,
            } as any,
            ralNumber: 7,
            projectBasePath: "/tmp/test",
            workingDirectory: "/tmp/test",
            currentBranch: "main",
            getConversation: () =>
                ({
                    metadata: {},
                    getRootEventId: () => "root-event-id",
                    getAllMessages: () => [
                        {
                            eventId: TARGET_EVENT_ID,
                            messageType: "text",
                            pubkey: OTHER_AGENT_PUBKEY,
                            content: "Please review the patch.",
                        },
                    ],
                }) as any,
            ...overrides,
        } as ToolExecutionContext;
    }

    beforeEach(() => {
        mockConversationReply = mock().mockResolvedValue(REPLY_EVENT_ID);
    });

    it("publishes an in-thread reply to the target message author", async () => {
        const context = createContext();
        const tool = createConversationReplyTool(context);

        const result = await tool.execute({
            reply_to_event_id: TARGET_EVENT_ID,
            message: "I disagree on the routing guard.",
        });

        expect(result).toEqual({
            success: true,
            message: "Reply sent in the current conversation thread.",
            replyEventId: REPLY_EVENT_ID,
            replyToEventId: TARGET_EVENT_ID,
            recipientPubkey: OTHER_AGENT_PUBKEY,
        });

        expect(mockConversationReply).toHaveBeenCalledWith(
            {
                recipient: OTHER_AGENT_PUBKEY,
                content: "I disagree on the routing guard.",
                replyToEventId: TARGET_EVENT_ID,
            },
            expect.objectContaining({
                conversationId: "conversation-1",
                ralNumber: 7,
                rootEvent: { id: "root-event-id" },
            })
        );
    });

    it("rejects events that are not in the current conversation", async () => {
        const context = createContext({
            getConversation: () =>
                ({
                    metadata: {},
                    getRootEventId: () => "root-event-id",
                    getAllMessages: () => [],
                }) as any,
        });
        const tool = createConversationReplyTool(context);

        await expect(
            tool.execute({
                reply_to_event_id: TARGET_EVENT_ID,
                message: "Hello",
            })
        ).rejects.toThrow(
            `Event ${TARGET_EVENT_ID} is not a text message in the current conversation. conversation_reply only targets existing in-thread messages.`
        );
    });

    it("rejects replies to the caller's own message", async () => {
        const context = createContext({
            getConversation: () =>
                ({
                    metadata: {},
                    getRootEventId: () => "root-event-id",
                    getAllMessages: () => [
                        {
                            eventId: TARGET_EVENT_ID,
                            messageType: "text",
                            pubkey: AGENT_PUBKEY,
                            content: "My own message",
                        },
                    ],
                }) as any,
        });
        const tool = createConversationReplyTool(context);

        await expect(
            tool.execute({
                reply_to_event_id: TARGET_EVENT_ID,
                message: "Hello",
            })
        ).rejects.toThrow(
            "conversation_reply cannot target your own message. Reply to another participant's event."
        );
    });
});
