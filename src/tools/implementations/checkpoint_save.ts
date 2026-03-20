import type { AISdkTool, ToolExecutionContext } from "@/tools/types";
import { AgentCheckpointService } from "@/services/checkpoints";
import { getProjectContext } from "@/services/projects";
import { PendingDelegationsRegistry } from "@/services/ral";
import { logger } from "@/utils/logger";
import { tool } from "ai";
import { z } from "zod";

const checkpointSaveSchema = z.object({
    pendingWork: z
        .array(z.string())
        .default([])
        .describe("Short bullet items describing the work that still needs to happen next."),
    openQuestions: z
        .array(z.string())
        .default([])
        .describe("Short unresolved questions, blockers, or decisions that still need answers."),
    resumeContext: z
        .string()
        .optional()
        .describe("A compact factual summary of the current state to resume from. No chain-of-thought."),
    components: z
        .array(z.string())
        .default([])
        .describe("Optional component or topic tags for this checkpoint, such as relay, auth, or prompts."),
}).refine(
    (value) =>
        value.pendingWork.length > 0
        || value.openQuestions.length > 0
        || (typeof value.resumeContext === "string" && value.resumeContext.trim().length > 0),
    {
        message: "Provide at least one of pendingWork, openQuestions, or resumeContext.",
    }
);

type CheckpointSaveInput = z.infer<typeof checkpointSaveSchema>;
type CheckpointSaveOutput = {
    success: boolean;
    checkpointId: string;
    referencedAddressableEvents: string[];
};

async function executeCheckpointSave(
    input: CheckpointSaveInput,
    context: ToolExecutionContext
): Promise<CheckpointSaveOutput> {
    const projectContext = getProjectContext();
    const checkpointService = new AgentCheckpointService(projectContext.agentRegistry.getMetadataPath());
    const savedCheckpoint = await checkpointService.saveCheckpoint(context.agent, projectContext.project, {
        pendingWork: input.pendingWork,
        openQuestions: input.openQuestions,
        resumeContext: input.resumeContext,
        components: input.components,
        ext: {
            tenex: {
                source: "checkpoint_save",
                conversationId: context.conversationId,
                currentBranch: context.currentBranch,
            },
        },
    });

    PendingDelegationsRegistry.registerAddressable(
        context.agent.pubkey,
        context.conversationId,
        savedCheckpoint.addressableRef
    );

    logger.info("[checkpoint_save] Saved checkpoint", {
        agent: context.agent.slug,
        checkpointId: savedCheckpoint.eventId?.substring(0, 12),
        conversationId: context.conversationId.substring(0, 12),
    });

    return {
        success: true,
        checkpointId: savedCheckpoint.eventId ?? savedCheckpoint.addressableRef,
        referencedAddressableEvents: [savedCheckpoint.addressableRef],
    };
}

export function createCheckpointSaveTool(context: ToolExecutionContext): AISdkTool {
    return tool({
        description: `Save a compact cross-session checkpoint for your current project. Use this when you have meaningful pending work, open questions, or resume context that should survive conversation boundaries or daemon restarts.

Keep checkpoint content concise, factual, and operational:
- Good: pending tasks, blockers, unanswered questions, current branch/state
- Bad: chain-of-thought, speculative reasoning, secrets, raw file paths

Checkpoint content is published as a replaceable Nostr event and mirrored into local project state.`,
        inputSchema: checkpointSaveSchema,
        execute: (input) => executeCheckpointSave(input, context),
    }) as AISdkTool;
}
