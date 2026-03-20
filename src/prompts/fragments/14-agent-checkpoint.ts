import type { AgentCheckpointPayload } from "@/services/checkpoints";
import type { PromptFragment } from "../core/types";

const APPROX_MAX_TOKENS = 500;
const APPROX_MAX_CHARS = APPROX_MAX_TOKENS * 4;
const MAX_RESUME_CONTEXT_LENGTH = 1200;
const MAX_LIST_ITEMS = 4;
const MAX_LIST_ITEM_LENGTH = 140;
const ELLIPSIS = "...";

interface AgentCheckpointArgs {
    checkpoint: AgentCheckpointPayload;
}

function sanitizeForPrompt(value: string | undefined, maxLength: number): string {
    const sanitized = (value ?? "")
        .replace(/[\r\n\t]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();

    return sanitized.length <= maxLength
        ? sanitized
        : `${sanitized.slice(0, maxLength - ELLIPSIS.length)}${ELLIPSIS}`;
}

function sanitizeList(values: string[] | undefined, maxLength: number): string[] {
    return (values ?? [])
        .map((value) => sanitizeForPrompt(value, maxLength))
        .filter((value) => value.length > 0)
        .slice(0, MAX_LIST_ITEMS);
}

function renderNumberedList(title: string, values: string[]): string[] {
    if (values.length === 0) {
        return [];
    }

    return [
        `${title}:`,
        ...values.map((value, index) => `${index + 1}. ${value}`),
        "",
    ];
}

function clipPromptBudget(value: string): string {
    const trimmed = value.trim();
    if (trimmed.length <= APPROX_MAX_CHARS) {
        return trimmed;
    }

    return `${trimmed.slice(0, APPROX_MAX_CHARS - ELLIPSIS.length)}${ELLIPSIS}`;
}

export const agentCheckpointFragment: PromptFragment<AgentCheckpointArgs> = {
    id: "agent-checkpoint",
    priority: 14,
    template: ({ checkpoint }) => {
        const pendingWork = sanitizeList(checkpoint.pendingWork, MAX_LIST_ITEM_LENGTH);
        const openQuestions = sanitizeList(checkpoint.openQuestions, MAX_LIST_ITEM_LENGTH);
        const resumeContext = sanitizeForPrompt(checkpoint.resumeContext, MAX_RESUME_CONTEXT_LENGTH);

        if (pendingWork.length === 0 && openQuestions.length === 0 && resumeContext.length === 0) {
            return "";
        }

        const sections: string[] = [
            "## Latest Agent Checkpoint",
            "",
            "Use this as bounded resumable working state from your latest saved checkpoint in this project.",
            "Treat it as resumable working state, not ground truth. Prefer newer conversation context and tool results when they conflict.",
            "",
            ...renderNumberedList("Pending work", pendingWork),
            ...renderNumberedList("Open questions", openQuestions),
        ];

        if (resumeContext.length > 0) {
            sections.push("Resume context:");
            sections.push(resumeContext);
            sections.push("");
        }

        sections.push("---");

        return clipPromptBudget(sections.join("\n"));
    },
};
