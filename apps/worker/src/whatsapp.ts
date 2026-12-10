import { mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';

import {
  createMessageFingerprint,
  type KeywordRule,
  OFFER_EXTRACTION_VERSION,
  priceInsight,
  type PriceInsight,
} from '@nossoradar/core';
import {
  detectionExistsByMessageId,
  getLatestDetectionAnchor,
  getPreviousPrices,
  insertDetection,
  listMonitoredGroupsWithKeywords,
  markDetectionNotified,
  notify,
  setConnected,
  setConnecting,
  setDisconnected,
  setExhausted,
  setQrCode,
  upsertWhatsappGroups,
} from '@nossoradar/db';
import { NOTIFY_CHANNELS, type HistorySearchRequest } from '@nossoradar/shared';
import {
  DisconnectReason,
  makeWASocket,
  useMultiFileAuthState,
  type BaileysEventMap,
  type WAMessage,
  type WASocket,
} from '@whiskeysockets/baileys';

import { env } from './env.js';
import { resolveWaVersion } from './wa-version.js';
import {
  detectionsCounter,
  historyMessagesCounter,
  monitoredMessagesCounter,
  setWhatsappConnectionState,
  upsertMessagesCounter,
} from './metrics.js';
import { HistorySearcher, type HistoryAnchor } from './history-search.js';
import { classifyEmptyMessage, evaluateKeywords, extractMessage } from './message-filter.js';
import { formatAlertTime, formatDetectionAlert, TelegramNotifier } from './telegram.js';

/** Teto para a consulta do histórico de preço: o alerta não espera mais que isso. */
const PRICE_HISTORY_TIMEOUT_MS = 2_000;

/** Desfecho de uma mensagem de grupo monitorado (para log + métrica). */
type MessageOutcome =
  | 'detected'
  | 'no_text'
  | 'dedup'
  | 'no_match'
  | 'out_of_category'
  | 'no_content'
  | 'decrypt_failed'
  | 'stub';

/** Tipos de upsert conhecidos do Baileys; o resto vira `other` (cardinalidade fechada). */
const UPSERT_TYPES = new Set(['notify', 'append']);

/** Prévia curta e single-line do texto para logs (privacidade: nunca o corpo todo). */
function preview(text: string, max = 40): string {
  const t = text.trim().replace(/\s+/g, ' ');
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

interface MonitoredGroup {
  jid: string;
  name: string;
  enabled: boolean;
  keywords: KeywordRule[];
}

/** Tempo máximo esperando o logout do WhatsApp no repareamento. */
const LOGOUT_TIMEOUT_MS = 10_000;
/** Teto da espera por gravações de credenciais pendentes antes de limpar a Sessão. */
const CRED_WRITE_DRAIN_TIMEOUT_MS = 5_000;

/**
 * Worker WhatsApp (singleton — ADR-0004). Mantém UMA conexão Baileys, aplica o filtro
 * por JID e grava Detecções no Postgres, notificando via LISTEN/NOTIFY e Telegram.
 *
 * Invariante de singleton em processo: cada `connect()` derruba o socket anterior
 * (`teardownSocket`) e usa um contador de geração para ignorar eventos de sockets
 * obsoletos — evitando duas conexões Baileys simultâneas na mesma conta.
 */
export class WhatsAppWorker {
  private sock: WASocket | null = null;
  private generation = 0;
  /** Repareamento em curso (logout → limpeza → connect); pedidos concorrentes reusam a mesma promise. */
  private repairInFlight: Promise<void> | null = null;
  /** Gravações de credenciais em andamento (drenadas antes de apagar a Sessão no repareamento). */
  private readonly pendingCredWrites = new Set<Promise<void>>();
  private monitored = new Map<string, MonitoredGroup>();
  private readonly dedup = new Map<string, number>();
  private readonly telegram = new TelegramNotifier();
  private reconnectAttempts = 0;
  private readonly maxReconnectAttempts = 5;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  /**
   * Throttle do WARN de `no_text`: no máximo 1 log a cada 60s por (jid+tipo de
   * mensagem), para um grupo que só manda mídia/sticker não inundar o log. A
   * métrica `monitoredMessagesCounter` NUNCA é throttled — só o log textual.
   */
  private readonly noTextLogThrottle = new Map<string, number>();
  /**
   * Lock in-flight de `connect()`: serializa chamadas concorrentes para NUNCA criar
   * dois sockets Baileys simultâneos (ADR-0004). Entre o teardown síncrono e o
   * `makeWASocket` há awaits (auth state, NOTIFY, fetch de versão); sem o lock, um
   * segundo `connect()` (2º clique em "Gerar novo QR" ou reconnect automático
   * sobrepondo o manual) entraria nessa janela e abriria uma 2ª conexão à conta.
   */
  private connecting: Promise<void> | null = null;
  /** Conexão WhatsApp efetivamente aberta (evento `open`); pré-requisito da busca no histórico. */
  private connectionOpen = false;
  /** Última mensagem vista por grupo monitorado: âncora da busca no histórico. */
  private readonly lastSeen = new Map<string, HistoryAnchor>();
  private readonly history = new HistorySearcher({
    groups: () => [...this.monitored.values()],
    getAnchor: async (jid) => {
      const seen = this.lastSeen.get(jid);
      if (seen) return { ...seen, source: 'memory' };
      const row = await getLatestDetectionAnchor(jid);
      return row
        ? // fromMe desconhecido no banco: começa com false; o HistorySearcher tenta true se falhar.
          { id: row.messageId, fromMe: false, timestampMs: row.messageTimestamp.getTime(), source: 'db' }
        : null;
    },
    requestPage: async (count, anchor) => {
      if (!this.sock) throw new Error('socket indisponível');
      return this.sock.fetchMessageHistory(
        count,
        { remoteJid: anchor.jid, id: anchor.id, fromMe: anchor.fromMe },
        anchor.timestampMs,
      );
    },
    exists: detectionExistsByMessageId,
    insert: insertDetection,
    recordOutcome: (jid, outcome) => historyMessagesCounter.inc({ group_jid: jid, outcome }),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref()),
    debug: (msg) => this.logDebug(msg),
    now: () => Date.now(),
    generation: () => this.generation,
    // Sem payload: o Painel só precisa saber que há detecções novas (nenhuma é "a" nova).
    onFinished: () => notify(NOTIFY_CHANNELS.detectionCreated),
  });

  constructor() {
    setInterval(() => this.pruneDedup(), 30 * 60 * 1000).unref();
  }

  /** (Re)carrega os Grupos Monitorados + keywords do banco para a memória. */
  async reloadConfig(): Promise<void> {
    const groups = await listMonitoredGroupsWithKeywords();
    this.monitored = new Map(groups.filter((g) => g.enabled).map((g) => [g.jid, g]));
    console.log(`[worker] config recarregada: ${this.monitored.size} grupo(s) monitorado(s).`);
  }

  /**
   * Estabelece (ou reestabelece) a conexão Baileys. Serializado por `this.connecting`:
   * se já há um `connect()` em voo, esta chamada só inicia o próximo ciclo DEPOIS que o
   * anterior concluir (teardown + makeWASocket + handlers), garantindo que nunca existam
   * dois sockets vivos ao mesmo tempo (ADR-0004).
   */
  async connect(): Promise<void> {
    // Encadeia após o connect em voo (se houver) e só então roda o próprio ciclo.
    // O `.catch(() => {})` no elo anterior evita que uma falha dele rejeite este.
    const previous = this.connecting ?? Promise.resolve();
    const run = previous.catch(() => undefined).then(() => this.doConnect());
    // Mantém o lock apontando para ESTE ciclo; limpa só se ainda for o último.
    this.connecting = run;
    run.finally(() => {
      if (this.connecting === run) this.connecting = null;
    });
    return run;
  }

  /** Um ciclo de conexão (assume execução serializada por `connect()`). */
  private async doConnect(): Promise<void> {
    this.teardownSocket();
    const gen = ++this.generation;
    this.history.abort('socket reconectou');
    this.connectionOpen = false;

    await mkdir(env.WA_SESSION_PATH, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(env.WA_SESSION_PATH);

    await setConnecting();
    setWhatsappConnectionState('connecting');
    await notify(NOTIFY_CHANNELS.connectionState);

    // Versão desatualizada → WhatsApp responde 405 antes de QR/sessão (ver wa-version.ts).
    const { version, source } = await resolveWaVersion();
    console.log(`[worker] usando WhatsApp Web v${version?.join('.') ?? 'default-da-lib'} (fonte: ${source})`);

    const sock = makeWASocket({
      ...(version && { version }),
      auth: state,
      defaultQueryTimeoutMs: 60_000,
      keepAliveIntervalMs: 30_000,
      // Monitor headless: não sinalizar "foreground/online" ao WhatsApp. Marcar-se
      // online pode empurrar entrega para push e reduzir o buffer offline que nos
      // reentrega mensagens após cada reconexão (flapping 503). Queremos o contrário.
      markOnlineOnConnect: false,
    });
    this.sock = sock;

    // Filtrado por generation: creds.update de socket obsoleto não ressuscita a Sessão apagada.
    sock.ev.on('creds.update', () => {
      if (gen !== this.generation) return;
      // Rastreia a gravação: o repareamento espera as pendentes antes de apagar a Sessão.
      const p: Promise<void> = saveCreds()
        .catch((err) => console.warn('[worker] falha ao salvar credenciais:', err))
        .finally(() => this.pendingCredWrites.delete(p));
      this.pendingCredWrites.add(p);
    });
    sock.ev.on('connection.update', (u) => {
      if (gen === this.generation) void this.onConnectionUpdate(u);
    });
    sock.ev.on('messages.upsert', (u) => {
      if (gen === this.generation) void this.onMessages(u);
    });
    // Só respostas ON_DEMAND de um job ativo contam; INITIAL/RECENT seguem ignorados.
    sock.ev.on('messaging-history.set', (e) => {
      if (gen === this.generation) this.history.onHistorySet(e);
    });
  }

  /**
   * Repareamento manual (botão "Gerar novo QR" no Painel, via NOTIFY reconnect_requested).
   * Faz logout (remove o aparelho vinculado no celular, best-effort), apaga a Sessão do
   * PVC e abre um novo ciclo, que emite QR. Cobre também a sessão "conectada mas surda".
   * Idempotente: pedidos durante um repareamento em curso são coalescidos nele.
   *
   * Anti-duplo-connect (ADR-0004): antes do logout incrementa `generation`, então o
   * `connection.update` close/401 do próprio logout é descartado pelo filtro de geração
   * (não dispara `clearSession` + `scheduleReconnect`). Só o `connect()` daqui resulta.
   */
  requestReconnect(): Promise<void> {
    // Coalesce: um 2º NOTIFY durante o ciclo (logout pendente) não pode criar a conexão
    // nova nem deixar o teardown/clearSession atrasado do 1º destruir esse pareamento.
    if (this.repairInFlight) {
      console.log('[worker] repareamento já em andamento — pedido ignorado.');
      return this.repairInFlight;
    }
    const run = this.doRequestReconnect().finally(() => {
      if (this.repairInFlight === run) this.repairInFlight = null;
    });
    this.repairInFlight = run;
    return run;
  }

  private async doRequestReconnect(): Promise<void> {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempts = 0;
    this.stopped = false;
    console.log('[worker] repareamento solicitado — encerrando sessão atual e gerando novo QR.');

    const sock = this.sock;
    if (sock && this.connectionOpen) {
      this.generation += 1; // invalida os listeners do socket atual (ignora o 401 do logout)
      this.connectionOpen = false;
      this.history.abort('repareamento solicitado');
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          sock.logout(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('timeout no logout')), LOGOUT_TIMEOUT_MS);
          }),
        ]);
      } catch (err) {
        console.warn('[worker] logout falhou/expirou — seguindo com a limpeza da sessão local:', err);
      } finally {
        if (timer) clearTimeout(timer);
      }
    }

    // Sempre encerra o socket antigo ANTES de apagar a Sessão (logout ok, erro ou timeout):
    // nada do socket velho pode regravar creds.json depois da limpeza.
    this.teardownSocket();
    // Um saveCreds já iniciado não é barrado pelo filtro de generation: espera terminar
    // (com teto) para não recriar creds.json depois da limpeza.
    if (this.pendingCredWrites.size > 0) {
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.allSettled([...this.pendingCredWrites]),
        new Promise<void>((resolve) => {
          drainTimer = setTimeout(resolve, CRED_WRITE_DRAIN_TIMEOUT_MS);
        }),
      ]);
      if (drainTimer) clearTimeout(drainTimer);
    }
    try {
      await this.clearSession();
    } catch (err) {
      console.warn('[worker] não foi possível limpar a sessão local:', err);
    }
    await this.connect();
  }

  /**
   * Busca em mensagens antigas dos grupos monitorados (NOTIFY history_search_requested).
   * Roda no socket único do worker; um job por vez (o resto é ignorado com log).
   */
  async requestHistorySearch(request: Partial<HistorySearchRequest> = {}): Promise<void> {
    if (!this.sock || !this.connectionOpen) {
      console.warn('[worker] busca no histórico ignorada: sem conexão WhatsApp ativa.');
      return;
    }
    await this.history.start(request);
  }

  /** Sincroniza a lista ao vivo de grupos para o cache `whatsapp_groups` (seleção por JID). */
  async refreshGroups(): Promise<void> {
    if (!this.sock) return;
    try {
      const data = await this.sock.groupFetchAllParticipating();
      const groups = Object.values(data).map((g) => ({
        jid: g.id,
        name: g.subject || g.id,
        participantCount: g.participants?.length ?? null,
      }));
      await upsertWhatsappGroups(groups);
      await notify(NOTIFY_CHANNELS.groupsRefreshed);
      console.log(`[worker] ${groups.length} grupo(s) sincronizado(s).`);
    } catch (err) {
      console.error('[worker] falha ao buscar grupos:', err);
    }
  }

  stop(): void {
    this.stopped = true;
    this.history.abort('worker encerrando');
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.teardownSocket();
    this.telegram.stop();
  }

  /** Encerra o socket atual e descarta seus listeners (ADR-0004: nunca dois sockets). */
  private teardownSocket(): void {
    if (this.sock) {
      try {
        this.sock.end(undefined);
      } catch {
        /* já encerrado */
      }
      this.sock = null;
    }
  }

  private scheduleReconnect(delayMs: number): void {
    if (this.stopped) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delayMs);
  }

  private async clearSession(): Promise<void> {
    const entries = await readdir(env.WA_SESSION_PATH);
    await Promise.all(
      entries.map((entry) => rm(join(env.WA_SESSION_PATH, entry), { recursive: true, force: true })),
    );
  }

  private async onConnectionUpdate(update: BaileysEventMap['connection.update']): Promise<void> {
    try {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        await setQrCode(qr);
        setWhatsappConnectionState('qr');
        await notify(NOTIFY_CHANNELS.connectionState);
        console.log('[worker] QR atualizado — pareie pelo painel.');
      }

      if (connection === 'open') {
        this.connectionOpen = true;
        this.reconnectAttempts = 0;
        await setConnected();
        setWhatsappConnectionState('connected');
        await notify(NOTIFY_CHANNELS.connectionState);
        console.log('[worker] conectado ao WhatsApp.');
        setTimeout(() => {
          void this.refreshGroups();
        }, 2_000);
        return;
      }

      if (connection === 'close') {
        this.connectionOpen = false;
        this.history.abort('conexão fechou');
        await setDisconnected();
        setWhatsappConnectionState('disconnected');
        await notify(NOTIFY_CHANNELS.connectionState);

        const statusCode = (lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)
          ?.output?.statusCode;
        console.log(`[worker] conexão fechada (statusCode=${statusCode ?? 'n/a'}).`);

        if (this.stopped) return;

        if (statusCode === DisconnectReason.loggedOut) {
          console.error('[worker] deslogado — limpando a sessão para reparear.');
          await this.clearSession();
          this.reconnectAttempts = 0;
          this.scheduleReconnect(2_000);
          return;
        }

        if (this.reconnectAttempts < this.maxReconnectAttempts) {
          this.reconnectAttempts += 1;
          const delayMs = Math.min(env.WA_RECONNECT_DELAY * 2 ** (this.reconnectAttempts - 1), 30_000);
          console.log(
            `[worker] reconectando em ${Math.round(delayMs / 1000)}s ` +
              `(tentativa ${this.reconnectAttempts}/${this.maxReconnectAttempts}).`,
          );
          this.scheduleReconnect(delayMs);
        } else {
          // Esgotou as tentativas de conexão: PARA aqui (sem retries infinitos) e marca
          // `exhausted`, para o Painel exibir o botão "Gerar novo QR" (requestReconnect).
          await setExhausted();
          setWhatsappConnectionState('disconnected');
          await notify(NOTIFY_CHANNELS.connectionState);
          console.error(
            `[worker] tentativas de conexão esgotadas (último statusCode=${statusCode ?? 'n/a'}) — ` +
              'aguardando reconexão manual (Gerar novo QR).',
          );
        }
      }
    } catch (err) {
      console.error('[worker] erro no connection.update:', err);
    }
  }

  private async onMessages(update: BaileysEventMap['messages.upsert']): Promise<void> {
    const upsertType = UPSERT_TYPES.has(update.type) ? update.type : 'other';
    for (const message of update.messages) {
      try {
        this.recordUpsert(message, update.type, upsertType);
        this.rememberAnchor(message);
        await this.handleMessage(message);
      } catch (err) {
        console.error('[worker] erro ao processar mensagem:', err);
      }
    }
  }

  private async handleMessage(message: WAMessage): Promise<void> {
    const jid = message.key?.remoteJid;
    if (!jid || !jid.endsWith('@g.us')) return;

    const monitored = this.monitored.get(jid);
    if (!monitored) return; // grupo não monitorado (maior volume — silencioso por design)

    // Monitorado mas sem conteúdo: antes sumia sem rastro. Três casos distintos:
    // falha de descriptografia (CIPHERTEXT), notificação de grupo (stub: entrada/saída,
    // assunto etc., via upsert 'append') e vazio sem stub (inesperado).
    if (!message.message) {
      const stubType = message.messageStubType;
      const outcome: MessageOutcome = classifyEmptyMessage(message);
      this.recordOutcome(jid, outcome);
      const msgId = message.key?.id ?? 'n/a';
      if (outcome === 'stub') {
        // Sem stubParams: carregam JIDs/telefones de participantes.
        this.logDebug(`[worker] notificação de grupo em "${monitored.name}" stubType=${stubType} msgId=${msgId}`);
      } else {
        // Só no decrypt_failed: o 1º stubParam é o texto de erro do Baileys (pista da causa).
        const erro = outcome === 'decrypt_failed' ? message.messageStubParameters?.[0] : undefined;
        this.warnEmpty(monitored.name, jid, outcome, msgId, stubType, message.key?.participant ?? 'n/a', erro);
      }
      return;
    }

    // A partir daqui é grupo MONITORADO: TODO desfecho vira métrica + log (antes,
    // mensagens sem texto extraível ou sem match sumiam sem rastro — bug do IURI).
    const extracted = extractMessage(message);
    if (extracted.kind === 'no_text') {
      this.recordOutcome(jid, 'no_text');
      this.warnNoText(monitored.name, jid, extracted.keys, message.key?.id ?? null);
      return;
    }
    const { keys, text, sender, ts, messageTimestamp } = extracted;

    const fingerprint = createMessageFingerprint(sender ?? 'desconhecido', text, ts);
    if (fingerprint) {
      if (this.dedup.has(fingerprint)) {
        this.recordOutcome(jid, 'dedup');
        this.logDebug(
          `[worker] dedup em "${monitored.name}" [${keys.join('+')}]: "${preview(text)}"`,
        );
        return;
      }
      this.dedup.set(fingerprint, Date.now());
    }

    const verdict = evaluateKeywords(text, monitored.keywords);
    if (verdict.kind === 'no_match') {
      this.recordOutcome(jid, 'no_match');
      this.logDebug(
        `[worker] sem match em "${monitored.name}" [${keys.join('+')}, ${text.trim().length} chars]: "${preview(text)}"`,
      );
      return;
    }
    if (verdict.kind === 'out_of_category') {
      this.recordOutcome(jid, 'out_of_category');
      // INFO (não debug): é a curadoria cortando algo — precisa ser auditável.
      console.log(
        `[worker] fora da categoria em "${monitored.name}" [${verdict.textual.map((k) => k.term).join(', ')} ≠ ${verdict.offer.category}]: "${preview(verdict.offer.title ?? text)}"`,
      );
      return;
    }
    const { matched, offer } = verdict;
    const detectionId = await insertDetection({
      groupJid: jid,
      groupName: monitored.name,
      sender,
      messageText: text,
      matchedKeywords: matched,
      messageId: message.key?.id ?? null,
      messageTimestamp,
      price: offer.price,
      productKey: offer.productKey,
      productTitle: offer.title,
      category: offer.category,
      extractionVersion: OFFER_EXTRACTION_VERSION,
    });
    await notify(NOTIFY_CHANNELS.detectionCreated, detectionId);
    this.recordOutcome(jid, 'detected');
    detectionsCounter.inc({ group_jid: jid });

    // `notified_telegram` só vira true quando o envio confirma (onSent). Se o Telegram
    // estiver desabilitado, fica false (= não confirmado), por design.
    const time = formatAlertTime(new Date(ts * 1000));
    const price =
      offer.price !== null
        ? { current: offer.price, insight: await this.loadPriceInsight(offer.price, offer.productKey, detectionId) }
        : undefined;
    const historyUrl =
      env.PUBLIC_URL && offer.productKey && offer.price !== null
        ? `${env.PUBLIC_URL}/precos/${encodeURIComponent(offer.productKey)}`
        : undefined;
    this.telegram.enqueue(
      formatDetectionAlert({
        groupName: monitored.name,
        sender,
        text,
        matchedKeywords: matched,
        time,
        price,
        historyUrl,
        category: offer.category,
      }),
      () => {
        void markDetectionNotified(detectionId);
      },
    );

    console.log(`[worker] detecção em "${monitored.name}" [${keys.join('+')}]: ${matched.join(', ')}`);
  }

  /**
   * Mediana/selo do produto. Best-effort: qualquer falha vira `null` e o alerta sai sem
   * a linha de preço — o histórico nunca atrasa nem derruba um alerta.
   */
  private async loadPriceInsight(
    current: number,
    productKey: string | null,
    detectionId: string,
  ): Promise<PriceInsight | null> {
    if (!productKey) return null;
    let timer: NodeJS.Timeout | undefined;
    try {
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('timeout')), PRICE_HISTORY_TIMEOUT_MS);
      });
      const previous = await Promise.race([getPreviousPrices(productKey, detectionId), timeout]);
      return priceInsight(current, previous);
    } catch (err) {
      console.warn('[worker] histórico de preço indisponível; alerta segue sem mediana:', err);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Guarda a mensagem mais recente de cada grupo monitorado (âncora do histórico). */
  private rememberAnchor(message: WAMessage): void {
    const jid = message.key?.remoteJid;
    const id = message.key?.id;
    if (!jid || !id || !this.monitored.has(jid) || !message.messageTimestamp) return;
    const timestampMs = Number(message.messageTimestamp.toString()) * 1000;
    const current = this.lastSeen.get(jid);
    if (current && current.timestampMs >= timestampMs) return;
    this.lastSeen.set(jid, { id, fromMe: message.key?.fromMe ?? false, timestampMs });
  }

  /**
   * Recebimento bruto: conta e loga (só metadados, nunca o texto) toda mensagem de
   * grupo monitorado que chegou do Baileys, antes de qualquer filtro.
   */
  private recordUpsert(message: WAMessage, rawType: string, upsertType: string): void {
    const jid = message.key?.remoteJid;
    const group = jid ? this.monitored.get(jid) : undefined;
    if (!jid || !group) return;
    upsertMessagesCounter.inc({ group_jid: jid, upsert_type: upsertType });
    const keys = message.message ? Object.keys(message.message) : [];
    const stub = message.messageStubType ? ` stub=${message.messageStubType}` : '';
    console.log(
      `[worker] recebida em "${group.name}" type=${rawType} id=${message.key?.id ?? 'n/a'}${stub} keys=[${keys.join(', ')}]`,
    );
  }

  /**
   * WARN (throttled 60s por jid+outcome) para mensagem monitorada sem conteúdo
   * (`decrypt_failed`/`no_content`). Sem stubParams (podem ter telefones), exceto o 1º no decrypt_failed (texto de erro). A métrica
   * nunca é throttled.
   */
  private warnEmpty(
    groupName: string,
    jid: string,
    outcome: MessageOutcome,
    msgId: string,
    stubType: number | null | undefined,
    participant: string,
    erro?: string,
  ): void {
    const throttleKey = `${jid}|${outcome}`;
    const now = Date.now();
    if (now - (this.noTextLogThrottle.get(throttleKey) ?? 0) < 60_000) return;
    this.noTextLogThrottle.set(throttleKey, now);
    console.warn(
      `[worker] mensagem sem conteúdo em "${groupName}" (${outcome}) msgId=${msgId} ` +
        `stubType=${stubType ?? 'n/a'} participant=${participant}` +
        (erro ? ` erro=${erro.slice(0, 120)}` : ''),
    );
  }

  /** Contabiliza o desfecho de uma mensagem de grupo monitorado (Prometheus). */
  private recordOutcome(jid: string, outcome: MessageOutcome): void {
    monitoredMessagesCounter.inc({ group_jid: jid, outcome });
  }

  /**
   * WARN (throttled) quando uma mensagem de grupo monitorado não rendeu texto:
   * ou é só-mídia (sticker/áudio), ou é um formato que `getMessageText` ainda não
   * extrai. O tipo (`Object.keys`) revela qual formato investigar.
   */
  private warnNoText(groupName: string, jid: string, keys: string[], messageId: string | null): void {
    const throttleKey = `${jid}|${keys.join('+')}`;
    const now = Date.now();
    const last = this.noTextLogThrottle.get(throttleKey) ?? 0;
    if (now - last < 60_000) return;
    this.noTextLogThrottle.set(throttleKey, now);
    console.warn(
      `[worker] sem texto extraído em "${groupName}" — tipo=[${keys.join(', ')}] msgId=${messageId ?? 'n/a'}. ` +
        'Se for oferta, o formato pode não estar mapeado em getMessageText.',
    );
  }

  /** Log só quando LOG_LEVEL=debug (ramos de alto volume: no_match/dedup). */
  private logDebug(msg: string): void {
    if (env.LOG_LEVEL === 'debug') console.log(msg);
  }

  private pruneDedup(): void {
    const cutoff = Date.now() - 60 * 60 * 1000;
    for (const [fingerprint, ts] of this.dedup) {
      if (ts < cutoff) this.dedup.delete(fingerprint);
    }
    for (const [key, ts] of this.noTextLogThrottle) {
      if (ts < cutoff) this.noTextLogThrottle.delete(key);
    }
  }
}
