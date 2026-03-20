import { describe, expect, it } from "bun:test";
import { agentCheckpointFragment } from "../14-agent-checkpoint";

describe("agent-checkpoint fragment", () => {
    it("renders a bounded operational checkpoint", async () => {
        const result = await agentCheckpointFragment.template({
            checkpoint: {
                pendingWork: ["Wire the relay fetch path", "Add the tool test"],
                openQuestions: ["Should stale local cache trigger a blocking refresh?"],
                resumeContext: "Current branch is codex/agent-checkpoint-v1.",
            },
        });

        expect(result).toContain("## Latest Agent Checkpoint");
        expect(result).toContain("1. Wire the relay fetch path");
        expect(result).toContain("2. Add the tool test");
        expect(result).toContain("1. Should stale local cache trigger a blocking refresh?");
        expect(result).toContain("Current branch is codex/agent-checkpoint-v1.");
        expect(result).toContain("Treat it as resumable working state, not ground truth.");
    });

    it("omits empty sections to stay within prompt budget", async () => {
        const result = await agentCheckpointFragment.template({
            checkpoint: {
                pendingWork: [],
                openQuestions: [],
                resumeContext: "Resume from the latest relay-backed checkpoint.",
            },
        });

        expect(result).toContain("Resume context:");
        expect(result).not.toContain("Pending work:");
        expect(result).not.toContain("Open questions:");
    });
});
