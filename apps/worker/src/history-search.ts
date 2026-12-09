import { createMessageFingerprint, OFFER_EXTRACTION_VERSION, type KeywordRule } from '@nossoradar/core';
import type { DetectionInput } from '@nossoradar/db';
import { HISTORY_SEARCH_DEFAULT_MAX_PAGES, HISTORY_SEARCH_DEFAULT_SINCE_DAYS } from '@nossoradar/shared';
import type { WAMessage } from '@whiskeysockets/baileys';

import { evaluateKeywords, extractMessage } from './message-filter.js';

/** `proto.HistorySync.HistorySyncType.ON_DEMAND` do Baileys (fixado em teste contra a lib). */
export const HISTORY_SYNC_ON_DEMAND = 6;

/** Mensagens por pedido (teto do WhatsApp para o histórico on-demand). */
export const HISTORY_PAGE_SIZE = 50;
/** Espera máxima pela resposta do celular a UM pedido. */
export const HISTORY_PAGE_TIMEOUT_MS = 30_000;
/** Pausa entre páginas, para não martelar o celular. */
export const HISTORY_PAGE_DELAY_MS = 3_000;

/** Desfechos (cardinalidade fechada da métrica `history_messages_total`). */
export type HistoryOutcome =
  | 'detected'
  | 'duplicate'
  | 'no_match'
  | 'out_of_category'
  | 'no_text'
  | 'too_old';

/** Mensagem a partir da qual se pede a página anterior. */
export interface HistoryAnchor {
  id: string;
  fromMe: boolean;
  timestampMs: number;
  /** De onde veio a âncora inicial (log): memória = mensagem vista ao vivo; banco = última detecção. */
  source?: 'memory' | 'db';
}

export interface HistoryGroup {
  jid: string;
  name: string;
  keywords: KeywordRule[];
}

export interface HistorySearchParams {
  groupJid?: string;
  maxPages?: number;
  sinceDays?: number;
}

/** Subconjunto do evento `messaging-history.set` que interessa aqui. */
export interface HistorySetEvent {
  messages: WAMessage[];
  syncType?: number | null;
  peerDataRequestSessionId?: string | null;
}

export interface HistorySearchDeps {
  /** Grupos monitorados (com keywords atuais). */
  groups(): HistoryGroup[];
  /** Âncora inicial do grupo (memória → banco); null = sem âncora. */
  getAnchor(jid: string): Promise<HistoryAnchor | null>;
  /** Pede ao celular `count` mensagens anteriores à âncora (resposta vem em `onHistorySet`). */
  requestPage(count: number, anchor: HistoryAnchor & { jid: string }): Promise<string | null | void>;
  /** Log só em LOG_LEVEL=debug (correlação de ids). Opcional. */
  debug?(msg: string): void;
  exists(jid: string, messageId: string): Promise<boolean>;
  insert(input: DetectionInput): Promise<string>;
  recordOutcome(jid: string, outcome: HistoryOutcome): void;
  sleep(ms: number): Promise<void>;
  now(): number;
  /** Geração do socket; mudou = reconectou → aborta o job. */
  generation(): number;
  /** Chamado uma vez ao fim, se alguma detecção foi gravada (atualiza o Painel). */
  onFinished(detected: number): Promise<void>;
}

type StopReason = 'empty' | 'timeout' | 'max_pages' | 'too_old' | 'aborted' | 'no_progress' | 'error';

interface GroupSummary {
  pages: number;
  messages: number;
  detected: number;
  duplicate: number;
  oldestMs: number | null;
  newestMs: number | null;
}

interface PendingPage {
  jid: string;
  /** Âncora do pedido em voo: mensagens mais novas que ela não pertencem a esta página. */
  anchorMs: number;
  resolve(messages: WAMessage[] | 'aborted'): void;
}

