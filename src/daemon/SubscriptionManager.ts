import type { EventRoutingLogger } from "@/logging/EventRoutingLogger";
import { logger } from "@/utils/logger";
import type { Hexpubkey, NDKEvent, NDKFilter, NDKSubscription } from "@nostr-dev-kit/ndk";
import type NDK from "@nostr-dev-kit/ndk";
import { SubscriptionFilterBuilder } from "./filters/SubscriptionFilterBuilder";

/**
 * Manages independent subscriptions for different event categories.
 *
 * Instead of a single monolithic subscription that is torn down and recreated
 * whenever any tracked set changes, this manager maintains four independent
 * subscription groups:
 *
 * 1. Static — project discovery, config updates, lesson comments (never recreated)
 * 2. Known-projects — events tagged with project a-tags (recreated on project changes)
 * 3. Agent-mentions — events p-tagging agents (recreated on agent pubkey changes)
 * 4. Per-agent lessons — one per agent definition ID (individually managed)
 */
export class SubscriptionManager {
    private static readonly RECENT_DELIVERED_EVENT_LIMIT = 256;

    private ndk: NDK;
    private eventHandler: (event: NDKEvent) => Promise<void>;
    private routingLogger: EventRoutingLogger;
    private whitelistedPubkeys: Set<Hexpubkey>;

    // Dedup: multiple subscriptions can deliver the same event
    private recentEventIds = new Set<string>();
    private recentEventTimer: NodeJS.Timeout | null = null;

    // Independent subscription groups
    private staticSubscription: NDKSubscription | null = null;
    private projectSubscription: NDKSubscription | null = null;
    private agentMentionsSubscription: NDKSubscription | null = null;
    private lessonSubscriptions = new Map<string, NDKSubscription>();

    // Per-subscription since tracking
    private lastProjectSubCreatedAt: number | null = null;
    private lastAgentMentionsSubCreatedAt: number | null = null;

    // Debounce for agent mentions updates
    private agentMentionsTimer: NodeJS.Timeout | null = null;
    private pendingAgentMentionsPubkeys: Set<Hexpubkey> | null = null;

    private onStaticEoseCallback?: () => void;

    private trackedKnownProjects = new Set<string>();
    private trackedAgentMentionPubkeys = new Set<Hexpubkey>();
    private trackedLessonDefinitionIds = new Set<string>();

    private lastDeliveredEventAt: Date | null = null;
    private lastDeliveredEventCreatedAt: number | null = null;
    private lastDeliveredEventId: string | null = null;
    private deliveredEventIds = new Set<string>();
    private deliveredEventQueue: string[] = [];

    private lastRebuildAt: Date | null = null;
    private lastRebuildReason: string | null = null;

    constructor(
        ndk: NDK,
        eventHandler: (event: NDKEvent) => Promise<void>,
        whitelistedPubkeys: Hexpubkey[],
        routingLogger: EventRoutingLogger,
        onStaticEose?: () => void
    ) {
        this.ndk = ndk;
        this.eventHandler = eventHandler;
        this.whitelistedPubkeys = new Set(whitelistedPubkeys);
        this.routingLogger = routingLogger;
        this.onStaticEoseCallback = onStaticEose;
    }

    /**
     * Start subscriptions. Creates the static subscription immediately.
     * Project and agent-mentions subscriptions are created later as data arrives.
     */
    async start(): Promise<void> {
        logger.debug("Starting subscription manager", {
            whitelistedPubkeys: Array.from(this.whitelistedPubkeys).map((p) => p.slice(0, 8)),
        });

        this.createStaticSubscription();
        await this.logCurrentFilters();
    }

    /**
     * Update known projects. Recreates the project subscription with new project IDs.
     * Uses `since` on restarts to prevent historical event re-delivery.
     */
    updateKnownProjects(projectIds: string[]): void {
        this.trackedKnownProjects = new Set(projectIds);

        // Stop existing project subscription
        if (this.projectSubscription) {
            this.projectSubscription.stop();
            this.projectSubscription = null;
        }

        if (this.trackedKnownProjects.size === 0) {
            void this.logCurrentFilters();
            return;
        }

        const since = this.lastProjectSubCreatedAt ?? undefined;
        this.lastProjectSubCreatedAt = Math.floor(Date.now() / 1000);

        this.createProjectSubscription(since);
        void this.logCurrentFilters();
    }

