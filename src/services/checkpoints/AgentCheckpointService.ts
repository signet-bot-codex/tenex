import { ensureDirectory } from "@/lib/fs";
import { AgentCheckpointContentSchema, NDKAgentCheckpoint } from "@/events/NDKAgentCheckpoint";
import { getNDK, injectTraceContext } from "@/nostr";
import { NDKKind } from "@/nostr/kinds";
import { logger } from "@/utils/logger";
import type { AgentInstance } from "@/agents/types";
import type { ConversationStore } from "@/conversations/ConversationStore";
import type { ContextManagementScratchpadState } from "@/conversations/types";
import type {
    AgentCheckpointPayload,
    SaveAgentCheckpointInput,
    StoredAgentCheckpoint,
} from "./types";
import { AGENT_CHECKPOINT_KIND, AGENT_CHECKPOINT_VERSION } from "./types";
import type NDK from "@nostr-dev-kit/ndk";
import type { NDKEvent, NDKProject } from "@nostr-dev-kit/ndk";
import * as fs from "node:fs/promises";
import { join } from "node:path";

const MAX_COMPONENTS = 8;
const MAX_LIST_ITEMS = 6;
const MAX_PENDING_WORK_ITEM_LENGTH = 180;
const MAX_LIST_ITEM_LENGTH = 180;
const MAX_RESUME_CONTEXT_LENGTH = 1200;
const MAX_TOTAL_TEXT_LENGTH = 2200;
const PATH_REDACTION = "[path redacted]";
const SECRET_REDACTION = "[redacted]";
const ELLIPSIS = "...";
const REMOTE_FETCH_TIMEOUT_MS = 1500;
const CORRUPT_CHECKPOINT_SUFFIX = ".corrupt";

const SAFE_PATH_SEGMENT_PATTERN = /^[A-Za-z0-9_-]+$/;
const SECRET_PATTERNS = [
    /\b(sk|rk)-[A-Za-z0-9_-]{16,}\b/g,
    /\bghp_[A-Za-z0-9]{20,}\b/g,
    /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
    /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    /\bnsec1[023456789acdefghjklmnpqrstuvwxyz]+\b/gi,
];
const PATH_PATTERNS = [
    /(^|\s)(?:\/Users\/\S+|\/home\/\S+|~\/\S+|\.\.\/\S+|\.\/\S+|\/\S+)(?=\s|$)/g,
    /(^|\s)[A-Za-z]:\\\S+(?=\s|$)/g,
];
const KEY_VALUE_SECRET_PATTERN = /\b(api[_ -]?key|token|secret|password)\b\s*([:=])\s*\S+/gi;
const LIST_SPLIT_PATTERN = /\r?\n|(?:^|\s)(?:[-*]|\d+\.)\s+/g;
const PENDING_WORK_KEY_PATTERN = /(pending|next|todo|follow[-_ ]?up|remaining|blocked|backlog|objective)/i;
const OPEN_QUESTION_KEY_PATTERN = /(question|unknown|risk|decision|blocker|ambiguity)/i;
const REASONING_PATTERNS = [
    /\bchain[- ]of[- ]thought\b/i,
    /\binner monologue\b/i,
    /(^|\n)\s*(reasoning|thought process|thinking|step-by-step reasoning)\s*:/i,
];

function sanitizePathSegment(value: string, label: string): string {
    if (!SAFE_PATH_SEGMENT_PATTERN.test(value)) {
        throw new Error(`Invalid ${label}: expected a safe path segment, got "${value}"`);
    }
    return value;
}

function clampText(value: string, maxLength: number): string {
    if (value.length <= maxLength) {
        return value;
    }
    return `${value.slice(0, maxLength - ELLIPSIS.length)}${ELLIPSIS}`;
}

function assertNoReasoning(value: string): void {
    if (REASONING_PATTERNS.some((pattern) => pattern.test(value))) {
        throw new Error("Checkpoint content must not include chain-of-thought or internal reasoning.");
    }
}

