alter table public.transcription_segment_edits
  add column if not exists sort_key double precision;

comment on column public.transcription_segment_edits.sort_key is
  '表示順の上書き。NULL なら transcription_segments.start_sec の位置';

comment on table public.transcription_segment_edits is
  'Stores user edits for segment text, skip state, speaker overrides, and optional display order overrides (sort_key in job-local seconds). Existing rows are not backfilled; initial skip rows are only created by the worker for newly transcribed short interjections.';
