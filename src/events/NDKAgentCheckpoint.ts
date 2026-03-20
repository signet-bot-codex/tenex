import { NDKKind } from "@/nostr/kinds";
import type NDK from "@nostr-dev-kit/ndk";
import { NDKEvent, type NDKRawEvent } from "@nostr-dev-kit/ndk";
import { z } from "zod";

const MAX_LIST_ITEMS = 8;

const checkpointTextSchema = z.string().trim().min(1);

export const AgentCheckpointContentSchema = z.object({
    pendingWork: z.array(checkpointTextSchema).max(MAX_LIST_ITEMS).default([]),
    openQuestions: z.array(checkpointTextSchema).max(MAX_LIST_ITEMS),
    resumeContext: checkpointTextSchema.optional(),
    ext: z.record(z.string(), z.unknown()).optional(),
}).superRefine((value, context) => {
    if (
        value.pendingWork.length === 0
        && value.openQuestions.length === 0
        && !value.resumeContext
    ) {
        context.addIssue({
            code: z.ZodIssueCode.custom,
            message: "Checkpoint must include pendingWork, openQuestions, or resumeContext.",
        });
    }
});

export type AgentCheckpointContent = z.infer<typeof AgentCheckpointContentSchema>;

export class NDKAgentCheckpoint extends NDKEvent {
    static kind = NDKKind.AgentCheckpoint;
    static kinds = [NDKKind.AgentCheckpoint];

    constructor(ndk?: NDK, event?: NDKEvent | NDKRawEvent) {
        super(ndk, event);
        this.kind ??= NDKKind.AgentCheckpoint;
    }

    static from(event: NDKEvent): NDKAgentCheckpoint {
        return new NDKAgentCheckpoint(event.ndk, event);
    }

    get identifier(): string | undefined {
        return this.tagValue("d");
    }

    set identifier(value: string | undefined) {
        this.removeTag("d");
        if (value !== undefined) {
            this.tags.push(["d", value]);
        }
    }

    get projectReference(): string | undefined {
        return this.tagValue("a");
    }

    set projectReference(value: string | undefined) {
        this.removeTag("a");
        if (value) {
            this.tags.push(["a", value]);
        }
    }

    get projectAddress(): string | undefined {
        return this.projectReference;
    }

    set projectAddress(value: string | undefined) {
        this.projectReference = value;
    }

    get components(): string[] {
        return this.tags
            .filter((tag) => tag[0] === "t" && tag[1])
            .map((tag) => tag[1]);
    }

    set components(values: string[]) {
        this.tags = this.tags.filter((tag) => tag[0] !== "t");
        for (const value of values) {
            if (value.trim().length > 0) {
                this.tags.push(["t", value.trim()]);
            }
        }
    }

    get checkpoint(): AgentCheckpointContent {
        return AgentCheckpointContentSchema.parse(JSON.parse(this.content));
    }

    set checkpoint(value: AgentCheckpointContent) {
        this.content = JSON.stringify(AgentCheckpointContentSchema.parse(value));
    }
}