function redactSensitiveText(value: string): string {
    let redacted = value;

    redacted = redacted.replace(KEY_VALUE_SECRET_PATTERN, (_match, label: string, separator: string) =>
        `${label}${separator}${SECRET_REDACTION}`
    );

    for (const pattern of SECRET_PATTERNS) {
        redacted = redacted.replace(pattern, SECRET_REDACTION);
    }

    for (const pattern of PATH_PATTERNS) {
        redacted = redacted.replace(pattern, (_match, prefix: string) => `${prefix}${PATH_REDACTION}`);
    }

    return redacted;
}

function sanitizeInlineText(value: string | undefined, maxLength = MAX_LIST_ITEM_LENGTH): string | undefined {
    if (typeof value !== "string") {
        return undefined;
    }

    assertNoReasoning(value);

    const normalized = redactSensitiveText(value)
        .replace(/[\r\n\t]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();

    if (!normalized) {
        return undefined;
    }

    return clampText(normalized, maxLength);
}

function sanitizeComponent(value: string): string | undefined {
    const normalized = value
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 32);

    return normalized.length > 0 ? normalized : undefined;
}

function dedupeAndLimit(values: Array<string | undefined>, limit: number): string[] {
    const unique = new Set<string>();

    for (const value of values) {
        if (!value || unique.has(value)) {
            continue;
        }
        unique.add(value);
        if (unique.size >= limit) {
            break;
        }
    }

    return Array.from(unique);
}

function splitListItems(value: string | undefined, limit: number): string[] {
    if (!value) {
        return [];
    }

    return dedupeAndLimit(
        value
            .split(LIST_SPLIT_PATTERN)
            .map((item) => sanitizeInlineText(item))
            .filter((item): item is string => !!item),
        limit
    );
}

function normalizeResumeContext(value: string | undefined): string | undefined {
    return sanitizeInlineText(value, MAX_RESUME_CONTEXT_LENGTH);
}

function buildResumeContextFromEntries(entries: Record<string, string>): string | undefined {
    const lines = Object.entries(entries)
        .map(([key, value]) => {
            const safeKey = sanitizeInlineText(key, 48);
            const safeValue = sanitizeInlineText(value, 220);
            if (!safeKey || !safeValue) {
                return undefined;
            }
            return `${safeKey}: ${safeValue}`;
        })
        .filter((line): line is string => !!line);

    if (lines.length === 0) {
        return undefined;
    }

    return clampText(lines.join(" | "), MAX_RESUME_CONTEXT_LENGTH);
}

function trimPayloadToBudget(payload: AgentCheckpointPayload): AgentCheckpointPayload {
    let nextPayload = payload;

    while (JSON.stringify(nextPayload).length > MAX_TOTAL_TEXT_LENGTH) {
        if (nextPayload.openQuestions.length > 0) {
            nextPayload = {
                ...nextPayload,
                openQuestions: nextPayload.openQuestions.slice(0, -1),
            };
            continue;
        }

        if (nextPayload.pendingWork.length > 1) {
            nextPayload = {
                ...nextPayload,
                pendingWork: nextPayload.pendingWork.slice(0, -1),
            };
            continue;
        }

        if (nextPayload.resumeContext) {
            const shortened = clampText(
                nextPayload.resumeContext,
                Math.max(120, Math.floor(nextPayload.resumeContext.length / 2))
            );

            if (shortened === nextPayload.resumeContext) {
                break;
            }

            nextPayload = {
                ...nextPayload,
                resumeContext: shortened,
            };
            continue;
        }

        if (nextPayload.pendingWork.length === 1) {
            const [item] = nextPayload.pendingWork;
            const shortened = clampText(item, Math.max(80, Math.floor(item.length / 2)));

            if (shortened === item) {
                break;
            }

            nextPayload = {
                ...nextPayload,
                pendingWork: [shortened],
            };
            continue;
        }

        break;
    }

    return nextPayload;
}

