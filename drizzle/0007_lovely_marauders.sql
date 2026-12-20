DROP INDEX IF EXISTS `_ek_storage_objects_key_unique`;--> statement-breakpoint
CREATE UNIQUE INDEX `uidx_ek_storage_objects_bucket_key` ON `_ek_storage_objects` (`bucket`,`key`);