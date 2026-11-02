-- Marks segments the worker could not transcribe (diarize 500 + whisper-1 both
-- failed on overlap-heavy audio). These land as empty-text placeholders so the
-- job still completes; the user transcribes them by ear in the web UI.
alter table public.transcription_segments
add column if not exists needs_manual_transcription boolean not null default false;
