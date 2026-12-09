import { and, asc, count, desc, eq, gte, isNotNull, lt, ne, sql as dsql } from 'drizzle-orm';

import { db } from './client.js';
import {
  connectionState,
  detections,
  keywords,
  monitoredGroups,
  users,
  whatsappGroups,
} from './schema.js';

// --- connection_state (linha única id=1, seedada na migration) ---

export async function setConnecting(): Promise<void> {
  await db
    .update(connectionState)
    .set({ status: 'connecting', qr: null, updatedAt: new Date() })
    .where(eq(connectionState.id, 1));
}

export async function setQrCode(qr: string): Promise<void> {
  await db
    .update(connectionState)
    .set({ status: 'qr', qr, updatedAt: new Date() })
    .where(eq(connectionState.id, 1));
}

export async function setConnected(): Promise<void> {
  await db
    .update(connectionState)
    .set({ status: 'connected', qr: null, lastConnectedAt: new Date(), updatedAt: new Date() })
    .where(eq(connectionState.id, 1));
}

export async function setDisconnected(): Promise<void> {
  await db
    .update(connectionState)
    .set({ status: 'disconnected', qr: null, updatedAt: new Date() })
    .where(eq(connectionState.id, 1));
}

/**
 * Marca a Sessão como `exhausted`: o worker esgotou as tentativas de QR e parou,
 * aguardando um reconnect manual (botão "Gerar novo QR" no Painel).
 */
export async function setExhausted(): Promise<void> {
  await db
    .update(connectionState)
    .set({ status: 'exhausted', qr: null, updatedAt: new Date() })
    .where(eq(connectionState.id, 1));
}

export interface ConnectionStateRow {
  status: string;
  qr: string | null;
  lastConnectedAt: Date | null;
  updatedAt: Date;
}

/** Lê a linha única (id=1) do estado da conexão WhatsApp. */
export async function getConnectionState(): Promise<ConnectionStateRow | null> {
  const rows = await db
    .select({
      status: connectionState.status,
      qr: connectionState.qr,
      lastConnectedAt: connectionState.lastConnectedAt,
      updatedAt: connectionState.updatedAt,
    })
    .from(connectionState)
    .where(eq(connectionState.id, 1))
    .limit(1);
  return rows[0] ?? null;
}

// --- whatsapp_groups (cache da lista ao vivo) ---

export interface WhatsappGroupInput {
  jid: string;
  name: string;
  participantCount: number | null;
}

export async function upsertWhatsappGroups(groups: WhatsappGroupInput[]): Promise<void> {
  if (groups.length === 0) return;
  await db
    .insert(whatsappGroups)
    .values(groups.map((g) => ({ ...g, updatedAt: new Date() })))
    .onConflictDoUpdate({
      target: whatsappGroups.jid,
      set: {
        name: dsql`excluded.name`,
        participantCount: dsql`excluded.participant_count`,
        updatedAt: new Date(),
      },
    });
}

export interface WhatsappGroupRow {
  jid: string;
  name: string;
  participantCount: number | null;
  updatedAt: Date;
}

/** Lista o cache da lista ao vivo de grupos do WhatsApp (ordenado por nome). */
export async function listWhatsappGroups(): Promise<WhatsappGroupRow[]> {
  return db
    .select({
      jid: whatsappGroups.jid,
      name: whatsappGroups.name,
      participantCount: whatsappGroups.participantCount,
      updatedAt: whatsappGroups.updatedAt,
    })
    .from(whatsappGroups)
    .orderBy(asc(whatsappGroups.name));
}

// --- monitored_groups + keywords (para o filtro por JID) ---

export interface MonitoredGroupWithKeywords {
  jid: string;
  name: string;
  enabled: boolean;
  /** Regras: termo + categorias em que vale (vazio = qualquer). */
  keywords: { term: string; categories: string[] }[];
}

