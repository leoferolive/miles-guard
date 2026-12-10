import {
  getMessageText,
  keywordAppliesTo,
  matchKeywords,
  type KeywordRule,
  unwrapEnvelopes,
  type WAMessageContent,
} from '@nossoradar/core';
import { WAMessageStubType, type WAMessage } from '@whiskeysockets/baileys';

import { safeExtractOffer } from './offer.js';

/**
 * Lógica de filtro COMPARTILHADA entre a mensagem ao vivo (`handleMessage`) e a busca no
 * histórico (`history-search.ts`): mesma extração de texto, mesmo match de keywords e
 * mesma curadoria por categoria. Funções puras (sem I/O).
 */

export type ExtractedMessage =
  | {
      kind: 'no_text';
      keys: string[];
      /** Chaves do conteúdo desembrulhado (sem `messageContextInfo`) — diagnóstico do histórico. */
      innerKeys: string[];
    }
  | {
      kind: 'ok';
      keys: string[];
      text: string;
      sender: string | null;
      /** Epoch em segundos (agora, se o WhatsApp não informou). */
      ts: number;
      /** Horário de postagem (null se o WhatsApp não informou). */
      messageTimestamp: Date | null;
    };

/** Desfecho de uma mensagem SEM `message`: falha de descriptografia, notificação de grupo ou vazio inesperado. */
export type EmptyMessageOutcome = 'decrypt_failed' | 'stub' | 'no_content';

/** Classifica uma mensagem sem conteúdo (`message.message` ausente) pelo `messageStubType`. */
export function classifyEmptyMessage(message: WAMessage): EmptyMessageOutcome {
  const stubType = message.messageStubType;
  return stubType === WAMessageStubType.CIPHERTEXT ? 'decrypt_failed' : stubType ? 'stub' : 'no_content';
}

/** Texto + remetente + horário de uma mensagem que TEM conteúdo (`message.message`). */
export function extractMessage(message: WAMessage): ExtractedMessage {
  const keys = Object.keys(message.message ?? {});
  const text = message.message ? getMessageText(message.message as unknown as WAMessageContent) : null;
  if (!text || text.trim().length === 0) {
    const innerKeys = message.message
      ? Object.keys(unwrapEnvelopes(message.message as unknown as WAMessageContent)).filter(
          (k) => k !== 'messageContextInfo',
        )
      : [];
    return { kind: 'no_text', keys, innerKeys };
  }

  const participant = message.key?.participant ? message.key.participant.split('@')[0] : undefined;
  const sender = message.pushName ?? participant ?? null;

  const tsRaw = message.messageTimestamp;
  const ts = tsRaw ? Number(tsRaw.toString()) : Math.floor(Date.now() / 1000);
  // Horário em que a mensagem foi postada (null se o WhatsApp não informou) — permite
  // medir o atraso real entre a postagem e a detecção (detected_at).
  const messageTimestamp = tsRaw ? new Date(ts * 1000) : null;
  return { kind: 'ok', keys, text, sender, ts, messageTimestamp };
}

export type KeywordVerdict =
  | { kind: 'no_match' }
  | { kind: 'out_of_category'; textual: KeywordRule[]; offer: ReturnType<typeof safeExtractOffer> }
  | { kind: 'match'; matched: string[]; offer: ReturnType<typeof safeExtractOffer> };

/** Keywords do grupo → texto → oferta/categoria → keywords que valem para a categoria. */
export function evaluateKeywords(text: string, keywords: KeywordRule[]): KeywordVerdict {
  const textual = keywords.filter((k) => matchKeywords(text, [k.term]).length > 0);
  if (textual.length === 0) return { kind: 'no_match' };

  // Preço, produto e CATEGORIA (puro, sem I/O). A categoria decide se a Palavra-chave
  // vale aqui (ex.: x3d só em Processador — gabinete "ideal para 5800x3d" não).
  const offer = safeExtractOffer(text);
  const matched = textual.filter((k) => keywordAppliesTo(k, offer.category)).map((k) => k.term);
  if (matched.length === 0) return { kind: 'out_of_category', textual, offer };
  return { kind: 'match', matched, offer };
}