function buildAddressableRef(agentPubkey: string, projectAddress: string): string {
    return `${AGENT_CHECKPOINT_KIND}:${agentPubkey}:${projectAddress}`;
}

function isRemoteRecordNewer(
    remoteRecord: StoredAgentCheckpoint,
    localRecord: StoredAgentCheckpoint | null
): boolean {
    if (!localRecord) {
        return true;
    }

    if (remoteRecord.createdAt !== localRecord.createdAt) {
        return remoteRecord.createdAt > localRecord.createdAt;
    }

    return !!remoteRecord.eventId && remoteRecord.eventId !== localRecord.eventId;
}

function stablePayloadKey(payload: AgentCheckpointPayload, components: string[]): string {
    return JSON.stringify({
        ...payload,
        components,
    });
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
            reject(new Error(`Checkpoint relay fetch timed out after ${timeoutMs}ms`));
        }, timeoutMs);

        promise
            .then((value) => {
                clearTimeout(timer);
                resolve(value);
            })
            .catch((error) => {
                clearTimeout(timer);
                reject(error);
            });
    });
}

function newestEvent(events: Set<NDKEvent>): NDKEvent | null {
    const sorted = Array.from(events).sort(
        (left, right) => (right.created_at || 0) - (left.created_at || 0)
    );

    return sorted[0] ?? null;
}

export class AgentCheckpointService {
    private static checkpointLocks = new Map<string, Promise<void>>();

    constructor(
        private readonly metadataPath: string,
        private readonly ndk?: NDK
    ) {}

    private getNdk(): NDK {
        const ndk = this.ndk ?? getNDK();
        if (!ndk) {
            throw new Error("NDK instance not available");
        }
        return ndk;
    }

    private getCheckpointDir(): string {
        return join(this.metadataPath, "checkpoints");
    }

    private getCheckpointPath(agentPubkey: string): string {
        const safePubkey = sanitizePathSegment(agentPubkey, "agent pubkey");
        return join(this.getCheckpointDir(), `${safePubkey}.json`);
    }

    private async withCheckpointLock<T>(
        agentPubkey: string,
        operation: () => Promise<T>
    ): Promise<T> {
        const lockKey = this.getCheckpointPath(agentPubkey);
        const previous = AgentCheckpointService.checkpointLocks.get(lockKey) ?? Promise.resolve();

        let release: (() => void) | undefined;
        const current = new Promise<void>((resolve) => {
            release = resolve;
        });
        const next = previous
            .catch(() => undefined)
            .then(() => current);

        AgentCheckpointService.checkpointLocks.set(lockKey, next);

        await previous.catch(() => undefined);

        try {
            return await operation();
        } finally {
            release?.();
            if (AgentCheckpointService.checkpointLocks.get(lockKey) === next) {
                AgentCheckpointService.checkpointLocks.delete(lockKey);
            }
        }
    }

    private parseStoredCheckpoint(
        agentPubkey: string,
        checkpoint: StoredAgentCheckpoint | null
    ): StoredAgentCheckpoint | null {
        if (!checkpoint) {
            return null;
        }

        try {
            return {
                ...checkpoint,
                payload: AgentCheckpointContentSchema.parse(checkpoint.payload),
                publishedAt: typeof checkpoint.publishedAt === "number"
                    ? checkpoint.publishedAt
                    : undefined,
                components: Array.isArray(checkpoint.components)
                    ? checkpoint.components.filter((component): component is string => typeof component === "string")
                    : undefined,
            };
        } catch (error) {
            logger.warn("[AgentCheckpointService] Ignoring invalid local checkpoint cache", {
                agentPubkey: agentPubkey.substring(0, 12),
                error: error instanceof Error ? error.message : String(error),
            });
            return null;
        }
    }