export async function listMonitoredGroupsWithKeywords(): Promise<MonitoredGroupWithKeywords[]> {
  const rows = await db
    .select({
      jid: monitoredGroups.jid,
      name: monitoredGroups.name,
      enabled: monitoredGroups.enabled,
      term: keywords.term,
      categories: keywords.categories,
    })
    .from(monitoredGroups)
    .leftJoin(keywords, eq(keywords.monitoredGroupId, monitoredGroups.id));

  const byJid = new Map<string, MonitoredGroupWithKeywords>();
  for (const row of rows) {
    let group = byJid.get(row.jid);
    if (!group) {
      group = { jid: row.jid, name: row.name, enabled: row.enabled, keywords: [] };
      byJid.set(row.jid, group);
    }
    if (row.term) group.keywords.push({ term: row.term, categories: row.categories ?? [] });
  }
  return [...byJid.values()];
}

/** Grupo Monitorado completo (com keywords e ids), para a UI/API. */
export interface MonitoredGroupRow {
  id: string;
  jid: string;
  name: string;
  enabled: boolean;
  createdAt: Date;
  keywords: KeywordRow[];
}

/** Lista os Grupos Monitorados com suas Palavras-chave (incluindo ids), para a API. */
export async function listMonitoredGroups(): Promise<MonitoredGroupRow[]> {
  const rows = await db
    .select({
      id: monitoredGroups.id,
      jid: monitoredGroups.jid,
      name: monitoredGroups.name,
      enabled: monitoredGroups.enabled,
      createdAt: monitoredGroups.createdAt,
      keywordId: keywords.id,
      keywordTerm: keywords.term,
      keywordCategories: keywords.categories,
      keywordCreatedAt: keywords.createdAt,
    })
    .from(monitoredGroups)
    .leftJoin(keywords, eq(keywords.monitoredGroupId, monitoredGroups.id))
    .orderBy(asc(monitoredGroups.createdAt), asc(keywords.createdAt));

  const byId = new Map<string, MonitoredGroupRow>();
  for (const row of rows) {
    let group = byId.get(row.id);
    if (!group) {
      group = {
        id: row.id,
        jid: row.jid,
        name: row.name,
        enabled: row.enabled,
        createdAt: row.createdAt,
        keywords: [],
      };
      byId.set(row.id, group);
    }
    if (row.keywordId && row.keywordTerm && row.keywordCreatedAt) {
      group.keywords.push({
        id: row.keywordId,
        monitoredGroupId: row.id,
        term: row.keywordTerm,
        categories: row.keywordCategories ?? [],
        createdAt: row.keywordCreatedAt,
      });
    }
  }
  return [...byId.values()];
}

/** Busca UM Grupo Monitorado por id (com suas keywords), consulta escopada. */
export async function getMonitoredGroupById(id: string): Promise<MonitoredGroupRow | null> {
  const rows = await db
    .select({
      id: monitoredGroups.id,
      jid: monitoredGroups.jid,
      name: monitoredGroups.name,
      enabled: monitoredGroups.enabled,
      createdAt: monitoredGroups.createdAt,
      keywordId: keywords.id,
      keywordTerm: keywords.term,
      keywordCategories: keywords.categories,
      keywordCreatedAt: keywords.createdAt,
    })
    .from(monitoredGroups)
    .leftJoin(keywords, eq(keywords.monitoredGroupId, monitoredGroups.id))
    .where(eq(monitoredGroups.id, id))
    .orderBy(asc(keywords.createdAt));

  const first = rows[0];
  if (!first) return null;

  const group: MonitoredGroupRow = {
    id: first.id,
    jid: first.jid,
    name: first.name,
    enabled: first.enabled,
    createdAt: first.createdAt,
    keywords: [],
  };
  for (const row of rows) {
    if (row.keywordId && row.keywordTerm && row.keywordCreatedAt) {
      group.keywords.push({
        id: row.keywordId,
        monitoredGroupId: row.id,
        term: row.keywordTerm,
        categories: row.keywordCategories ?? [],
        createdAt: row.keywordCreatedAt,
      });
    }
  }
  return group;
}

