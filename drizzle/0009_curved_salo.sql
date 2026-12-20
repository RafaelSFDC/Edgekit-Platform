DROP INDEX IF EXISTS `idx_passkeys_credential_id`;--> statement-breakpoint
CREATE UNIQUE INDEX `uidx_passkeys_credential_id` ON `passkeys` (`credential_id`);--> statement-breakpoint
DROP INDEX IF EXISTS `idx_two_factors_user_id`;--> statement-breakpoint
CREATE UNIQUE INDEX `uidx_two_factors_user_id` ON `two_factors` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_ek_storage_objects_key` ON `_ek_storage_objects` (`key`);--> statement-breakpoint
CREATE UNIQUE INDEX `uidx_members_organization_user` ON `members` (`organization_id`,`user_id`);--> statement-breakpoint
CREATE INDEX `idx_verifications_identifier` ON `verifications` (`identifier`);