CREATE TABLE `_ek_webhook_deliveries` (
	`id` text PRIMARY KEY NOT NULL,
	`webhook_id` text NOT NULL,
	`event` text NOT NULL,
	`delivery_id` text,
	`url` text NOT NULL,
	`status_code` integer,
	`success` integer DEFAULT false NOT NULL,
	`attempts` integer DEFAULT 1 NOT NULL,
	`duration_ms` integer,
	`error` text,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_ek_webhook_deliveries_webhook_id` ON `_ek_webhook_deliveries` (`webhook_id`);--> statement-breakpoint
CREATE INDEX `idx_ek_webhook_deliveries_created_at` ON `_ek_webhook_deliveries` (`created_at`);