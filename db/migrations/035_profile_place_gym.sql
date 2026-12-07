-- 035: setup also asks where the member lives (city and state) and whether they go to a gym. L5 Coach uses
-- them: local food from their region, and home workouts with no equipment for members who do not go to a gym.
-- null = not answered (members who set up before this).
alter table body_profiles add column city text check (char_length(city) <= 80);
alter table body_profiles add column state text check (char_length(state) <= 80);
alter table body_profiles add column goes_to_gym boolean;
