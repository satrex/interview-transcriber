# Term dictionaries

Term dictionaries are user-owned lists of frequent words, specialist terms, and
proper nouns. They are designed for Japanese interview transcription where names,
band titles, gear names, places, works, and technical vocabulary are often
misrecognized.

## Purpose

The dictionary is used before transcription as listening hints, never as a
post-processing replacement system. Scribe receives enabled entries' `term`
values as repeated `keyterms` fields. `aliases`, readings and descriptions are
not sent: aliases are spellings to avoid and could encourage errors.

The OpenAI rollback path retains its old prompt builder but omits dictionary
prompts from diarization requests, which do not support them. Corrections stay
in the human editing layer.

## Keyterm limits

The worker removes `< > { } [ ] \`, collapses whitespace, deduplicates, and keeps
at most 100 nonempty terms of at most 50 characters and 5 whitespace-separated
words. Dropped entries are counted in a warning. Entries are ordered by:

- `sort_order asc`
- `priority asc`
- `term asc`

Lower `priority` values favor important terms. A keyterms-specific 400/422 causes
one retry without terms, so a malformed dictionary does not fail the job.

## YAML format

Minimal import/export format:

```yaml
name: 音楽インタビュー用語
description: ベース、バンド、機材、固有名詞
terms:
  - term: さとレックス
    reading: さとれっくす
    category: person
    aliases:
      - satrex
      - サトレックス
    priority: 10
    description: インタビュアー名

  - term: EBS MultiComp
    reading: いーびーえす まるちこんぷ
    category: gear
    aliases:
      - マルチコンプ
      - MultiComp
    priority: 10
```

Import creates a new dictionary. Empty `term` entries are ignored. `aliases` can
be a YAML list or a comma-separated string in the supported minimal parser.

Export downloads the current dictionary as YAML with the fields needed for a
future re-import.

## Recommended operation

- Create the dictionary before the interview.
- Prioritize people, band names, venue names, locations, product names, works,
  and music or equipment terms.
- Add common spelling variants and romanized forms as aliases.
- Keep each dictionary focused on the interview or subject area.
- Avoid very long dictionaries. If everything is important, the hint list becomes
  less useful.
- Disable stale terms instead of deleting them when they may be useful later.

## Non-goals

This feature does not add:

- AI automatic correction.
- Automatic translation detection and rewriting.
- Meaning-based reconstruction.
- Full-transcript LLM post-processing.
- Mutation of `transcription_segments` as a cleanup workflow.
