-- Bonus: record why an offer went to a rider.
ALTER TABLE offers ADD COLUMN batch_with uuid REFERENCES orders(id); -- the order it shares a route with
ALTER TABLE offers ADD COLUMN surge_level text;                       -- normal | busy | surge at offer time
