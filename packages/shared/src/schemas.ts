import { z } from 'zod';

// --- Estado da conexão WhatsApp (singleton, escrito pelo worker) ---
export const connectionStatusSchema = z.enum([
  'disconnected',
  'connecting',
  'qr',
  'connected',
  'exhausted',
]);
export type ConnectionStatus = z.infer<typeof connectionStatusSchema>;

export const connectionStateSchema = z.object({
  status: connectionStatusSchema,
  qr: z.string().nullable(),
  lastConnectedAt: z.string().datetime().nullable(),
  updatedAt: z.string().datetime(),
});
export type ConnectionState = z.infer<typeof connectionStateSchema>;

// --- Grupo do WhatsApp (lista ao vivo, por JID) ---
export const whatsappGroupSchema = z.object({
  jid: z.string(),
  name: z.string(),
  participantCount: z.number().int().nonnegative().nullable(),
  updatedAt: z.string().datetime(),
});
export type WhatsappGroup = z.infer<typeof whatsappGroupSchema>;

// --- Palavra-chave (pertence a UM Grupo Monitorado) ---
export const keywordSchema = z.object({
  id: z.string().uuid(),
  monitoredGroupId: z.string().uuid(),
  term: z.string().min(1),
  /** Categorias em que vale (vazio = qualquer). Ex.: x3d → ['Processador', 'Kit']. */
  categories: z.array(z.string()),
  createdAt: z.string().datetime(),
});
export type Keyword = z.infer<typeof keywordSchema>;

// --- Grupo Monitorado (por JID, com keywords próprias) ---
export const monitoredGroupSchema = z.object({
  id: z.string().uuid(),
  jid: z.string(),
  name: z.string(),
  enabled: z.boolean(),
  createdAt: z.string().datetime(),
  keywords: z.array(keywordSchema),
});
export type MonitoredGroup = z.infer<typeof monitoredGroupSchema>;

// --- Detecção (evento de casamento) ---
export const detectionSchema = z.object({
  id: z.string().uuid(),
  groupJid: z.string(),
  groupName: z.string().nullable(),
  sender: z.string().nullable(),
  messageText: z.string(),
  matchedKeywords: z.array(z.string()),
  messageId: z.string().nullable(),
  detectedAt: z.string().datetime(),
  notifiedTelegram: z.boolean(),
  /** Preço/produto extraídos do texto (null se não identificados). */
  price: z.number().nullable(),
  productKey: z.string().nullable(),
  /** Categoria do produto (Processador, Monitor, TV, …); null em detecção não reprocessada. */
  category: z.string().nullable(),
});
export type Detection = z.infer<typeof detectionSchema>;

// --- Histórico de preço por produto ---
export const productSummarySchema = z.object({
  productKey: z.string(),
  /** Título da oferta mais recente do produto. */
  title: z.string().nullable(),
  category: z.string().nullable(),
  lastPrice: z.number(),
  lastSeenAt: z.string().datetime(),
  /** Ofertas distintas (1 por dia+preço — repostagens não contam). */
  offers: z.number().int().nonnegative(),
  minPrice: z.number(),
  medianPrice: z.number(),
});
export type ProductSummary = z.infer<typeof productSummarySchema>;

export const pricePointSchema = z.object({
  detectionId: z.string().uuid(),
  detectedAt: z.string().datetime(),
  price: z.number(),
  groupName: z.string().nullable(),
  title: z.string().nullable(),
});
export type PricePoint = z.infer<typeof pricePointSchema>;

export const productHistorySchema = z.object({
  productKey: z.string(),
  title: z.string().nullable(),
  /** Todas as detecções com preço, em ordem cronológica (inclui repostagens). */
  points: z.array(pricePointSchema),
  /** Estatísticas sobre as ofertas distintas (1 por dia+preço), como no alerta. */
  stats: z.object({
    offers: z.number().int().nonnegative(),
    median: z.number(),
    min: z.number(),
    max: z.number(),
  }),
});
export type ProductHistory = z.infer<typeof productHistorySchema>;

