-- 027: the admin can add a testimonial too. Such a story belongs to no member account, so member_id is
-- empty; "one story each" still holds for members, because empty values do not clash with one another.

alter table stories alter column member_id drop not null;