export interface CreateMonitoredGroupArgs {
  jid: string;
  name: string;
  keywords?: string[];
}

/** Cria um Grupo Monitorado (por JID) com suas Palavras-chave iniciais. */
export async function createMonitoredGroup(
  args: CreateMonitoredGroupArgs,
): Promise<MonitoredGroupRow> {
  return db.transaction(async (tx) => {
    const inserted = await tx
      .insert(monitoredGroups)
      .values({ jid: args.jid, name: args.name })
      .returning({ id: monitoredGroups.id });
    const group = inserted[0];
    if (!group) throw new Error('falha ao criar grupo monitorado');

    const terms = [...new Set((args.keywords ?? []).map((t) => t.trim()).filter(Boolean))];
    if (terms.length > 0) {
      await tx
        .insert(keywords)
        .values(terms.map((term) => ({ monitoredGroupId: group.id, term })));
    }
    return group.id;
  }).then(async (id) => {
    const created = await getMonitoredGroupById(id);
    if (!created) throw new Error('grupo monitorado não encontrado após criação');
    return created;
  });
}

/** Liga/desliga um Grupo Monitorado. Retorna o grupo atualizado (ou null se inexistente). */
export async function setMonitoredGroupEnabled(
  id: string,
  enabled: boolean,
): Promise<MonitoredGroupRow | null> {
  const updated = await db
    .update(monitoredGroups)
    .set({ enabled })
    .where(eq(monitoredGroups.id, id))
    .returning({ id: monitoredGroups.id });
  if (updated.length === 0) return null;
  return getMonitoredGroupById(id);
}

/** Remove um Grupo Monitorado (keywords caem em cascata). Retorna true se removeu. */
export async function deleteMonitoredGroup(id: string): Promise<boolean> {
  const removed = await db
    .delete(monitoredGroups)
    .where(eq(monitoredGroups.id, id))
    .returning({ id: monitoredGroups.id });
  return removed.length > 0;
}

export interface KeywordRow {
  id: string;
  monitoredGroupId: string;
  term: string;
  categories: string[];
  createdAt: Date;
}

/** Adiciona uma Palavra-chave a um Grupo Monitorado. Retorna null se o grupo não existe. */
export async function addKeyword(
  monitoredGroupId: string,
  term: string,
  categories: string[] = [],
): Promise<KeywordRow | null> {
  const group = await db
    .select({ id: monitoredGroups.id })
    .from(monitoredGroups)
    .where(eq(monitoredGroups.id, monitoredGroupId))
    .limit(1);
  if (group.length === 0) return null;

  const inserted = await db
    .insert(keywords)
    .values({ monitoredGroupId, term: term.trim(), categories })
    .onConflictDoNothing({ target: [keywords.monitoredGroupId, keywords.term] })
    .returning();
  const row = inserted[0];
  if (row) return row;

  // Já existia (conflito): se vieram categorias, elas valem (senão o POST "salvaria"
  // a restrição em silêncio sem aplicar). Sem categorias, devolve a existente intacta.
  if (categories.length > 0) {
    const updated = await db
      .update(keywords)
      .set({ categories: [...new Set(categories)] })
      .where(and(eq(keywords.monitoredGroupId, monitoredGroupId), eq(keywords.term, term.trim())))
      .returning();
    if (updated[0]) return updated[0];
  }
  const existing = await db
    .select()
    .from(keywords)
    .where(and(eq(keywords.monitoredGroupId, monitoredGroupId), eq(keywords.term, term.trim())))
    .limit(1);
  return existing[0] ?? null;
}

/** Define em quais categorias a Palavra-chave vale ([] = qualquer). null se não existe. */
export async function setKeywordCategories(
  id: string,
  categories: string[],
): Promise<KeywordRow | null> {
  const updated = await db
    .update(keywords)
    .set({ categories: [...new Set(categories)] })
    .where(eq(keywords.id, id))
    .returning();
  return updated[0] ?? null;
}

