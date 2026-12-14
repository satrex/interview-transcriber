# Transcription tuning

This project is tuned for long-form Japanese interviews that are edited by a
human after transcription. The goal is to reduce avoidable transcription drift,
especially accidental English translation, without rewriting or reconstructing
the source transcript after the fact.

## Current API tuning

The default engine is ElevenLabs Scribe v3. The worker sends `language_code=jpn`,
`diarize=true`, `timestamps_granularity=word`, `tag_audio_events=false`, and
`temperature=0`. It sends a whole job (30-minute project part) in one request so
speaker identities do not reset at playback chunk boundaries. `num_speakers` is
omitted because forcing the expected count collapsed speakers on real recordings.
Enabled dictionary terms are sent as repeated `keyterms` fields; aliases are
excluded because they would encourage unwanted spellings. A keyterms-specific
400/422 retries once without terms.

Word output is split on speaker changes, silence, sentence/length thresholds and
playback chunk boundaries. Closing brackets and punctuation attach to the previous
segment. Standalone opening brackets follow the next word's speaker and timing,
and are discarded if no word follows. Open brackets suppress linguistic splits
but not speaker or chunk changes. Words starting with `ー`, small kana
(`ぁぃぅぇぉっゃゅょゎ` and their katakana equivalents), or `ん`/`ン` also suppress
silence and sentence/length splits, while speaker and chunk changes still win. Speaker
labels are assigned in first-appearance order A–Z, then unknown, without clamping
to the expected count. Only whitespace, ellipses and trailing false starts are
formatted. No words are replaced or rewritten.

`TRANSCRIPTION_ENGINE=openai` preserves the old chunk pipeline for emergency
rollback. Its language is `ja`, temperature is 0, and diarization requests omit
prompts (including dictionary prompts). Pan relabel, references, fallback,
degraded repair and mix-resplit belong only to that rollback path.

## Chunk boundary risk

Scribe receives the whole job, not independent playback chunks. Browser playback
still uses WAV chunks and stops at each chunk end, so segments split when a word
starts in a different playback chunk. A single word that crosses the boundary is
not split internally. There is no overlap or duplicate-word reconstruction.

## Recommended audio format

The worker prepares mono 16 kHz FLAC for Scribe and PCM WAV playback chunks with
the same fixed gain and limiter. OpenAI rollback transcribes the WAV chunks. For source uploads or browser-side compression, prefer:

- Mono audio.
- 16 kHz sample rate or higher.
- AAC/M4A at about 48 to 64 kbps when compressing speech before upload.
- Avoid very low bitrates for important interviews when storage and upload time
  allow.

The current browser compression path may produce 16 kHz / 32 kbps M4A. That is
small and practical for long recordings, but 48 to 64 kbps can preserve more
consonant detail and may reduce recognition and language-identification errors.

## What this does not do

This tuning cannot completely prevent mistakes. The model may still mistranscribe
proper nouns, code-switching, unclear speech, music, overlapping speakers, or
low-quality audio.

The app should remain an editorial tool, not an automatic rewrite system. Do not
add these as part of transcription tuning:

- AI automatic correction.
- Automatic translation detection and rewriting.
- Meaning-based transcript reconstruction.
- Post-processing LLM rewrites over the full transcript.
- Mutation of `transcription_segments` as a cleanup step.

The preferred workflow is to produce a better Japanese source transcript, keep
the original segment records intact, and let a human editor make final decisions.
