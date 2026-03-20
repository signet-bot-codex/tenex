import type { AgentCheckpointContent } from "@/events/NDKAgentCheckpoint";

export const AGENT_CHECKPOINT_VERSION = 1 as const;
export const AGENT_CHECKPOINT_KIND = 34130 as const;

export interface AgentCheckpointTenexExtension {
    source?: "checkpoint_save" | "scratchpad";
    conversationId?: string;
    currentBranch?: string;
    scratchpadUpdatedAt?: number;
    reason?: string;
}

export type AgentCheckpointPayload = Omit<AgentCheckpointContent, "ext"> & {
    ext?: {
        tenex?: AgentCheckpointTenexExtension;
        [key: string]: unknown;
    };
};

export interface SaveAgentCheckpointInput {
    agentPubkey: string;
    projectAddress: string;
    pendingWork?: string[];
    openQuestions?: string[];
    resumeContext?: string;
    components?: string[];
    ext?: AgentCheckpointPayload["ext"];
}

export interface StoredAgentCheckpoint {
    schemaVersion: typeof AGENT_CHECKPOINT_VERSION;
    addressableRef: string;
    projectAddress: string;
    eventId?: string;
    createdAt: number;
    publishedAt?: number;
    payload: AgentCheckpointPayload;
    components?: string[];
}
