CREATE TABLE `_ek_rate_limits` (
	`key` text PRIMARY KEY NOT NULL,
	`window_start` integer NOT NULL,
	`count` integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_accounts_user_id` ON `accounts` (`user_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_ek_admin_sessions_admin_id` ON `_ek_admin_sessions` (`admin_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_ek_audit_logs_created_at` ON `_ek_audit_logs` (`created_at`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_ek_storage_objects_bucket` ON `_ek_storage_objects` (`bucket`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_ek_storage_objects_user_id` ON `_ek_storage_objects` (`user_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_members_organization_id` ON `members` (`organization_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_members_user_id` ON `members` (`user_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_passkeys_user_id` ON `passkeys` (`user_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_passkeys_credential_id` ON `passkeys` (`credential_id`);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS `idx_sessions_user_id` ON `sessions` (`user_id`);