    private async quarantineCorruptCheckpoint(agentPubkey: string, content: string): Promise<void> {
        const checkpointPath = this.getCheckpointPath(agentPubkey);
        const corruptPath = `${checkpointPath}${CORRUPT_CHECKPOINT_SUFFIX}.${Date.now()}`;

        try {
            await fs.rename(checkpointPath, corruptPath);
            logger.warn("[AgentCheckpointService] Quarantined corrupt local checkpoint cache", {
                agentPubkey: agentPubkey.substring(0, 12),
                containsNullByte: content.includes("\u0000"),
                corruptPath,
            });
        } catch (error) {
            const err = error as NodeJS.ErrnoException;
            if (err.code === "ENOENT") {
                return;
            }

            logger.warn("[AgentCheckpointService] Failed to quarantine corrupt local checkpoint cache", {
                agentPubkey: agentPubkey.substring(0, 12),
                error: error instanceof Error ? error.message : String(error),
            });
        }
    }

    private async readLocalUnsafe(agentPubkey: string): Promise<StoredAgentCheckpoint | null> {
        const checkpointPath = this.getCheckpointPath(agentPubkey);

        let content: string;
        try {
            content = await fs.readFile(checkpointPath, "utf-8");
        } catch (error) {
            const err = error as NodeJS.ErrnoException;
            if (err.code === "ENOENT") {
                return null;
            }
            throw error;
        }

        try {
            const checkpoint = JSON.parse(content) as StoredAgentCheckpoint;
            return this.parseStoredCheckpoint(agentPubkey, checkpoint);
        } catch (error) {
            logger.warn("[AgentCheckpointService] Invalid local checkpoint cache", {
                agentPubkey: agentPubkey.substring(0, 12),
                containsNullByte: content.includes("\u0000"),
                error: error instanceof Error ? error.message : String(error),
            });
            await this.quarantineCorruptCheckpoint(agentPubkey, content);
            return null;
        }
    }

    async readLocal(agentPubkey: string): Promise<StoredAgentCheckpoint | null> {
        return await this.withCheckpointLock(agentPubkey, async () => await this.readLocalUnsafe(agentPubkey));
    }

