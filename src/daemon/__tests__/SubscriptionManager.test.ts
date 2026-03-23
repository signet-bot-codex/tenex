import { beforeEach, describe, expect, mock, test } from "bun:test";
import type { NDKEvent, NDKFilter } from "@nostr-dev-kit/ndk";
import { SubscriptionManager } from "../SubscriptionManager";

describe("SubscriptionManager", () => {
    let subscribeCalls: Array<{ filters: NDKFilter[]; opts: Record<string, unknown> }>;
    let stopMocks: Array<ReturnType<typeof mock>>;
    let ndk: { subscribe: ReturnType<typeof mock> };
    let routingLogger: {
        logSubscriptionFilters: ReturnType<typeof mock>;
    };

    beforeEach(() => {
        subscribeCalls = [];
        stopMocks = [];

        ndk = {
            subscribe: mock((filters: NDKFilter[], opts: Record<string, unknown>) => {
                subscribeCalls.push({ filters, opts });
                const stop = mock(() => {});
                stopMocks.push(stop);
                return { stop };
            }),
        };

        routingLogger = {
            logSubscriptionFilters: mock(async () => {}),
        };
    });

    test("rebuildSubscriptions replays with a small overlap from the last delivered event", async () => {
        const originalDateNow = Date.now;
        try {
            Date.now = () => 200_000;

            const manager = new SubscriptionManager(
                ndk as any,
                async () => {},
                ["user-pubkey"],
                routingLogger as any
            );

            await manager.start();
            manager.updateKnownProjects(["31933:backend:openmedos"]);
            manager.updateAgentMentions(["agent-pubkey" as any]);
            (manager as any).applyAgentMentionsUpdate();
            manager.addLessonSubscription("agent-definition-event");

            const delivered: NDKEvent = {
                id: "event-123",
                kind: 1,
                pubkey: "user-pubkey",
                created_at: 100,
                tags: [["a", "31933:backend:openmedos"]],
                content: "hello",
            } as any;

            await (manager as any).handleEvent(delivered);
            Date.now = () => 300_000;
            await manager.rebuildSubscriptions("test-rebuild");

            const lastStaticCall = subscribeCalls[4];
            const lastProjectCall = subscribeCalls[5];
            const lastAgentMentionsCall = subscribeCalls[6];
            const lastLessonCall = subscribeCalls[7];

            expect(lastStaticCall.filters[0].since).toBe(95);
            expect(lastProjectCall.filters[0].since).toBe(95);
            expect(lastAgentMentionsCall.filters[0].since).toBe(95);
            expect(lastLessonCall.filters[0].since).toBe(95);
            expect((manager as any).lastProjectSubCreatedAt).toBe(300);
            expect((manager as any).lastAgentMentionsSubCreatedAt).toBe(300);
            expect(manager.getHealth().lastRebuildReason).toBe("test-rebuild");
        } finally {
            Date.now = originalDateNow;
        }
    });

    test("tracks recently delivered events for watchdog probing", async () => {
        const manager = new SubscriptionManager(
            ndk as any,
            async () => {},
            ["user-pubkey"],
            routingLogger as any
        );

        manager.recordDeliveredEvent({
            id: "delivered-event",
            created_at: 123,
        } as Pick<NDKEvent, "id" | "created_at">);

        expect(manager.hasRecentlyDeliveredEvent("delivered-event")).toBe(true);
        expect(manager.getHealth().lastDeliveredEventCreatedAt).toBe(123);
    });
});