/** Remove uma Palavra-chave por id. Retorna true se removeu. */
export async function deleteKeyword(id: string): Promise<boolean> {
  const removed = await db
    .delete(keywords)
    .where(eq(keywords.id, id))
    .returning({ id: keywords.id });
  return removed.length > 0;
}

// --- detections ---

export interface DetectionInput {
  groupJid: string;
  groupName: string | null;
  sender: string | null;
  messageText: string;
  matchedKeywords: string[];
  messageId: string | null;
  /** Horário original da mensagem no WhatsApp (null se ausente). */
  messageTimestamp: Date | null;
  /** Oferta extraída do texto (@nossoradar/core extractOffer). */
  price: number | null;
  productKey: string | null;
  productTitle: string | null;
  category: string | null;
  extractionVersion: number;
  /** Só para detecções de histórico: horário original (default do banco = agora). */
  detectedAt?: Date;
  /** Histórico nunca notifica o Telegram; omitido = false (default do banco). */
  notifiedTelegram?: boolean;
}

export async function insertDetection(input: DetectionInput): Promise<string> {
  const rows = await db.insert(detections).values(input).returning({ id: detections.id });
  const row = rows[0];
  if (!row) throw new Error('falha ao inserir detecção');
  return row.id;
}

/** Já existe detecção desta mensagem (idempotência da busca no histórico)? */
export async function detectionExistsByMessageId(groupJid: string, messageId: string): Promise<boolean> {
  const rows = await db
    .select({ id: detections.id })
    .from(detections)
    .where(and(eq(detections.groupJid, groupJid), eq(detections.messageId, messageId)))
    .limit(1);
  return rows.length > 0;
}

/**
 * Âncora para pedir histórico: a detecção mais recente do grupo com `message_id` e
 * `message_timestamp` conhecidos (sem coluna `fromMe`: a mensagem pode ter sido da própria conta, pois o
 * ao vivo não as exclui; o worker tenta `fromMe=false` e, se falhar, `fromMe=true`).
 */
export async function getLatestDetectionAnchor(
  groupJid: string,
): Promise<{ messageId: string; messageTimestamp: Date } | null> {
  const rows = await db
    .select({ messageId: detections.messageId, messageTimestamp: detections.messageTimestamp })
    .from(detections)
    .where(
      and(
        eq(detections.groupJid, groupJid),
        isNotNull(detections.messageId),
        isNotNull(detections.messageTimestamp),
      ),
    )
    .orderBy(desc(detections.messageTimestamp))
    .limit(1);
  const row = rows[0];
  if (!row?.messageId || !row.messageTimestamp) return null;
  return { messageId: row.messageId, messageTimestamp: row.messageTimestamp };
}

/**
 * Preços ANTERIORES do mesmo produto, sem repostagens: um ponto por (dia, preço) no fuso
 * de Brasília — o IURI reposta a mesma oferta várias vezes no dia, o que puxaria a mediana.
 */
export async function getPreviousPrices(productKey: string, excludeId: string): Promise<number[]> {
  const day = dsql`(${detections.detectedAt} at time zone 'America/Sao_Paulo')::date`;
  const rows = await db
    .selectDistinctOn([day, detections.price], { price: detections.price })
    .from(detections)
    .where(
      and(
        eq(detections.productKey, productKey),
        ne(detections.id, excludeId),
        isNotNull(detections.price),
      ),
    );
  return rows.map((r) => r.price).filter((p): p is number => p !== null);
}

export interface ProductSummaryRow {
  productKey: string;
  title: string | null;
  category: string | null;
  lastPrice: number;
  lastSeenAt: Date;
  offers: number;
  minPrice: number;
  medianPrice: number;
}

/**
 * Produtos com histórico de preço, do visto mais recentemente ao mais antigo. Ofertas e
 * mediana contam 1 ponto por (dia em BRT, preço), igual ao alerta (getPreviousPrices).
 */
