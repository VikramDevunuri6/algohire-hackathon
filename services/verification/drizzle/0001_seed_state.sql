INSERT INTO projection_state (id, active_generation) VALUES (1, 1) ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO checkpoints (generation, position) VALUES (1, 0) ON CONFLICT DO NOTHING;
