// Reviewer only: cd worker && node --env-file=.env --import tsx scripts/analyze-degraded.ts
// Read-only SELECTs. Run against a stable snapshot for consistent pagination.
import { createSupabaseClient } from "../src/supabase.js";
import type { WorkerConfig } from "../src/config.js";
import { detectDegradedRegions, type DegradedDetectionOptions, type DegradedRegion } from "../src/degraded-output.js";
import type { NormalizedSegment } from "../src/transcribe.js";

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!supabaseUrl || !supabaseServiceRoleKey) throw new Error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required");
// The worker client only consumes these two fields; no OpenAI key is needed.
const supabase = createSupabaseClient({ supabaseUrl, supabaseServiceRoleKey } as WorkerConfig);
const jobs = new Map<string, Map<number, NormalizedSegment[]>>();
const pageSize = 1000;
for (let offset = 0; ; offset += pageSize) {
  const { data, error } = await supabase.from("transcription_jobs")
    .select("id").order("id").range(offset, offset + pageSize - 1);
  if (error) throw new Error(`Job read failed: ${error.message}`);
  for (const row of data ?? []) jobs.set(row.id, new Map());
  if (!data || data.length < pageSize) break;
}
for (let offset = 0; ; offset += pageSize) {
  const { data, error } = await supabase.from("transcription_segments")
    .select("job_id,chunk_index,segment_index,start_sec,end_sec,speaker_label,text")
    .order("job_id").order("chunk_index").order("segment_index")
    .range(offset, offset + pageSize - 1);
  if (error) throw new Error(`Segment read failed: ${error.message}`);
  for (const row of data ?? []) {
    const chunks = jobs.get(row.job_id) ?? new Map<number, NormalizedSegment[]>();
    const segments = chunks.get(row.chunk_index) ?? [];
    segments.push({ chunkIndex: row.chunk_index, segmentIndex: row.segment_index,
      startSec: Number(row.start_sec), endSec: Number(row.end_sec),
      speakerLabel: row.speaker_label, text: row.text });
    chunks.set(row.chunk_index, segments);
    jobs.set(row.job_id, chunks);
  }
  if (!data || data.length < pageSize) break;
}

function analyze(chunks: Map<number, NormalizedSegment[]>, options: Partial<DegradedDetectionOptions> = {}) {
  return [...chunks].flatMap(([chunkIndex, segments]) => {
    const result = detectDegradedRegions(segments, options);
    return [...result.regions.map((region) => ({ region, oversized: false })),
      ...result.oversized.map((region) => ({ region, oversized: true }))]
      .map((entry) => ({ ...entry, chunkIndex, segments }));
  });
}
function overlaps(r: DegradedRegion, start: number, end: number) {
  return r.startSec < end && r.endSec > start;
}
function details(entry: ReturnType<typeof analyze>[number]) {
  const contained = entry.segments.filter((s) => s.startSec >= entry.region.startSec && s.endSec <= entry.region.endSec)
    .sort((a, b) => a.startSec - b.startSec);
  // ASCII letters with whitespace/punctuation, excluding Japanese/numeric text.
  const english = contained.filter((s) => /^[A-Za-z\s\p{P}]+$/u.test(s.text) && /[A-Za-z]/.test(s.text)).length;
  return { chunk: entry.chunkIndex, ...entry.region, oversized: entry.oversized,
    asciiEnglishRatio: contained.length ? english / contained.length : 0,
    firstThreeTexts: contained.slice(0, 3).map((s) => s.text) };
}

const variants: Array<[string, Partial<DegradedDetectionOptions>]> = [
  ["default: 4 / 10s", {}], ["3 / 10s", { repeatCount: 3 }],
  ["4 / 15s", { windowSeconds: 15 }], ["3 / 15s", { repeatCount: 3, windowSeconds: 15 }],
];
const totals = variants.map(([variant, options]) => ({ variant, options, regions: 0, seconds: 0, oversized: 0 }));
for (const [jobId, chunks] of jobs) {
  const detected = analyze(chunks);
  const regions = detected.filter((r) => !r.oversized);
  console.log(JSON.stringify({ jobId, regions: regions.length,
    seconds: regions.reduce((sum, r) => sum + r.region.endSec - r.region.startSec, 0),
    repeat: regions.filter((r) => r.region.reasons.includes("repeat")).length,
    fragmentation: regions.filter((r) => r.region.reasons.includes("fragmentation")).length,
    oversized: detected.length - regions.length,
    // Longest first for review; both accepted and oversized regions are visible.
    details: [...detected].sort((a, b) => (b.region.endSec - b.region.startSec) - (a.region.endSec - a.region.startSec)).slice(0, 20).map(details),
  }));
  if (jobId === "f2836771-0107-4b4e-8462-59e5feff839e") {
    console.log(JSON.stringify({ targetJob: jobId,
      detected1444to1452: regions.some((r) => overlaps(r.region, 1444, 1452)),
      around1444to1452: detected.filter((r) => overlaps(r.region, 1444, 1452)).map(details),
      around300to600: detected.filter((r) => overlaps(r.region, 300, 600)).map(details),
    }));
  }
  for (const total of totals) {
    const results = analyze(chunks, total.options);
    for (const r of results) {
      if (r.oversized) total.oversized++;
      else { total.regions++; total.seconds += r.region.endSec - r.region.startSec; }
    }
  }
}
console.table(totals.map(({ options: _options, ...row }) => ({ ...row,
  deltaRegions: row.regions - totals[0].regions,
  deltaSeconds: row.seconds - totals[0].seconds,
})));
