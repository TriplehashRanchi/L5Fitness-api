-- 040: a picture for each community, chosen by the admin (like a WhatsApp community's photo).
-- Only the storage key is kept (communities/<uuid>.jpg|png|webp); the API hands out short-lived signed links.
alter table cohorts add column image_key text check (image_key ~ '^communities/[0-9a-f-]{36}\.(jpg|png|webp)$');
