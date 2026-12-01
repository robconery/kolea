CREATE TABLE `purchase_events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`order_id` text NOT NULL,
	`dedupe_key` text NOT NULL,
	`event` text NOT NULL,
	`source` text NOT NULL,
	`email` text NOT NULL,
	`offer_slug` text NOT NULL,
	`items` text DEFAULT '[]' NOT NULL,
	`access_url` text,
	`sale_id` integer,
	`sale_ids` text DEFAULT '[]' NOT NULL,
	`status` text DEFAULT 'received' NOT NULL,
	`reason` text,
	`mail_due_at` integer,
	`message_id` integer,
	`occurred_at` integer NOT NULL,
	`received_at` integer NOT NULL,
	FOREIGN KEY (`sale_id`) REFERENCES `sales`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`message_id`) REFERENCES `messages`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `purchase_events_dedupe_key` ON `purchase_events` (`dedupe_key`);--> statement-breakpoint
CREATE INDEX `purchase_events_order_idx` ON `purchase_events` (`order_id`,`event`);--> statement-breakpoint
CREATE INDEX `purchase_events_due_idx` ON `purchase_events` (`status`,`mail_due_at`);--> statement-breakpoint
CREATE INDEX `purchase_events_offer_idx` ON `purchase_events` (`offer_slug`);--> statement-breakpoint
CREATE INDEX `purchase_events_email_idx` ON `purchase_events` (`email`,`status`);--> statement-breakpoint
CREATE TABLE `purchase_mail_settings` (
	`id` integer PRIMARY KEY NOT NULL,
	`delay_minutes` integer DEFAULT 20 NOT NULL,
	`max_age_hours` integer DEFAULT 24 NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `purchase_products` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`offer_slug` text NOT NULL,
	`kind` text,
	`template_id` integer,
	`signup_mode` text DEFAULT 'inherit' NOT NULL,
	`signup_sequence_id` integer,
	`stop_sequence_ids` text,
	`auto_send` integer DEFAULT true NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer,
	FOREIGN KEY (`template_id`) REFERENCES `purchase_templates`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`signup_sequence_id`) REFERENCES `sequences`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `purchase_products_offer_slug_key` ON `purchase_products` (`offer_slug`);--> statement-breakpoint
CREATE TABLE `signup_links` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`sale_id` integer NOT NULL,
	`subscriber_id` integer NOT NULL,
	`sequence_id` integer,
	`template_id` integer,
	`token_hash` text NOT NULL,
	`enrollment_id` integer,
	`created_at` integer NOT NULL,
	`used_at` integer,
	`revoked_at` integer,
	FOREIGN KEY (`sale_id`) REFERENCES `sales`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`subscriber_id`) REFERENCES `subscribers`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`sequence_id`) REFERENCES `sequences`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`template_id`) REFERENCES `purchase_templates`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`enrollment_id`) REFERENCES `sequence_enrollments`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `signup_links_sale_key` ON `signup_links` (`sale_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `signup_links_token_hash_key` ON `signup_links` (`token_hash`);--> statement-breakpoint
ALTER TABLE `purchase_templates` ADD `kind` text;--> statement-breakpoint
ALTER TABLE `purchase_templates` ADD `auto_send` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `purchase_templates` ADD `send_on_manual` integer DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE `purchase_templates` ADD `signup_mode` text DEFAULT 'inherit' NOT NULL;--> statement-breakpoint
ALTER TABLE `purchase_templates` ADD `signup_sequence_id` integer REFERENCES sequences(id);--> statement-breakpoint
ALTER TABLE `purchase_templates` ADD `stop_sequence_ids` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `purchase_templates` ADD `landing_title` text;--> statement-breakpoint
ALTER TABLE `purchase_templates` ADD `landing_body_md` text;--> statement-breakpoint
CREATE UNIQUE INDEX `purchase_templates_kind_key` ON `purchase_templates` (`kind`) WHERE kind is not null;--> statement-breakpoint
ALTER TABLE `sale_items` ADD `offer_slug` text;