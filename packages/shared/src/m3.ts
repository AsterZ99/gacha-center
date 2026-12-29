// M3 前端所需的目录契约：games / game_servers / sources（API `/api/v1/games`）
import { z } from 'zod';
import { rfc3339Schema, sourceTrustSchema } from './base.ts';

export const catalogSourceSchema = z.object({
  side: z.enum(['gacha', 'event']),
  sourceKey: z.string(),
  label: z.string(),
  url: z.string().nullable(),
  trust: sourceTrustSchema,
});

export const catalogServerSchema = z.object({
  id: z.string(),
  gameId: z.string(),
  code: z.string(),
  label: z.string(),
  timezone: z.string(),
  coreEntryId: z.string().nullable(),
  isDefault: z.boolean(),
  enabled: z.boolean(),
  sources: z.array(catalogSourceSchema),
});

export const catalogGameSchema = z.object({
  id: z.string(),
  name: z.string(),
  nameEn: z.string().nullable(),
  iconUrl: z.string().nullable(),
  color: z.string().nullable(),
  sortOrder: z.number().int(),
  servers: z.array(catalogServerSchema),
});

export const gamesResponseSchema = z.object({
  generatedAt: rfc3339Schema,
  items: z.array(catalogGameSchema),
});
export type CatalogGame = z.infer<typeof catalogGameSchema>;
export type CatalogServer = z.infer<typeof catalogServerSchema>;
export type CatalogSource = z.infer<typeof catalogSourceSchema>;
export type GamesResponse = z.infer<typeof gamesResponseSchema>;