    /**
     * Update agent mentions subscription. Debounced with 2s timer since
     * agent additions can batch (e.g. during project boot with multiple agents).
     */
    updateAgentMentions(pubkeys: Hexpubkey[]): void {
        this.pendingAgentMentionsPubkeys = new Set(pubkeys);

        if (this.agentMentionsTimer) {
            clearTimeout(this.agentMentionsTimer);
        }

        this.agentMentionsTimer = setTimeout(() => {
            this.agentMentionsTimer = null;
            this.applyAgentMentionsUpdate();
        }, 2000);
    }

    private applyAgentMentionsUpdate(): void {
        const pubkeys = this.pendingAgentMentionsPubkeys;
        this.pendingAgentMentionsPubkeys = null;

        if (!pubkeys) return;

        this.trackedAgentMentionPubkeys = new Set(pubkeys);

        // Stop existing agent mentions subscription
        if (this.agentMentionsSubscription) {
            this.agentMentionsSubscription.stop();
            this.agentMentionsSubscription = null;
        }

        if (this.trackedAgentMentionPubkeys.size === 0) {
            void this.logCurrentFilters();
            return;
        }

        const since = this.lastAgentMentionsSubCreatedAt ?? undefined;
        this.lastAgentMentionsSubCreatedAt = Math.floor(Date.now() / 1000);

        this.createAgentMentionsSubscription(since);
        void this.logCurrentFilters();
    }

    /**
     * Add a lesson subscription for a specific agent definition ID.
     * Uses NDK groupable to merge with other lesson subscriptions.
     */
    addLessonSubscription(definitionId: string): void {
        if (this.lessonSubscriptions.has(definitionId)) {
            return;
        }

        this.trackedLessonDefinitionIds.add(definitionId);

        const filter = SubscriptionFilterBuilder.buildLessonFilter(definitionId);
        const sub = this.ndk.subscribe([filter], {
            closeOnEose: false,
            groupable: true,
            onEvent: (event: NDKEvent) => this.handleEvent(event),
        });

        this.lessonSubscriptions.set(definitionId, sub);
        logger.debug("Lesson subscription added", {
            definitionId: definitionId.substring(0, 12),
            totalLessonSubs: this.lessonSubscriptions.size,
        });
        void this.logCurrentFilters();
    }

    /**
     * Remove a lesson subscription for a specific agent definition ID.
     */
    removeLessonSubscription(definitionId: string): void {
        const sub = this.lessonSubscriptions.get(definitionId);
        if (sub) {
            sub.stop();
            this.lessonSubscriptions.delete(definitionId);
            this.trackedLessonDefinitionIds.delete(definitionId);
            logger.debug("Lesson subscription removed", {
                definitionId: definitionId.substring(0, 12),
                totalLessonSubs: this.lessonSubscriptions.size,
            });
            void this.logCurrentFilters();
        }
    }

    async rebuildSubscriptions(
        reason: string,
        replaySince: number | undefined = this.getReplaySince()
    ): Promise<void> {
        const rebuiltAt = Math.floor(Date.now() / 1000);

        if (this.agentMentionsTimer) {
            clearTimeout(this.agentMentionsTimer);
            this.agentMentionsTimer = null;
        }
        if (this.pendingAgentMentionsPubkeys) {
            this.trackedAgentMentionPubkeys = new Set(this.pendingAgentMentionsPubkeys);
            this.pendingAgentMentionsPubkeys = null;
        }

        this.stopActiveSubscriptions();

        this.createStaticSubscription(replaySince);
        this.createProjectSubscription(replaySince);
        this.createAgentMentionsSubscription(replaySince);

        if (this.trackedKnownProjects.size > 0) {
            this.lastProjectSubCreatedAt = rebuiltAt;
        }

        if (this.trackedAgentMentionPubkeys.size > 0) {
            this.lastAgentMentionsSubCreatedAt = rebuiltAt;
        }

        for (const definitionId of this.trackedLessonDefinitionIds) {
            const filter = SubscriptionFilterBuilder.buildLessonFilter(definitionId, replaySince);
            const sub = this.ndk.subscribe([filter], {
                closeOnEose: false,
                groupable: true,
                onEvent: (event: NDKEvent) => this.handleEvent(event),
            });
            this.lessonSubscriptions.set(definitionId, sub);
        }

        this.lastRebuildAt = new Date();
        this.lastRebuildReason = reason;

        logger.warn("Rebuilt daemon subscriptions", {
            reason,
            replaySince,
            trackedProjects: this.trackedKnownProjects.size,
            trackedAgents: this.trackedAgentMentionPubkeys.size,
            trackedLessons: this.trackedLessonDefinitionIds.size,
        });

        await this.logCurrentFilters();
    }

