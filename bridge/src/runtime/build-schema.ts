import { z } from "zod";

// These fields can cross a repository-controlled supervisor file. Keep them
// bounded and path-free, and don't project arbitrary fields from worker data.
export const BuildSchema = z.object({
  version: z.string().max(100).regex(/^[\da-zA-Z.+-]+$/),
  release: z.string().max(100).regex(/^[\da-zA-Z.-]+$/).nullable(),
  sha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).nullable(),
  dirty: z.boolean().nullable(),
  built_at: z.string().datetime().nullable()
}).strict();