    private async writeLocalUnsafe(agentPubkey: string, checkpoint: StoredAgentCheckpoint): Promise<void> {
        await ensureDirectory(this.getCheckpointDir());
        const checkpointPath = this.getCheckpointPath(agentPubkey);
        const tempPath = `${checkpointPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;

        try {
            await fs.writeFile(tempPath, JSON.stringify(checkpoint, null, 2), "utf-8");
            await fs.rename(tempPath, checkpointPath);
        } catch (error) {
            try {
                await fs.unlink(tempPath);
            } catch {
                // Ignore temp cleanup failures.
            }
            throw error;
        }
    }

    async writeLocal(agentPubkey: string, checkpoint: StoredAgentCheckpoint): Promise<void> {
        await this.withCheckpointLock(agentPubkey, async () => {
            await this.writeLocalUnsafe(agentPubkey, checkpoint);
        });
    }

    private buildPayload(input: SaveAgentCheckpointInput): AgentCheckpointPayload {
        const pendingWork = dedupeAndLimit(
            (input.pendingWork ?? []).map((item) => sanitizeInlineText(item, MAX_PENDING_WORK_ITEM_LENGTH)),
            MAX_LIST_ITEMS
        );
        const openQuestions = dedupeAndLimit(
            (input.openQuestions ?? []).map((item) => sanitizeInlineText(item)),
            MAX_LIST_ITEMS
        );
        const resumeContext = normalizeResumeContext(input.resumeContext);

        const payload = trimPayloadToBudget({
            openQuestions,
            pendingWork,
            ...(resumeContext ? { resumeContext } : {}),
            ...(input.ext ? { ext: input.ext } : {}),
        });

        return AgentCheckpointContentSchema.parse(payload);
    }

    private buildEvent(
        project: NDKProject,
        payload: AgentCheckpointPayload,
        components: string[],
        createdAt: number
    ): NDKAgentCheckpoint {
        const projectAddress = project.tagId();
        const event = new NDKAgentCheckpoint(this.getNdk());
        event.kind = NDKKind.AgentCheckpoint;
        event.created_at = createdAt;
        event.identifier = projectAddress;
        event.projectAddress = projectAddress;
        event.components = dedupeAndLimit(
            components.map((component) => sanitizeComponent(component)),
            MAX_COMPONENTS
        );
        event.checkpoint = payload;

        injectTraceContext(event);
        return event;
    }

    private async publishEvent(event: NDKAgentCheckpoint): Promise<void> {
        const relaySet = await event.publish();
        const relayUrls = Array.from(relaySet).map((relay) => relay.url);

        if (relayUrls.length === 0) {
            throw new Error("Checkpoint published to 0 relays");
        }

        logger.info("[AgentCheckpointService] Published checkpoint", {
            eventId: event.id?.substring(0, 12),
            relayCount: relayUrls.length,
            relays: relayUrls,
        });
    }

    private eventToStoredCheckpoint(
        agentPubkey: string,
        projectAddress: string,
        event: NDKEvent
    ): StoredAgentCheckpoint | null {
        try {
            const checkpoint = NDKAgentCheckpoint.from(event);
            const payload = checkpoint.checkpoint;

            if (!payload || !event.created_at) {
                return null;
            }

            return {
                schemaVersion: AGENT_CHECKPOINT_VERSION,
                addressableRef: buildAddressableRef(agentPubkey, projectAddress),
                projectAddress,
                eventId: checkpoint.id,
                createdAt: event.created_at,
                publishedAt: event.created_at,
                payload,
                components: checkpoint.components.length > 0 ? checkpoint.components : undefined,
            };
        } catch (error) {
            logger.warn("[AgentCheckpointService] Ignoring invalid checkpoint event", {
                eventId: event.id?.substring(0, 12),
                error: error instanceof Error ? error.message : String(error),
            });
            return null;
        }
    }

    async fetchLatestFromRelay(
        agentPubkey: string,
        project: NDKProject
    ): Promise<StoredAgentCheckpoint | null> {
        const projectAddress = project.tagId();
        const events = await this.getNdk().fetchEvents({
            kinds: [NDKKind.AgentCheckpoint],
            authors: [agentPubkey],
            "#d": [projectAddress],
            "#a": [projectAddress],
            limit: 1,
        });

        const latest = newestEvent(events);
        return latest ? this.eventToStoredCheckpoint(agentPubkey, projectAddress, latest) : null;
    }

    async refreshLocalFromRelayIfNewer(
        agentPubkey: string,
        project: NDKProject
    ): Promise<StoredAgentCheckpoint | null> {
        const remoteRecord = await this.fetchLatestFromRelay(agentPubkey, project);

        return await this.withCheckpointLock(agentPubkey, async () => {
            const localRecord = await this.readLocalUnsafe(agentPubkey);

            if (!remoteRecord) {
                return localRecord;
            }

            if (isRemoteRecordNewer(remoteRecord, localRecord)) {
                await this.writeLocalUnsafe(agentPubkey, remoteRecord);
                return remoteRecord;
            }

            return localRecord;
        });
    }

    async getLatestForPrompt(
        agentPubkey: string,
        project: NDKProject
    ): Promise<AgentCheckpointPayload | null> {
        const localRecord = await this.readLocal(agentPubkey);

        if (localRecord) {
            void this.refreshLocalFromRelayIfNewer(agentPubkey, project).catch((error) => {
                logger.debug("[AgentCheckpointService] Background checkpoint refresh failed", {
                    agentPubkey: agentPubkey.substring(0, 12),
                    error: error instanceof Error ? error.message : String(error),
                });
            });
            return localRecord.payload;
        }

        try {
            const refreshedRecord = await withTimeout(
                this.refreshLocalFromRelayIfNewer(agentPubkey, project),
                REMOTE_FETCH_TIMEOUT_MS
            );
            return refreshedRecord?.payload ?? null;
        } catch (error) {
            logger.debug("[AgentCheckpointService] Timed checkpoint refresh failed", {
                agentPubkey: agentPubkey.substring(0, 12),
                error: error instanceof Error ? error.message : String(error),
            });
            return null;
        }
    }

    async saveCheckpoint(
        agent: Pick<AgentInstance, "pubkey" | "sign">,
        project: NDKProject,
        input: Omit<SaveAgentCheckpointInput, "agentPubkey" | "projectAddress">
    ): Promise<StoredAgentCheckpoint> {
        return await this.withCheckpointLock(agent.pubkey, async () => {
            const projectAddress = project.tagId();
            const payload = this.buildPayload({
                ...input,
                agentPubkey: agent.pubkey,
                projectAddress,
            });
            const components = dedupeAndLimit(
                (input.components ?? []).map((component) => sanitizeComponent(component)),
                MAX_COMPONENTS
            );

            const existing = await this.readLocalUnsafe(agent.pubkey);
            if (
                existing
                && typeof existing.publishedAt === "number"
                && stablePayloadKey(existing.payload, existing.components ?? [])
                    === stablePayloadKey(payload, components)
            ) {
                return existing;
            }

            const createdAt = Math.floor(Date.now() / 1000);
            const event = this.buildEvent(project, payload, components, createdAt);

            await agent.sign(event);

            const localRecord: StoredAgentCheckpoint = {
                schemaVersion: AGENT_CHECKPOINT_VERSION,
                addressableRef: buildAddressableRef(agent.pubkey, projectAddress),
                projectAddress,
                eventId: event.id,
                createdAt,
                payload,
                components: components.length > 0 ? components : undefined,
            };

            await this.writeLocalUnsafe(agent.pubkey, localRecord);
            await this.publishEvent(event);
            const publishedRecord: StoredAgentCheckpoint = {
                ...localRecord,
                publishedAt: createdAt,
            };
            await this.writeLocalUnsafe(agent.pubkey, publishedRecord);

            return publishedRecord;
        });
    }

    async saveCompactionCheckpoint(options: {
        agent: Pick<AgentInstance, "pubkey" | "sign">;
        project: NDKProject;
        conversationStore: ConversationStore;
        scratchpadState?: ContextManagementScratchpadState;
        reason: string;
    }): Promise<StoredAgentCheckpoint | null> {
        const entries = options.scratchpadState?.entries ?? {};
        const pendingWork = dedupeAndLimit(
            Object.entries(entries)
                .filter(([key]) => PENDING_WORK_KEY_PATTERN.test(key))
                .flatMap(([, value]) => splitListItems(value, MAX_LIST_ITEMS)),
            MAX_LIST_ITEMS
        );
        const openQuestions = Object.entries(entries)
            .filter(([key]) => OPEN_QUESTION_KEY_PATTERN.test(key))
            .flatMap(([, value]) => splitListItems(value, MAX_LIST_ITEMS));
        const resumeContext = buildResumeContextFromEntries(entries)
            ?? sanitizeInlineText(options.conversationStore.getMetadata().summary, MAX_RESUME_CONTEXT_LENGTH);
        const components = Object.keys(entries)
            .map((key) => sanitizeComponent(key))
            .filter((key): key is string => !!key)
            .slice(0, MAX_COMPONENTS);

        if (pendingWork.length === 0 && openQuestions.length === 0 && !resumeContext) {
            return null;
        }

        return await this.saveCheckpoint(options.agent, options.project, {
            pendingWork,
            openQuestions,
            resumeContext,
            components,
            ext: {
                tenex: {
                    source: "scratchpad",
                    conversationId: options.conversationStore.getId(),
                    scratchpadUpdatedAt: options.scratchpadState?.updatedAt,
                    reason: options.reason,
                },
            },
        });
    }
}
