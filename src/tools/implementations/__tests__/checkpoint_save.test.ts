import { beforeEach, describe, expect, it, mock } from "bun:test";

const mockSaveCheckpoint = mock(async () => ({
    schemaVersion: 1,
    addressableRef: "34130:agent-pubkey:test-project",
    projectAddress: "31933:owner:test-project",
    eventId: "checkpoint-event-1",
    createdAt: 123,
    payload: {
        pendingWork: ["Ship it"],
        openQuestions: [],
        resumeContext: "Current state is stable.",
    },
}));

type PendingReferences = {
    delegations: string[];
    addressableEvents: string[];
};

const pendingReferences = new Map<string, PendingReferences>();

function getRegistryKey(agentPubkey: string, conversationId: string): string {
    return `${agentPubkey}:${conversationId}`;
}

function getOrCreateReferences(agentPubkey: string, conversationId: string): PendingReferences {
    const key = getRegistryKey(agentPubkey, conversationId);
    const existing = pendingReferences.get(key);
    if (existing) {
        return existing;
    }

    const created: PendingReferences = {
        delegations: [],
        addressableEvents: [],
    };
    pendingReferences.set(key, created);
    return created;
}

const mockRegisterAddressable = mock((
    agentPubkey: string,
    conversationId: string,
    addressableRef: string
) => {
    getOrCreateReferences(agentPubkey, conversationId).addressableEvents.push(addressableRef);
});

mock.module("@/services/checkpoints", () => ({
    AgentCheckpointService: class {
        saveCheckpoint = mockSaveCheckpoint;
    },
}));

mock.module("@/services/projects", () => ({
    getProjectContext: () => ({
        project: { tagId: () => "31933:owner:test-project" },
        agentRegistry: { getMetadataPath: () => "/tmp/test-project" },
    }),
}));

mock.module("@/services/ral", () => ({
    RALRegistry: class {},
    PendingDelegationsRegistry: {
        register: (agentPubkey: string, conversationId: string, eventId: string) => {
            getOrCreateReferences(agentPubkey, conversationId).delegations.push(eventId);
        },
        consume: (agentPubkey: string, conversationId: string) => {
            const refs = getOrCreateReferences(agentPubkey, conversationId);
            const delegations = [...refs.delegations];
            refs.delegations = [];
            return delegations;
        },
        registerAddressable: mockRegisterAddressable,
        consumeAddressable: (agentPubkey: string, conversationId: string) => {
            const refs = getOrCreateReferences(agentPubkey, conversationId);
            const addressableEvents = [...refs.addressableEvents];
            refs.addressableEvents = [];
            return addressableEvents;
        },
        peek: (agentPubkey: string, conversationId: string) =>
            [...getOrCreateReferences(agentPubkey, conversationId).delegations],
        peekAddressable: (agentPubkey: string, conversationId: string) =>
            [...getOrCreateReferences(agentPubkey, conversationId).addressableEvents],
        clear: () => {
            pendingReferences.clear();
        },
        get size() {
            return pendingReferences.size;
        },
    },
}));

mock.module("@/utils/logger", () => ({
    logger: {
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
    },
}));

const { createCheckpointSaveTool } = await import("../checkpoint_save");

describe("checkpoint_save tool", () => {
    const mockContext = {
        agent: {
            name: "TestAgent",
            slug: "test-agent",
            pubkey: "agent-pubkey",
            sign: mock(() => Promise.resolve()),
        },
        conversationId: "conversation-123",
        workingDirectory: "/tmp/test-project",
        projectBasePath: "/tmp/test-project",
        currentBranch: "codex/agent-checkpoint-v1",
        triggeringEvent: {},
        getConversation: () => undefined,
        agentPublisher: {},
        ralNumber: 1,
    } as any;

    beforeEach(() => {
        mockSaveCheckpoint.mockClear();
        mockRegisterAddressable.mockClear();
        pendingReferences.clear();
    });

    it("saves a checkpoint and returns the addressable reference", async () => {
        const tool = createCheckpointSaveTool(mockContext);

        const result = await (tool as any).execute({
            pendingWork: ["Ship it"],
            openQuestions: ["What still needs review?"],
            resumeContext: "Current state is stable.",
            components: ["relay", "prompt"],
        });

        expect(result.success).toBe(true);
        expect(result.checkpointId).toBe("checkpoint-event-1");
        expect(result.referencedAddressableEvents).toEqual(["34130:agent-pubkey:test-project"]);
        expect(mockSaveCheckpoint).toHaveBeenCalledWith(
            mockContext.agent,
            expect.anything(),
            expect.objectContaining({
                pendingWork: ["Ship it"],
                openQuestions: ["What still needs review?"],
                resumeContext: "Current state is stable.",
                components: ["relay", "prompt"],
                ext: {
                    tenex: {
                        source: "checkpoint_save",
                        conversationId: "conversation-123",
                        currentBranch: "codex/agent-checkpoint-v1",
                    },
                },
            })
        );
        expect(mockRegisterAddressable).toHaveBeenCalledWith(
            "agent-pubkey",
            "conversation-123",
            "34130:agent-pubkey:test-project"
        );
    });
});