export async function listProducts(
  opts: { search?: string; category?: string; limit?: number } = {},
): Promise<ProductSummaryRow[]> {
  const limit = Math.min(Math.max(opts.limit ?? 200, 1), 500);
  // % e _ digitados são literais (escapados), não curingas do ILIKE.
  const search = opts.search?.trim()
    ? `%${opts.search.trim().replace(/[\\%_]/g, (c) => `\\${c}`)}%`
    : null;
  const category = opts.category ?? null;
  const rows = await db.execute<{
    product_key: string;
    product_title: string | null;
    category: string | null;
    last_price: string;
    last_seen_at: Date | string;
    offers: number;
    min_price: string;
    median_price: string | number;
  }>(dsql`
    with pts as (
      select distinct on (product_key, (detected_at at time zone 'America/Sao_Paulo')::date, price)
        product_key, price
      from ${detections}
      where product_key is not null and price is not null
    ),
    latest as (
      select distinct on (product_key)
        product_key, product_title, category, price as last_price, detected_at as last_seen_at
      from ${detections}
      where product_key is not null and price is not null
      order by product_key, detected_at desc
    )
    select l.product_key, l.product_title, l.category, l.last_price, l.last_seen_at,
      count(*)::int as offers,
      min(p.price) as min_price,
      percentile_cont(0.5) within group (order by p.price) as median_price
    from latest l
    join pts p on p.product_key = l.product_key
    where (${search}::text is null or l.product_title ilike ${search})
      and (${category}::text is null or l.category = ${category})
    group by l.product_key, l.product_title, l.category, l.last_price, l.last_seen_at
    order by l.last_seen_at desc
    limit ${limit}
  `);
  return [...rows].map((r) => ({
    productKey: r.product_key,
    title: r.product_title,
    category: r.category,
    lastPrice: Number(r.last_price),
    lastSeenAt: new Date(r.last_seen_at),
    offers: r.offers,
    minPrice: Number(r.min_price),
    medianPrice: Number(r.median_price),
  }));
}

export interface PricePointRow {
  detectionId: string;
  detectedAt: Date;
  price: number;
  groupName: string | null;
  title: string | null;
}

/** Todas as detecções com preço de um produto, em ordem cronológica. */
export async function getProductPricePoints(productKey: string): Promise<PricePointRow[]> {
  const rows = await db
    .select({
      detectionId: detections.id,
      detectedAt: detections.detectedAt,
      price: detections.price,
      groupName: detections.groupName,
      title: detections.productTitle,
    })
    .from(detections)
    .where(and(eq(detections.productKey, productKey), isNotNull(detections.price)))
    .orderBy(asc(detections.detectedAt));
  return rows.flatMap((r) => (r.price === null ? [] : [{ ...r, price: r.price }]));
}

/** Detecções extraídas com versão de regra antiga (ou nunca extraídas) — para o backfill. */
export async function listDetectionsPendingExtraction(
  version: number,
  limit: number,
): Promise<{ id: string; messageText: string }[]> {
  return db
    .select({ id: detections.id, messageText: detections.messageText })
    .from(detections)
    .where(lt(detections.extractionVersion, version))
    .limit(limit);
}

export interface DetectionOfferUpdate {
  price: number | null;
  productKey: string | null;
  productTitle: string | null;
  category: string | null;
  extractionVersion: number;
}

export async function updateDetectionOffer(id: string, offer: DetectionOfferUpdate): Promise<void> {
  await db.update(detections).set(offer).where(eq(detections.id, id));
}

export async function markDetectionNotified(id: string): Promise<void> {
  await db.update(detections).set({ notifiedTelegram: true }).where(eq(detections.id, id));
}

export interface DetectionRow {
  id: string;
  groupJid: string;
  groupName: string | null;
  sender: string | null;
  messageText: string;
  matchedKeywords: string[];
  messageId: string | null;
  detectedAt: Date;
  notifiedTelegram: boolean;
  price: number | null;
  productKey: string | null;
  category: string | null;
}

export interface ListDetectionsFilters {
  limit?: number;
  offset?: number;
  groupJid?: string;
  keyword?: string;
  category?: string;
  since?: Date;
}

