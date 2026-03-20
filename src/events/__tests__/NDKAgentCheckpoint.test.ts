import { describe, expect, it } from "bun:test";
import { NDKAgentCheckpoint } from "../NDKAgentCheckpoint";

describe("NDKAgentCheckpoint", () => {
    it("encodes and decodes checkpoint payloads", () => {
        const event = new NDKAgentCheckpoint();
        event.identifier = "31933:owner:test-project";
        event.projectAddress = "31933:owner:test-project";
        event.components = ["relay", "prompt"];
        event.checkpoint = {
            pendingWork: ["Finish the relay sync."],
            openQuestions: ["Should prompt refresh block on relay fetch?"],
            resumeContext: "Current branch is codex/agent-checkpoint-v1.",
        };

        expect(event.identifier).toBe("31933:owner:test-project");
        expect(event.projectAddress).toBe("31933:owner:test-project");
        expect(event.components).toEqual(["relay", "prompt"]);
        expect(event.checkpoint).toEqual({
            pendingWork: ["Finish the relay sync."],
            openQuestions: ["Should prompt refresh block on relay fetch?"],
            resumeContext: "Current branch is codex/agent-checkpoint-v1.",
        });
    });
});
