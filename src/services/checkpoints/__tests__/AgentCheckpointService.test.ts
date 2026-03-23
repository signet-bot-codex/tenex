import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { NDKAgentCheckpoint } from "@/events/NDKAgentCheckpoint";
import type { StoredAgentCheckpoint } from "../types";

mock.module("@/utils/logger", () => ({
    logger: {
        debug: () => {},
        info: () => {},
        warn: () => {},
        error: () => {},
    },
}));

const { AgentCheckpointService } = await import("../AgentCheckpointService");

describe("AgentCheckpointService", () => {
    const TEST_DIR = "/tmp/tenex-agent-checkpoint-service";
    const PROJECT_ADDRESS = "31933:ownerpubkey:test-project";
    const AGENT_PUBKEY = "agent_pubkey_123";
    const mockProject = {
        tagId: () => PROJECT_ADDRESS,
    } as any;
    const mockAgent = {
        pubkey: AGENT_PUBKEY,
        sign: mock(async (event: { id?: string }) => {
            event.id = "checkpoint-event-1";
        }),
    } as any;

    let publishSpy: ReturnType<typeof spyOn>;

    beforeEach(() => {
        mockAgent.sign.mockClear();
        publishSpy = spyOn(NDKAgentCheckpoint.prototype, "publish").mockResolvedValue(
            new Set([{ url: "wss://relay.example" }] as any)
        );
    });

    afterEach(async () => {
        publishSpy.mockRestore();
        await rm(TEST_DIR, { recursive: true, force: true });
    });

    it("saves a sanitized checkpoint locally and publishes it", async () => {
        const service = new AgentCheckpointService(TEST_DIR, {
            fetchEvents: mock(async () => new Set()),
        } as any);

        const saved = await service.saveCheckpoint(mockAgent, mockProject, {
            pendingWork: [
                "Finish relay wiring",
                "Review /Users/pac/repos/github.com/signeting/tenex-internal",
            ],
            openQuestions: ["apiKey=sk-secretsecretsecretsecret should this remain?"],
            resumeContext: "Current notes live in ./notes.md and token=ghp_abcdefghijklmnopqrstuvwxyz",
            components: ["Relay", "Prompts"],
        });

        expect(saved.addressableRef).toBe(`34130:${AGENT_PUBKEY}:${PROJECT_ADDRESS}`);
        expect(saved.payload.pendingWork).toEqual([
            "Finish relay wiring",
            `Review ${"[path redacted]"}`,
        ]);
        expect(saved.payload.openQuestions).toEqual([
            `apiKey=${"[redacted]"} should this remain?`,
        ]);
        expect(saved.payload.resumeContext).toContain("[path redacted]");
        expect(saved.payload.resumeContext).toContain("[redacted]");
        expect(saved.publishedAt).toBe(saved.createdAt);

        const local = await service.readLocal(AGENT_PUBKEY);
        expect(local).toEqual(saved);
        expect(mockAgent.sign).toHaveBeenCalledTimes(1);
        expect(publishSpy).toHaveBeenCalledTimes(1);
    });

    it("refreshes local state when a newer relay checkpoint exists", async () => {
        const initialLocal: StoredAgentCheckpoint = {
            schemaVersion: 1,
            addressableRef: `34130:${AGENT_PUBKEY}:${PROJECT_ADDRESS}`,
            projectAddress: PROJECT_ADDRESS,
            eventId: "local-event",
            createdAt: 10,
            publishedAt: 10,
            payload: {
                pendingWork: ["old work"],
                openQuestions: [],
                resumeContext: "stale context",
            },
        };

        const relayEvent = new NDKAgentCheckpoint(undefined);
        relayEvent.id = "remote-event";
        relayEvent.created_at = 20;
        relayEvent.identifier = PROJECT_ADDRESS;
        relayEvent.projectAddress = PROJECT_ADDRESS;
        relayEvent.checkpoint = {
            pendingWork: ["new work"],
            openQuestions: ["what changed?"],
            resumeContext: "fresh context",
        };

        const service = new AgentCheckpointService(TEST_DIR, {
            fetchEvents: mock(async () => new Set([relayEvent])),
        } as any);

        await service.writeLocal(AGENT_PUBKEY, initialLocal);

        const refreshed = await service.refreshLocalFromRelayIfNewer(AGENT_PUBKEY, mockProject);

        expect(refreshed?.eventId).toBe("remote-event");
        expect(refreshed?.payload.pendingWork).toEqual(["new work"]);
        expect(refreshed?.payload.openQuestions).toEqual(["what changed?"]);

        const local = await service.readLocal(AGENT_PUBKEY);
        expect(local?.eventId).toBe("remote-event");
        expect(local?.payload.resumeContext).toBe("fresh context");
        expect(local?.publishedAt).toBe(20);
    });

    it("keeps local cache files isolated per agent key", async () => {
        const service = new AgentCheckpointService(TEST_DIR, {
            fetchEvents: mock(async () => new Set()),
        } as any);

        await service.saveCheckpoint(mockAgent, mockProject, {
            pendingWork: ["agent A work"],
            resumeContext: "A context",
        });
        await service.saveCheckpoint(
            {
                pubkey: "agent_pubkey_456",
                sign: mock(async (event: { id?: string }) => {
                    event.id = "checkpoint-event-2";
                }),
            } as any,
            mockProject,
            {
                pendingWork: ["agent B work"],
                resumeContext: "B context",
            }
        );

        expect((await service.readLocal(AGENT_PUBKEY))?.payload.pendingWork).toEqual(["agent A work"]);
        expect((await service.readLocal("agent_pubkey_456"))?.payload.pendingWork).toEqual(["agent B work"]);
    });

    it("quarantines a corrupt local cache and recovers on the next save", async () => {
        const service = new AgentCheckpointService(TEST_DIR, {
            fetchEvents: mock(async () => new Set()),
        } as any);
        const checkpointDir = join(TEST_DIR, "checkpoints");
        const checkpointPath = join(checkpointDir, `${AGENT_PUBKEY}.json`);

        await mkdir(checkpointDir, { recursive: true });
        await writeFile(
            checkpointPath,
            `{
  "schemaVersion": 1,
  "addressableRef": "34130:${AGENT_PUBKEY}:${PROJECT_ADDRESS}",
  "projectAddress": "${PROJECT_ADDRESS}",
  "eventId": "corrupt-event",
  "createdAt": 123,
  "payload": {
    "pendingWork": ["stale"],
    "openQuestions": [],
    "resumeContext": "corrupt checkpoint"
  },
  "publishedAt": 123\u0000\u0000\u0000`
        );

        const saved = await service.saveCheckpoint(mockAgent, mockProject, {
            pendingWork: ["Recovered save"],
        });

        expect(saved.publishedAt).toBeDefined();
        expect((await service.readLocal(AGENT_PUBKEY))?.payload.pendingWork).toEqual(["Recovered save"]);

        const raw = await readFile(checkpointPath);
        expect(raw.indexOf(0)).toBe(-1);
        expect(() => JSON.parse(raw.toString("utf-8"))).not.toThrow();

        const checkpointFiles = await readdir(checkpointDir);
        expect(
            checkpointFiles.some((name) => name.startsWith(`${AGENT_PUBKEY}.json.corrupt.`))
        ).toBe(true);
    });

    it("keeps the checkpoint cache parseable under concurrent saves", async () => {
        publishSpy.mockRestore();
        publishSpy = spyOn(NDKAgentCheckpoint.prototype, "publish").mockImplementation(async () => {
            await new Promise((resolve) => setTimeout(resolve, 1));
            return new Set([{ url: "wss://relay.example" }] as any);
        });

        let eventCounter = 0;
        const concurrentAgent = {
            pubkey: AGENT_PUBKEY,
            sign: mock(async (event: { id?: string }) => {
                await new Promise((resolve) => setTimeout(resolve, 1));
                eventCounter += 1;
                event.id = `checkpoint-event-${eventCounter}`;
            }),
        } as any;

        const service = new AgentCheckpointService(TEST_DIR, {
            fetchEvents: mock(async () => new Set()),
        } as any);
        const checkpointPath = join(TEST_DIR, "checkpoints", `${AGENT_PUBKEY}.json`);

        await Promise.all(Array.from({ length: 12 }, (_, index) =>
            service.saveCheckpoint(concurrentAgent, mockProject, {
                pendingWork: [`pending-${index}`],
                openQuestions: [`question-${index}`],
                resumeContext: `context-${index}`.padEnd(400 + index * 37, String(index % 10)),
                components: [`component-${index}`],
            })
        ));

        const raw = await readFile(checkpointPath);
        expect(raw.indexOf(0)).toBe(-1);
        expect(() => JSON.parse(raw.toString("utf-8"))).not.toThrow();
        expect((await service.readLocal(AGENT_PUBKEY))?.publishedAt).toBeDefined();
    });

    it("rejects chain-of-thought markers in checkpoint content", async () => {
        const service = new AgentCheckpointService(TEST_DIR, {
            fetchEvents: mock(async () => new Set()),
        } as any);

        await expect(
            service.saveCheckpoint(mockAgent, mockProject, {
                resumeContext: "Reasoning: first inspect the prompt, then infer the hidden state.",
            })
        ).rejects.toThrow("chain-of-thought");
    });

    it("retries publish for an identical checkpoint that only exists locally", async () => {
        publishSpy.mockRestore();

        let publishAttempts = 0;
        publishSpy = spyOn(NDKAgentCheckpoint.prototype, "publish").mockImplementation(async () => {
            publishAttempts += 1;
            if (publishAttempts === 1) {
                throw new Error("relay unavailable");
            }
            return new Set([{ url: "wss://relay.example" }] as any);
        });

        const service = new AgentCheckpointService(TEST_DIR, {
            fetchEvents: mock(async () => new Set()),
        } as any);

        await expect(
            service.saveCheckpoint(mockAgent, mockProject, {
                pendingWork: ["Retry relay publish"],
            })
        ).rejects.toThrow("relay unavailable");

        const afterFailure = await service.readLocal(AGENT_PUBKEY);
        expect(afterFailure?.publishedAt).toBeUndefined();

        const retried = await service.saveCheckpoint(mockAgent, mockProject, {
            pendingWork: ["Retry relay publish"],
        });

        expect(retried.publishedAt).toBeDefined();
        expect(publishAttempts).toBe(2);
    });
});
