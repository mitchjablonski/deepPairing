import { z } from "zod";

// Before Zod 4.6, UTC timestamps supplied by callers could omit seconds.
// Accept both forms where that input was persisted. Keep the original value
// for exact comparisons and leave server-generated timestamps strict.
export const LegacyUtcTimestampSchema = z.union([z.iso.datetime(), z.iso.datetime({ precision: -1 })]);
