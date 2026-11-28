# Walkthrough video

| File | What |
|---|---|
| `skillpass-walkthrough.mp4` | 93 s, 1080p screen recording (no audio): architecture, one certificate from approval to verification, a live `docker compose stop workflow` failure drill and recovery |
| `SCRIPT.md` | timed narration to read over it |
| `merge.sh` | `sh video/merge.sh voice.m4a` → `skillpass-walkthrough-final.mp4` (video + your voice, loudness-normalised) |
| `record.mjs`, `slides/` | how the recording is made (headless Chrome over the DevTools protocol against the running stack) |
| `timeline.json` | measured scene start times of the current recording |