export interface ListDetectionsResult {
  items: DetectionRow[];
  total: number;
  limit: number;
  offset: number;
}

/** Lista Detecções paginadas com filtros opcionais (grupo, keyword, data). */
export async function listDetections(
  filters: ListDetectionsFilters = {},
): Promise<ListDetectionsResult> {
  const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200);
  const offset = Math.max(filters.offset ?? 0, 0);

  const conditions = [];
  if (filters.groupJid) conditions.push(eq(detections.groupJid, filters.groupJid));
  if (filters.since) conditions.push(gte(detections.detectedAt, filters.since));
  if (filters.category) conditions.push(eq(detections.category, filters.category));
  if (filters.keyword) {
    // matchedKeywords é text[]; usa o operador de contains do Postgres.
    conditions.push(dsql`${detections.matchedKeywords} @> ARRAY[${filters.keyword}]::text[]`);
  }
  const where = conditions.length > 0 ? and(...conditions) : undefined;

  const items = await db
    .select()
    .from(detections)
    .where(where)
    .orderBy(desc(detections.detectedAt))
    .limit(limit)
    .offset(offset);

  const totalRows = await db
    .select({ value: count() })
    .from(detections)
    .where(where);
  const total = totalRows[0]?.value ?? 0;

  return { items, total, limit, offset };
}

export interface StatsResult {
  totalDetections: number;
  perGroup: { groupJid: string; groupName: string | null; count: number }[];
  topKeywords: { keyword: string; count: number }[];
}

/** Estatísticas: total de Detecções, contagem por grupo e top Palavras-chave. */
export async function getStats(): Promise<StatsResult> {
  const totalRows = await db.select({ value: count() }).from(detections);
  const totalDetections = totalRows[0]?.value ?? 0;

  const perGroup = await db
    .select({
      groupJid: detections.groupJid,
      groupName: dsql<string | null>`max(${detections.groupName})`,
      count: count(),
    })
    .from(detections)
    .groupBy(detections.groupJid)
    .orderBy(desc(count()));

  const topKeywordsRows = await db
    .select({
      keyword: dsql<string>`kw`,
      count: dsql<number>`count(*)::int`,
    })
    .from(dsql`${detections}, unnest(${detections.matchedKeywords}) AS kw`)
    .groupBy(dsql`kw`)
    .orderBy(dsql`count(*) DESC`)
    .limit(20);

  return {
    totalDetections,
    perGroup: perGroup.map((g) => ({
      groupJid: g.groupJid,
      groupName: g.groupName,
      count: g.count,
    })),
    topKeywords: topKeywordsRows.map((k) => ({ keyword: k.keyword, count: Number(k.count) })),
  };
}

// --- users (single-user; ADR-0005) ---

export interface UserRow {
  id: string;
  email: string;
  name: string | null;
  avatarUrl: string | null;
}

export interface UpsertUserArgs {
  email: string;
  name?: string | null;
  avatarUrl?: string | null;
}

/** Upsert do Usuário por e-mail (a allowlist é checada ANTES, na camada da API). */
export async function upsertUser(args: UpsertUserArgs): Promise<UserRow> {
  const email = args.email.toLowerCase();
  const rows = await db
    .insert(users)
    .values({ email, name: args.name ?? null, avatarUrl: args.avatarUrl ?? null })
    .onConflictDoUpdate({
      target: users.email,
      set: { name: args.name ?? null, avatarUrl: args.avatarUrl ?? null },
    })
    .returning({
      id: users.id,
      email: users.email,
      name: users.name,
      avatarUrl: users.avatarUrl,
    });
  const row = rows[0];
  if (!row) throw new Error('falha ao fazer upsert do usuário');
  return row;
}

/** Busca um Usuário por id. */
export async function getUserById(id: string): Promise<UserRow | null> {
  const rows = await db
    .select({
      id: users.id,
      email: users.email,
      name: users.name,
      avatarUrl: users.avatarUrl,
    })
    .from(users)
    .where(eq(users.id, id))
    .limit(1);
  return rows[0] ?? null;
}
