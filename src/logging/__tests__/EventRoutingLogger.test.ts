import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { EventRoutingLogger } from "../EventRoutingLogger";

describe("EventRoutingLogger", () => {
    let tempDir: string;

    beforeEach(async () => {
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "routing-logger-test-"));
    });

    afterEach(async () => {
        await fs.rm(tempDir, { recursive: true, force: true });
    });

    test("returns the most recent non-bootstrap routed event cursor and skips static bootstrap events", async () => {
        const logger = new EventRoutingLogger();
        logger.initialize(tempDir);

        const logDir = path.join(tempDir, "logs", "routing");
        await fs.mkdir(logDir, { recursive: true });

        await fs.writeFile(
            path.join(logDir, "2026-03-23_13:05.jsonl"),
            [
                JSON.stringify({
                    timestamp: "2026-03-23T17:09:52.729Z",
                    eventId: "older-event",
                    kind: 513,
                }),
            ].join("\n"),
            "utf-8"
        );

        await fs.writeFile(
            path.join(logDir, "2026-03-23_13:40.jsonl"),
            [
                JSON.stringify({
                    timestamp: "2026-03-23T17:43:05.517Z",
                    type: "subscription_filter_update",
                }),
                JSON.stringify({
                    timestamp: "2026-03-23T17:43:05.530Z",
                    eventId: "lesson-comment",
                    kind: 1111,
                    tags: [["K", "4129"]],
                }),
                JSON.stringify({
                    timestamp: "2026-03-23T17:43:05.540Z",
                    eventId: "newest-event",
                    kind: 31933,
                }),
            ].join("\n"),
            "utf-8"
        );

        await expect(logger.getLatestRoutedEventCursor()).resolves.toEqual({
            timestamp: "2026-03-23T17:09:52.729Z",
            eventId: "older-event",
        });
    });
});