    /**
     * Stop all subscriptions.
     */
    stop(): void {
        if (this.agentMentionsTimer) {
            clearTimeout(this.agentMentionsTimer);
            this.agentMentionsTimer = null;
        }

        if (this.recentEventTimer) {
            clearTimeout(this.recentEventTimer);
            this.recentEventTimer = null;
        }
        this.recentEventIds.clear();
        this.stopActiveSubscriptions();

        logger.debug("All subscriptions stopped");
    }

    /**
     * Get current subscription status.
     */
    getStatus(): {
        active: boolean;
        whitelistedPubkeys: number;
        staticActive: boolean;
        projectActive: boolean;
        agentMentionsActive: boolean;
        lessonSubscriptions: number;
    } {
        return {
            active: this.staticSubscription !== null,
            whitelistedPubkeys: this.whitelistedPubkeys.size,
            staticActive: this.staticSubscription !== null,
            projectActive: this.projectSubscription !== null,
            agentMentionsActive: this.agentMentionsSubscription !== null,
            lessonSubscriptions: this.lessonSubscriptions.size,
        };
    }

    getHealth(): {
        lastDeliveredEventAt: Date | null;
        lastDeliveredEventCreatedAt: number | null;
        lastDeliveredEventId: string | null;
        lastRebuildAt: Date | null;
        lastRebuildReason: string | null;
        trackedProjects: number;
        trackedAgents: number;
        trackedLessons: number;
    } {
        return {
            lastDeliveredEventAt: this.lastDeliveredEventAt,
            lastDeliveredEventCreatedAt: this.lastDeliveredEventCreatedAt,
            lastDeliveredEventId: this.lastDeliveredEventId,
            lastRebuildAt: this.lastRebuildAt,
            lastRebuildReason: this.lastRebuildReason,
            trackedProjects: this.trackedKnownProjects.size,
            trackedAgents: this.trackedAgentMentionPubkeys.size,
            trackedLessons: this.trackedLessonDefinitionIds.size,
        };
    }

    hasRecentlyDeliveredEvent(eventId: string): boolean {
        return this.deliveredEventIds.has(eventId);
    }

    recordDeliveredEvent(event: Pick<NDKEvent, "id" | "created_at">): void {
        this.lastDeliveredEventAt = new Date();
        this.lastDeliveredEventCreatedAt = event.created_at ?? Math.floor(Date.now() / 1000);
        this.lastDeliveredEventId = event.id ?? null;
        if (event.id) {
            this.rememberDeliveredEvent(event.id);
        }
    }

    /**
     * Create an NDK subscription with the shared event handler.
     */
    private createSub(filters: NDKFilter[], label: string, onEose?: () => void): NDKSubscription {
        const sub = this.ndk.subscribe(filters, {
            closeOnEose: false,
            groupable: false,
            onEvent: (event: NDKEvent) => this.handleEvent(event),
            onEose: () => {
                logger.debug(`Subscription EOSE received [${label}]`);
                onEose?.();
            },
        });

        return sub;
    }

    /**
     * Handle incoming events from any subscription.
     * Deduplicates across independent subscriptions — the same event can match
     * both the project (#a) and agent-mentions (#p) filters.
     */
    private async handleEvent(event: NDKEvent): Promise<void> {
        this.recordDeliveredEvent(event);

        if (this.recentEventIds.has(event.id)) return;
        this.recentEventIds.add(event.id);
        this.scheduleEventIdCleanup();

        try {
            await this.eventHandler(event);
        } catch (error) {
            logger.error("Error handling event in subscription", {
                error: error instanceof Error ? error.message : String(error),
                eventId: event.id,
                eventKind: event.kind,
            });
            logger.writeToWarnLog({
                timestamp: new Date().toISOString(),
                level: "error",
                component: "SubscriptionManager",
                message: "Error handling incoming Nostr event",
                context: {
                    eventId: event.id,
                    eventKind: event.kind,
                    pubkey: event.pubkey,
                },
                error: error instanceof Error ? error.message : String(error),
                stack: error instanceof Error ? error.stack : undefined,
            });
        }
    }

