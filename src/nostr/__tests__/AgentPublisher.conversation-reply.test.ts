import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { NDKEvent } from "@nostr-dev-kit/ndk";
import { AgentPublisher } from "../AgentPublisher";
import type { AgentInstance } from "@/agents/types";
import type { EventContext } from "../types";

mock.module("../ndkClient", () => ({
    getNDK: mock(() => ({})),
}));

mock.module("@/utils/logger", () => ({
    logger: {
        debug: mock(),
        info: mock(),
        warn: mock(),
        error: mock(),
    },
}));

mock.module("@/services/projects", () => ({
    getProjectContext: mock(() => ({
        project: {
            tagReference: mock(() => ["a", "31933:testpubkey:test-project"]),
            pubkey: "testpubkey",
        },
        projectTag: "31933:testpubkey:test-project",
    })),
    isProjectContextInitialized: mock(() => true),
}));

const mockContext = {
    getValue: () => undefined,
    setValue: () => mockContext,
    deleteValue: () => mockContext,
};

const mockSpan = {
    addEvent: mock(),
    setAttributes: mock(),
    setAttribute: mock(),
    setStatus: mock(),
    recordException: mock(),
    end: mock(),
    isRecording: () => true,
    updateName: mock(),
    spanContext: () => ({ traceId: "test", spanId: "test", traceFlags: 0 }),
};

mock.module("@opentelemetry/api", () => ({
    createContextKey: mock((name: string) => Symbol.for(name)),
    DiagLogLevel: {
        NONE: 0,
        ERROR: 1,
        WARN: 2,
        INFO: 3,
        DEBUG: 4,
        VERBOSE: 5,
        ALL: 6,
    },
    diag: {
        setLogger: mock(() => {}),
        debug: mock(() => {}),
        error: mock(() => {}),
        warn: mock(() => {}),
        info: mock(() => {}),
    },
    SpanKind: {
        INTERNAL: 0,
        SERVER: 1,
        CLIENT: 2,
        PRODUCER: 3,
        CONSUMER: 4,
    },
    ROOT_CONTEXT: mockContext,
    context: {
        active: mock(() => mockContext),
        with: mock((_ctx: unknown, fn: () => unknown) => fn()),
    },
    propagation: {
        inject: mock(),
    },
    trace: {
        getTracer: mock(() => ({
            startActiveSpan: mock((_name: string, fn: (span: unknown) => unknown) => fn(mockSpan)),
        })),
        getActiveSpan: mock(() => null),
        setSpan: mock(() => mockContext),
    },
    SpanStatusCode: {
        OK: 1,
        ERROR: 2,
    },
    TraceFlags: {
        NONE: 0,
        SAMPLED: 1,
    },
}));

mock.module("@/telemetry/LLMSpanRegistry", () => ({
    getLLMSpanId: mock(() => null),
}));

describe("AgentPublisher conversationReply", () => {
    let capturedEvents: NDKEvent[] = [];
    let publisher: AgentPublisher;

    beforeEach(() => {
        capturedEvents = [];

        spyOn(NDKEvent.prototype, "publish").mockImplementation(function (this: NDKEvent) {
            capturedEvents.push(this);
            return Promise.resolve(new Set([{ url: "ws://localhost:7777" } as any]));
        });

        const mockAgentInstance = {
            slug: "hephaestus",
            pubkey: "test-agent-pubkey",
            sign: mock((_event: NDKEvent) => Promise.resolve()),
            projectTag: "31933:testpubkey:test-project",
        } as unknown as AgentInstance;

        publisher = new AgentPublisher(mockAgentInstance);
    });

    afterEach(() => {
        capturedEvents = [];
    });

    it("publishes a targeted in-thread reply without completion status", async () => {
        const context: EventContext = {
            conversationId: "conversation-id-123",
            triggeringEvent: {
                id: "triggering-event-id",
                pubkey: "athena-pubkey",
                tags: [],
            } as any,
            rootEvent: { id: "root-event-id" },
            ralNumber: 3,
        };

        const eventId = await publisher.conversationReply(
            {
                recipient: "athena-pubkey",
                content: "Please review the patch plan.",
                replyToEventId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            },
            context
        );

        expect(eventId).toBeDefined();
        expect(capturedEvents).toHaveLength(1);

        const event = capturedEvents[0];
        expect(event.content).toBe("Please review the patch plan.");
        expect(event.tags).toContainEqual(["p", "athena-pubkey"]);
        expect(event.tags).toContainEqual([
            "e",
            "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        ]);
        expect(event.tags.some((tag) => tag[0] === "status")).toBe(false);
    });
});
