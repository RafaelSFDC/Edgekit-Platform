CREATE INDEX `idx_accounts_provider_account` ON `accounts` (`provider_id`,`account_id`);--> statement-breakpoint
CREATE INDEX `idx_ek_admin_sessions_expires_at` ON `_ek_admin_sessions` (`expires_at`);--> statement-breakpoint
CREATE INDEX `idx_invitations_organization_id` ON `invitations` (`organization_id`);--> statement-breakpoint
CREATE INDEX `idx_sessions_expires_at` ON `sessions` (`expires_at`);--> statement-breakpoint
CREATE INDEX `idx_two_factors_user_id` ON `two_factors` (`user_id`);--> statement-breakpoint
CREATE INDEX `idx_verifications_expires_at` ON `verifications` (`expires_at`);