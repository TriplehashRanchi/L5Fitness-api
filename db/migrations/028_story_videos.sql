-- 028: a testimonial can carry a video. The file lives in object storage; the row keeps its key.

alter table stories add column video_key text unique;