export const listProductsQuery = z.object({
  search: z.string().trim().max(100).optional(),
  category: z.string().min(1).optional(),
  limit: z.coerce.number().int().positive().max(500).optional(),
});
export type ListProductsQuery = z.infer<typeof listProductsQuery>;

// --- Usuário autenticado (single-user; ADR-0005) ---
export const authUserSchema = z.object({
  id: z.string().uuid(),
  email: z.string().email(),
  name: z.string().nullable(),
  avatarUrl: z.string().url().nullable(),
});
export type AuthUser = z.infer<typeof authUserSchema>;

// --- Contratos de entrada da API ---
export const createMonitoredGroupInput = z.object({
  jid: z.string().min(1),
  name: z.string().min(1),
  keywords: z.array(z.string().min(1)).default([]),
});
export type CreateMonitoredGroupInput = z.infer<typeof createMonitoredGroupInput>;

export const updateMonitoredGroupInput = z.object({
  enabled: z.boolean(),
});
export type UpdateMonitoredGroupInput = z.infer<typeof updateMonitoredGroupInput>;

export const addKeywordInput = z.object({
  term: z.string().min(1),
  categories: z.array(z.string().min(1)).max(30).default([]),
});

export const updateKeywordInput = z.object({
  categories: z.array(z.string().min(1)).max(30),
});
export type UpdateKeywordInput = z.infer<typeof updateKeywordInput>;
export type AddKeywordInput = z.infer<typeof addKeywordInput>;

// --- Query de listagem de Detecções ---
export const listDetectionsQuery = z.object({
  limit: z.coerce.number().int().positive().max(200).optional(),
  offset: z.coerce.number().int().nonnegative().optional(),
  groupJid: z.string().min(1).optional(),
  keyword: z.string().min(1).optional(),
  category: z.string().min(1).optional(),
  since: z.string().datetime().optional(),
});
export type ListDetectionsQuery = z.infer<typeof listDetectionsQuery>;

// --- Estatísticas ---
export const statsSchema = z.object({
  totalDetections: z.number().int().nonnegative(),
  perGroup: z.array(
    z.object({
      groupJid: z.string(),
      groupName: z.string().nullable(),
      count: z.number().int().nonnegative(),
    }),
  ),
  topKeywords: z.array(
    z.object({
      keyword: z.string(),
      count: z.number().int().nonnegative(),
    }),
  ),
});
export type Stats = z.infer<typeof statsSchema>;

// --- Busca no histórico de mensagens antigas (NOTIFY history_search_requested, web → worker) ---
export const HISTORY_SEARCH_DEFAULT_MAX_PAGES = 40;
export const HISTORY_SEARCH_DEFAULT_SINCE_DAYS = 90;

export const historySearchRequestSchema = z.object({
  /** Só este grupo (JID `…@g.us`); omitido = todos os Grupos Monitorados. */
  groupJid: z.string().min(1).optional(),
  /** Máximo de páginas (50 mensagens cada) por grupo. */
  maxPages: z.number().int().min(1).max(200).default(HISTORY_SEARCH_DEFAULT_MAX_PAGES),
  /** Até quantos dias para trás buscar. */
  sinceDays: z.number().int().min(1).max(365).default(HISTORY_SEARCH_DEFAULT_SINCE_DAYS),
});
export type HistorySearchRequest = z.infer<typeof historySearchRequestSchema>;

/**
 * Interpreta o payload bruto do NOTIFY: vazio → defaults; JSON inválido ou fora do
 * contrato → `null` (o chamador rejeita com log claro).
 */
export function parseHistorySearchPayload(payload: string): HistorySearchRequest | null {
  let raw: unknown = {};
  if (payload.trim() !== '') {
    try {
      raw = JSON.parse(payload);
    } catch {
      return null;
    }
  }
  const parsed = historySearchRequestSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}