    /**
     * Periodically flush the seen-event set to prevent unbounded growth.
     * Batches cleanup into 60s intervals.
     */
    private scheduleEventIdCleanup(): void {
        if (this.recentEventTimer) return;
        this.recentEventTimer = setTimeout(() => {
            this.recentEventIds.clear();
            this.recentEventTimer = null;
        }, 60_000);
    }

    private rememberDeliveredEvent(eventId: string): void {
        if (this.deliveredEventIds.has(eventId)) {
            return;
        }

        this.deliveredEventIds.add(eventId);
        this.deliveredEventQueue.push(eventId);

        if (this.deliveredEventQueue.length > SubscriptionManager.RECENT_DELIVERED_EVENT_LIMIT) {
            const removed = this.deliveredEventQueue.shift();
            if (removed) {
                this.deliveredEventIds.delete(removed);
            }
        }
    }

    private stopActiveSubscriptions(): void {
        if (this.staticSubscription) {
            this.staticSubscription.stop();
            this.staticSubscription = null;
        }

        if (this.projectSubscription) {
            this.projectSubscription.stop();
            this.projectSubscription = null;
        }

        if (this.agentMentionsSubscription) {
            this.agentMentionsSubscription.stop();
            this.agentMentionsSubscription = null;
        }

        for (const [, sub] of this.lessonSubscriptions) {
            sub.stop();
        }
        this.lessonSubscriptions.clear();
    }

    private createStaticSubscription(since?: number): void {
        const filters = SubscriptionFilterBuilder.buildStaticFilters(this.whitelistedPubkeys, since);
        if (filters.length > 0) {
            this.staticSubscription = this.createSub(filters, "static", this.onStaticEoseCallback);
        }
    }

    private createProjectSubscription(since?: number): void {
        if (this.trackedKnownProjects.size === 0) {
            return;
        }

        const filters: NDKFilter[] = [];
        const taggedFilter = SubscriptionFilterBuilder.buildProjectTaggedFilter(
            this.trackedKnownProjects,
            since
        );
        if (taggedFilter) filters.push(taggedFilter);

        const reportFilter = SubscriptionFilterBuilder.buildReportFilter(this.trackedKnownProjects, since);
        if (reportFilter) filters.push(reportFilter);

        if (filters.length > 0) {
            this.projectSubscription = this.createSub(filters, "projects");
            logger.debug("Project subscription updated", {
                projects: this.trackedKnownProjects.size,
                since,
            });
        }
    }

    private createAgentMentionsSubscription(since?: number): void {
        if (this.trackedAgentMentionPubkeys.size === 0) {
            return;
        }

        const filter = SubscriptionFilterBuilder.buildAgentMentionsFilter(
            this.trackedAgentMentionPubkeys,
            since
        );
        if (filter) {
            this.agentMentionsSubscription = this.createSub([filter], "agent-mentions");
            logger.debug("Agent mentions subscription updated", {
                agents: this.trackedAgentMentionPubkeys.size,
                since,
            });
        }
    }

    private getReplaySince(overlapSeconds = 5): number | undefined {
        if (this.lastDeliveredEventCreatedAt == null) {
            return undefined;
        }

        return Math.max(0, this.lastDeliveredEventCreatedAt - overlapSeconds);
    }

    private async logCurrentFilters(): Promise<void> {
        const filters: NDKFilter[] = [];
        filters.push(...SubscriptionFilterBuilder.buildStaticFilters(this.whitelistedPubkeys));

        const taggedFilter = SubscriptionFilterBuilder.buildProjectTaggedFilter(this.trackedKnownProjects);
        if (taggedFilter) filters.push(taggedFilter);

        const reportFilter = SubscriptionFilterBuilder.buildReportFilter(this.trackedKnownProjects);
        if (reportFilter) filters.push(reportFilter);

        const agentMentions = SubscriptionFilterBuilder.buildAgentMentionsFilter(
            this.trackedAgentMentionPubkeys
        );
        if (agentMentions) filters.push(agentMentions);

        for (const definitionId of this.trackedLessonDefinitionIds) {
            filters.push(SubscriptionFilterBuilder.buildLessonFilter(definitionId));
        }

        await this.routingLogger.logSubscriptionFilters({
            filters,
            whitelistedAuthors: this.whitelistedPubkeys.size,
            trackedProjects: this.trackedKnownProjects.size,
            trackedAgents: this.trackedAgentMentionPubkeys.size,
        });
    }
}
