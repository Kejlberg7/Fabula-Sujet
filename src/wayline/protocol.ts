import { z } from 'zod';

const reference = z.string().trim().min(1).max(200);
const target = { context: reference };
const page = { offset: z.number().int().min(0).max(100_000) };
const creation = {
  ...target,
  requestId: z.string().regex(/^[a-f0-9]{64}$/),
  name: z.string().trim().min(1).max(160),
  summary: z.string().trim().min(1).max(800).nullable(),
};

export const commandSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('context') }),
  z.strictObject({ action: z.literal('structure'), ...target, ...page }),
  z.strictObject({
    action: z.literal('search'), ...target, ...page, query: reference,
    kind: z.enum(['person', 'thread', 'scene', 'event']).nullable(),
  }),
  z.strictObject({ action: z.literal('desk'), ...target, ...page, scene: reference, includeProse: z.boolean() }),
  z.strictObject({ action: z.literal('create_person'), ...creation }),
  z.strictObject({ action: z.literal('create_thread'), ...creation }),
  z.strictObject({ action: z.literal('create_event'), ...creation }),
  z.strictObject({ action: z.literal('create_scene'), ...creation, chapter: reference }),
]);

export type Command = z.infer<typeof commandSchema>;

export const pollReply = z.strictObject({
  version: z.literal(1),
  job: z.strictObject({
    id: z.uuid(),
    lease: z.uuid(),
    expiresAt: z.iso.datetime(),
    command: z.unknown(),
  }).nullable(),
});