/** Prévia curta e single-line (privacidade: nunca o corpo todo). */
function preview(text: string, max = 40): string {
  const t = text.trim().replace(/\s+/g, ' ');
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function tsMs(message: WAMessage): number | null {
  const raw = message.messageTimestamp;
  return raw ? Number(raw.toString()) * 1000 : null;
}

const fmt = (ms: number | null): string => (ms === null ? 'n/a' : new Date(ms).toISOString());

/**
 * Busca em mensagens ANTIGAS dos grupos monitorados via histórico on-demand do WhatsApp
 * (`fetchMessageHistory`). Roda dentro do worker singleton (ADR-0004) — nunca abre socket.
 * Um job por vez; 1 pedido em voo; só respostas ON_DEMAND enquanto há job ativo.
 * Grava Detecções com o horário ORIGINAL, sem Telegram nem insight de preço.
 */
export class HistorySearcher {
  private running = false;
  private pending: PendingPage | null = null;
  private abortReason: string | null = null;
  /** Fingerprints (sender+texto+ts) vistos NO GRUPO em curso — reposts idênticos contam como duplicate. */
  private fingerprints = new Set<string>();

  constructor(private readonly deps: HistorySearchDeps) {}

  get isRunning(): boolean {
    return this.running;
  }

  /** Aborta o job em curso (ex.: socket reconectou). Sem job, não faz nada. */
  abort(reason: string): void {
    if (!this.running) return;
    this.abortReason = reason;
    this.pending?.resolve('aborted');
  }

  /** Entrada do evento `messaging-history.set`; ignora tudo que não seja a resposta esperada. */
  onHistorySet(event: HistorySetEvent): void {
    const pending = this.pending;
    if (!pending) return; // sem job/pedido em voo: syncs automáticos continuam ignorados
    if (event.syncType !== HISTORY_SYNC_ON_DEMAND) return;
    this.deps.debug?.(
      `[worker] histórico: messaging-history.set ON_DEMAND sessionId=${event.peerDataRequestSessionId ?? 'n/a'} ` +
        `mensagens=${event.messages.length}`,
    );
    // Evento vazio = página vazia (pode ser de outro pedido; aceito). Com mensagens, só vale
    // o que é do grupo do pedido em voo e não mais novo que a âncora: resposta atrasada de
    // outro grupo (ex.: o anterior deu timeout) é ignorada e seguimos esperando a nossa.
    const mine =
      event.messages.length === 0
        ? []
        : event.messages.filter((m) => {
            if (m.key?.remoteJid !== pending.jid) return false;
            const ms = tsMs(m);
            return ms === null || ms <= pending.anchorMs;
          });
    if (event.messages.length > 0 && mine.length === 0) {
      this.deps.debug?.('[worker] histórico: evento ON_DEMAND de outro pedido/chat — ignorado.');
      return;
    }
    this.pending = null;
    pending.resolve(mine);
  }

  async start(params: HistorySearchParams = {}): Promise<void> {
    if (this.running) {
      console.log('[worker] busca no histórico já em andamento — pedido ignorado.');
      return;
    }
    this.running = true;
    this.abortReason = null;
    this.fingerprints = new Set();
    const maxPages = params.maxPages ?? HISTORY_SEARCH_DEFAULT_MAX_PAGES;
    const sinceDays = params.sinceDays ?? HISTORY_SEARCH_DEFAULT_SINCE_DAYS;
    const generation = this.deps.generation();
    let totalDetected = 0;
    try {
      const groups = this.deps.groups().filter((g) => !params.groupJid || g.jid === params.groupJid);
      if (groups.length === 0) {
        console.log('[worker] busca no histórico: nenhum grupo monitorado correspondente.');
        return;
      }
      console.log(
        `[worker] busca no histórico iniciada: ${groups.length} grupo(s), até ${maxPages} página(s) ` +
          `de ${HISTORY_PAGE_SIZE}, últimos ${sinceDays} dia(s).`,
      );
      for (const group of groups) {
        if (this.stopRequested(generation)) break;
        totalDetected += await this.searchGroup(group, maxPages, sinceDays, generation);
      }
      console.log(`[worker] busca no histórico concluída: ${totalDetected} detecção(ões) nova(s).`);
    } catch (err) {
      console.error('[worker] busca no histórico falhou:', err);
    } finally {
      this.running = false;
      this.pending = null;
    }
    if (totalDetected > 0) {
      await this.deps.onFinished(totalDetected).catch((err: unknown) => {
        console.error('[worker] busca no histórico: falha ao avisar o Painel:', err);
      });
    }
  }

  private stopRequested(generation: number): boolean {
    return this.abortReason !== null || this.deps.generation() !== generation;
  }

  private async searchGroup(
    group: HistoryGroup,
    maxPages: number,
    sinceDays: number,
    generation: number,
  ): Promise<number> {
    const summary: GroupSummary = {
      pages: 0,
      messages: 0,
      detected: 0,
      duplicate: 0,
      oldestMs: null,
      newestMs: null,
    };
    let anchor = await this.deps.getAnchor(group.jid);
    if (!anchor) {
      console.log(`[worker] histórico: "${group.name}" sem âncora (nenhuma mensagem vista) — pulando.`);
      return 0;
    }
    const ageH = Math.round((this.deps.now() - anchor.timestampMs) / 3_600_000);
    console.log(
      `[worker] histórico "${group.name}": âncora da ${anchor.source === 'db' ? 'ÚLTIMA DETECÇÃO (banco)' : 'memória'}, ` +
        `${ageH}h de idade (${fmt(anchor.timestampMs)}).` +
        (anchor.source === 'db'
          ? ' Mensagens mais novas que a âncora NÃO serão buscadas (ainda não houve mensagem ao vivo neste boot).'
          : ''),
    );
    const cutoffMs = this.deps.now() - sinceDays * 24 * 60 * 60 * 1000;
    let reason: StopReason = 'max_pages';
    let retriedFromMe = false;
    // Dedup por fingerprint é POR GRUPO: o mesmo crosspost em outro grupo (outras keywords) vale.
    this.fingerprints = new Set();

    for (let page = 1; page <= maxPages; page++) {
      if (this.stopRequested(generation)) {
        reason = 'aborted';
        break;
      }
      const anchorMs = anchor.timestampMs;
      const response = new Promise<WAMessage[] | 'aborted'>((resolve) => {
        this.pending = { jid: group.jid, anchorMs, resolve };
      });
      try {
        const requestId = await this.deps.requestPage(HISTORY_PAGE_SIZE, { ...anchor, jid: group.jid });
        this.deps.debug?.(`[worker] histórico: pedido enviado em "${group.name}" requestId=${requestId ?? 'n/a'}.`);
      } catch (err) {
        console.error(`[worker] histórico: pedido falhou em "${group.name}":`, err);
        reason = 'error';
        break;
      }
      const result = await Promise.race([
        response,
        this.deps.sleep(HISTORY_PAGE_TIMEOUT_MS).then(() => 'timeout' as const),
      ]);
      this.pending = null;
      // Âncora do BANCO: não sabemos se a mensagem era da própria conta (sem coluna fromMe) e
      // o pedido usa fromMe=false. Se o 1º pedido não rendeu nada, tenta UMA vez com fromMe=true.
      const firstPage = summary.pages === 0;
      if (
        firstPage &&
        !retriedFromMe &&
        anchor.source === 'db' &&
        !anchor.fromMe &&
        (result === 'timeout' || (Array.isArray(result) && result.length === 0))
      ) {
        retriedFromMe = true;
        anchor = { ...anchor, fromMe: true };
        console.log(
          `[worker] histórico "${group.name}": âncora do banco sem resposta (${result === 'timeout' ? 'timeout' : 'vazia'}) — ` +
            'tentando de novo com fromMe=true (a mensagem pode ser da própria conta).',
        );
        page--;
        continue;
      }
      if (result === 'timeout') {
        console.warn(`[worker] histórico: sem resposta em ${HISTORY_PAGE_TIMEOUT_MS / 1000}s em "${group.name}".`);
        reason = 'timeout';
        break;
      }
      if (result === 'aborted' || this.stopRequested(generation)) {
        console.warn(
          `[worker] histórico abortado em "${group.name}": ${this.abortReason ?? 'socket reconectou'}.`,
        );
        reason = 'aborted';
        break;
      }
      if (result.length === 0) {
        reason = 'empty';
        break;
      }

      summary.pages++;
      const pageResult = await this.processPage(group, result, cutoffMs, summary);
      const oldest = pageResult.oldest;
      if (pageResult.reachedCutoff) {
        reason = 'too_old';
        break;
      }
      if (!oldest || oldest.id === anchor.id) {
        reason = 'no_progress';
        break;
      }
      anchor = oldest;
      if (page < maxPages) await this.deps.sleep(HISTORY_PAGE_DELAY_MS);
    }

    console.log(
      `[worker] histórico "${group.name}" (${reason}): ${summary.pages} página(s), ${summary.messages} mensagem(ns), ` +
        `${summary.detected} detectada(s), ${summary.duplicate} duplicada(s), ` +
        `faixa ${fmt(summary.oldestMs)} → ${fmt(summary.newestMs)}.`,
    );
    return summary.detected;
  }

  private async processPage(
    group: HistoryGroup,
    messages: WAMessage[],
    cutoffMs: number,
    summary: GroupSummary,
  ): Promise<{ oldest: HistoryAnchor | null; reachedCutoff: boolean }> {
    let oldest: HistoryAnchor | null = null;
    let reachedCutoff = false;

    for (const message of messages) {
      summary.messages++;
      const ms = tsMs(message);
      const id = message.key?.id ?? null;
      if (ms !== null) {
        summary.oldestMs = summary.oldestMs === null ? ms : Math.min(summary.oldestMs, ms);
        summary.newestMs = summary.newestMs === null ? ms : Math.max(summary.newestMs, ms);
        if (id && (!oldest || ms < oldest.timestampMs)) {
          oldest = { id, fromMe: message.key?.fromMe ?? false, timestampMs: ms };
        }
      }
      try {
        const outcome = await this.processMessage(group, message, ms, cutoffMs);
        if (outcome === 'too_old') reachedCutoff = true;
        if (outcome === 'detected') summary.detected++;
        if (outcome === 'duplicate') summary.duplicate++;
        this.deps.recordOutcome(group.jid, outcome);
      } catch (err) {
        console.error(`[worker] histórico: erro ao processar mensagem em "${group.name}":`, err);
      }
    }
    return { oldest, reachedCutoff };
  }

  private async processMessage(
    group: HistoryGroup,
    message: WAMessage,
    ms: number | null,
    cutoffMs: number,
  ): Promise<HistoryOutcome> {
    if (ms !== null && ms < cutoffMs) return 'too_old';
    if (!message.message) return 'no_text';
    const extracted = extractMessage(message);
    if (extracted.kind === 'no_text') return 'no_text';

    const fingerprint = createMessageFingerprint(extracted.sender ?? 'desconhecido', extracted.text, extracted.ts);
    if (fingerprint) {
      if (this.fingerprints.has(fingerprint)) return 'duplicate';
      this.fingerprints.add(fingerprint);
    }

    const verdict = evaluateKeywords(extracted.text, group.keywords);
    if (verdict.kind === 'no_match') return 'no_match';
    if (verdict.kind === 'out_of_category') return 'out_of_category';

    const messageId = message.key?.id ?? null;
    if (messageId && (await this.deps.exists(group.jid, messageId))) return 'duplicate';

    const { matched, offer } = verdict;
    await this.deps.insert({
      groupJid: group.jid,
      groupName: group.name,
      sender: extracted.sender,
      messageText: extracted.text,
      matchedKeywords: matched,
      messageId,
      messageTimestamp: extracted.messageTimestamp,
      detectedAt: extracted.messageTimestamp ?? new Date(this.deps.now()),
      notifiedTelegram: false,
      price: offer.price,
      productKey: offer.productKey,
      productTitle: offer.title,
      category: offer.category,
      extractionVersion: OFFER_EXTRACTION_VERSION,
    });
    console.log(
      `[worker] histórico: detecção em "${group.name}" (${fmt(ms)}): ${matched.join(', ')} — "${preview(extracted.text)}"`,
    );
    return 'detected';
  }
}
