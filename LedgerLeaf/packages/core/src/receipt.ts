import { z } from 'zod';

export const actualReceipt = z.object({
  mode: z.enum(['preview', 'commit']), statementId: z.uuid(), budgetId: z.string().min(1).max(120),
  planned: z.number().int().nonnegative(), verified: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(), at: z.iso.datetime(),
});
export type Receipt = z.infer<typeof actualReceipt>;
