import { z } from "zod";

const question_id = z.string().min(1);
export const Answer = z.union([
  z
    .object({
      question_id,
      selected: z
        .array(z.number().int().nonnegative())
        .min(1)
        .refine((a) => a.every((v, i) => i === 0 || v > (a[i - 1] ?? v))),
    })
    .strict(),
  z
    .object({
      question_id,
      text: z.string().refine((value) => value.trim().length > 0),
    })
    .strict(),
]);
export type AnswerPayload = z.infer<typeof Answer>;
