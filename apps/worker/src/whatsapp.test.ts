import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// --- Mocks de infra (sem Postgres, sem WhatsApp real) ---

vi.mock('./env.js', () => ({
  env: {
    WA_SESSION_PATH: './.session-test',
    WA_RECONNECT_DELAY: 5000,
    TELEGRAM_BOT_TOKEN: '',
    TELEGRAM_CHAT_ID: '',
    WORKER_HEALTH_PORT: 3001,
    LOG_LEVEL: 'debug',
    PUBLIC_URL: 'https://radar.test',
  },
}));

vi.mock('node:fs/promises', () => ({
  mkdir: vi.fn(async () => undefined),
  rm: vi.fn(async () => undefined),
  readdir: vi.fn(async () => ['creds.json', 'app-state-sync-key-1.json']),
}));

vi.mock('@nossoradar/db', () => ({
  insertDetection: vi.fn(async () => 'id'),
  getPreviousPrices: vi.fn(async () => [] as number[]),
  detectionExistsByMessageId: vi.fn(async () => false),
  getLatestDetectionAnchor: vi.fn(async () => null),
  listMonitoredGroupsWithKeywords: vi.fn(async () => []),
  markDetectionNotified: vi.fn(async () => undefined),
  notify: vi.fn(async () => undefined),
  setConnected: vi.fn(async () => undefined),
  setConnecting: vi.fn(async () => undefined),
  setDisconnected: vi.fn(async () => undefined),
  setExhausted: vi.fn(async () => undefined),
  setQrCode: vi.fn(async () => undefined),
  upsertWhatsappGroups: vi.fn(async () => undefined),
}));

vi.mock('./metrics.js', () => ({
  detectionsCounter: { inc: vi.fn() },
  historyMessagesCounter: { inc: vi.fn() },
  monitoredMessagesCounter: { inc: vi.fn() },
  upsertMessagesCounter: { inc: vi.fn() },
  setWhatsappConnectionState: vi.fn(),
}));

vi.mock('./telegram.js', () => ({
  formatAlertTime: vi.fn(() => '10/11 16:11:50'),
  formatDetectionAlert: vi.fn(() => 'msg'),
  TelegramNotifier: class {
    enqueue = vi.fn();
    stop = vi.fn();
  },
}));

// Cada socket falso registra criação/encerramento numa timeline compartilhada,
// para detectarmos dois sockets vivos ao mesmo tempo.
interface FakeSock {
  id: number;
  ended: boolean;
  ev: { on: ReturnType<typeof vi.fn> };
  end: ReturnType<typeof vi.fn>;
  logout: ReturnType<typeof vi.fn>;
}

const liveSockets = new Set<number>();
let maxConcurrentLive = 0;
let sockSeq = 0;
const makeWASocket = vi.fn((_config?: Record<string, unknown>): FakeSock => {
  sockSeq += 1;
  const id = sockSeq;
  liveSockets.add(id);
  maxConcurrentLive = Math.max(maxConcurrentLive, liveSockets.size);
  return {
    id,
    ended: false,
    ev: { on: vi.fn() },
    logout: vi.fn(async () => undefined),
    end: vi.fn(function (this: FakeSock) {
      this.ended = true;
      liveSockets.delete(id);
    }),
  };
});

// `resolveWaVersion` é o await mais "lento" (round-trip de rede) dentro do
// connect(); aqui o tornamos controlável (deferred) para forçar a janela de corrida.
let pendingVersionResolvers: Array<() => void> = [];
const resolveWaVersion = vi.fn(
  () =>
    new Promise<{ version: number[] | undefined; source: string }>((resolve) => {
      pendingVersionResolvers.push(() => resolve({ version: [2, 3000, 0], source: 'wa-web' }));
    }),
);

vi.mock('./wa-version.js', () => ({
  resolveWaVersion: () => resolveWaVersion(),
}));

vi.mock('@whiskeysockets/baileys', () => ({
  DisconnectReason: { loggedOut: 401 },
  WAMessageStubType: { CIPHERTEXT: 2 },
  makeWASocket: (config: Record<string, unknown>) => makeWASocket(config),
  useMultiFileAuthState: vi.fn(async () => ({ state: {}, saveCreds: vi.fn() })),
}));

const { WhatsAppWorker } = await import('./whatsapp.js');
const fsMock = await import('node:fs/promises');
const dbMock = await import('@nossoradar/db');
const metricsMock = await import('./metrics.js');
const { formatDetectionAlert } = await import('./telegram.js');
const { OFFER_EXTRACTION_VERSION } = await import('@nossoradar/core');

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('WhatsAppWorker.connect() — serialização (ADR-0004)', () => {
  beforeEach(() => {
    liveSockets.clear();
    maxConcurrentLive = 0;
    sockSeq = 0;
    pendingVersionResolvers = [];
    makeWASocket.mockClear();
    resolveWaVersion.mockClear();
  });

  afterEach(() => {
    vi.clearAllTimers();
  });

  it('chamadas concorrentes nunca deixam dois sockets vivos', async () => {
    const worker = new WhatsAppWorker();

    // Dispara DOIS connect() concorrentes (ex.: 2 cliques rápidos em "Gerar novo QR").
    const p1 = worker.connect();
    const p2 = worker.connect();

    // Deixa o 1º ciclo correr até travar no fetch de versão (a janela perigosa).
    await flush();
    // Só UM makeWASocket pôde rodar até aqui (o 2º está enfileirado pelo lock).
    expect(makeWASocket).toHaveBeenCalledTimes(0); // ainda travado no fetch
    expect(pendingVersionResolvers.length).toBe(1);

    // Libera o fetch do 1º ciclo → cria o 1º socket; só então o 2º ciclo começa.
    pendingVersionResolvers.shift()?.();
    await p1;
    await flush();

    // O 2º ciclo já fez teardown do 1º socket e está travado no próprio fetch.
    expect(pendingVersionResolvers.length).toBe(1);
    pendingVersionResolvers.shift()?.();
    await p2;
    await flush();

    expect(makeWASocket).toHaveBeenCalledTimes(2); // dois ciclos, sequenciais
    expect(maxConcurrentLive).toBe(1); // NUNCA dois sockets vivos ao mesmo tempo
    expect(liveSockets.size).toBe(1); // sobra exatamente um (o último)
  });

  it('passa ao makeWASocket a versão resolvida', async () => {
    const worker = new WhatsAppWorker();
    const p = worker.connect();
    await flush();
    pendingVersionResolvers.shift()?.();
    await p;

    expect(makeWASocket).toHaveBeenCalledWith(expect.objectContaining({ version: [2, 3000, 0] }));
  });

  it('omite `version` quando nenhuma fonte resolveu (default da lib)', async () => {
    resolveWaVersion.mockImplementationOnce(async () => ({ version: undefined, source: 'bundled' }));
    const worker = new WhatsAppWorker();
    await worker.connect();

    const config = makeWASocket.mock.calls[0]?.[0];
    expect(config).toBeDefined();
    expect(config).not.toHaveProperty('version');
  });

  it('requestReconnect() durante um connect() em voo não cria socket órfão', async () => {
    const worker = new WhatsAppWorker();

    const p1 = worker.connect();
    await flush();
    // Reconexão manual chega no meio do connect() automático.
    const p2 = worker.requestReconnect();
    await flush();

    pendingVersionResolvers.shift()?.();
    await p1;
    await flush();
    pendingVersionResolvers.shift()?.();
    await p2;
    await flush();

    expect(maxConcurrentLive).toBe(1);
    expect(liveSockets.size).toBe(1);
  });
});

describe('WhatsAppWorker.requestReconnect() — repareamento limpo', () => {
  beforeEach(() => {
    liveSockets.clear();
    maxConcurrentLive = 0;
    sockSeq = 0;
    pendingVersionResolvers = [];
    makeWASocket.mockClear();
    resolveWaVersion.mockClear();
    vi.mocked(fsMock.rm).mockClear();
    // versão resolve na hora nestes testes
    resolveWaVersion.mockImplementation(async () => ({ version: [2, 3000, 0], source: 'wa-web' }));
  });

  afterEach(() => {
    vi.useRealTimers();
    resolveWaVersion.mockImplementation(
      () =>
        new Promise((resolve) => {
          pendingVersionResolvers.push(() => resolve({ version: [2, 3000, 0], source: 'wa-web' }));
        }),
    );
  });

  /** Conecta e simula o evento `open`; devolve o socket e o handler de connection.update. */
  async function openWorker() {
    const worker = new WhatsAppWorker();
    await worker.connect();
    const sock = makeWASocket.mock.results[0]?.value as FakeSock;
    const handler = sock.ev.on.mock.calls.find((c) => c[0] === 'connection.update')?.[1] as (
      u: Record<string, unknown>,
    ) => void;
    handler({ connection: 'open' });
    await flush();
    return { worker, sock, handler };
  }

  it('com conexão aberta: faz logout, limpa a sessão e conecta UMA vez (401 do logout é ignorado)', async () => {
    const { worker, sock, handler } = await openWorker();
    sock.logout.mockImplementation(async () => {
      // o logout real dispara close/401 no socket antigo
      handler({ connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 } } } });
    });

    await worker.requestReconnect();
    await flush();

    expect(sock.logout).toHaveBeenCalledTimes(1);
    // 2x: um rm por arquivo do mock de readdir (creds.json + app-state-sync-key-1.json).
    expect(fsMock.rm).toHaveBeenCalledTimes(2);
    expect(makeWASocket).toHaveBeenCalledTimes(2); // 1 inicial + 1 do repareamento
    expect(maxConcurrentLive).toBe(1);
    expect(liveSockets.size).toBe(1);
  });

  it('logout que lança: ainda limpa a sessão e conecta', async () => {
    const { worker, sock } = await openWorker();
    sock.logout.mockRejectedValue(new Error('sem rede'));

    await worker.requestReconnect();

    expect(fsMock.rm).toHaveBeenCalledTimes(2);
    expect(makeWASocket).toHaveBeenCalledTimes(2);
  });

  it('logout que expira (10s): segue em frente', async () => {
    const { worker, sock } = await openWorker();
    sock.logout.mockImplementation(() => new Promise(() => undefined));
    vi.useFakeTimers();

    const p = worker.requestReconnect();
    await vi.advanceTimersByTimeAsync(10_000);
    vi.useRealTimers();
    await p;

    expect(fsMock.rm).toHaveBeenCalledTimes(2);
    expect(makeWASocket).toHaveBeenCalledTimes(2);
  });

  it('sem socket/desconectado: não chama logout, limpa e conecta', async () => {
    const worker = new WhatsAppWorker();
    await worker.requestReconnect();

    expect(fsMock.rm).toHaveBeenCalledTimes(2);
    expect(makeWASocket).toHaveBeenCalledTimes(1);
    const sock = makeWASocket.mock.results[0]?.value as FakeSock;
    expect(sock.logout).not.toHaveBeenCalled();
  });
});

describe('WhatsAppWorker.requestHistorySearch() — exige conexão aberta', () => {
  it('ignora com log sem conexão aberta e roda depois do evento open', async () => {
    liveSockets.clear();
    pendingVersionResolvers = [];
    makeWASocket.mockClear();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const worker = new WhatsAppWorker();
    const p = worker.connect();
    await flush();
    pendingVersionResolvers.forEach((r) => r());
    await p;

    await worker.requestHistorySearch({});
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('sem conexão WhatsApp ativa'));

    const sock = makeWASocket.mock.results[0]!.value as FakeSock;
    const onUpdate = sock.ev.on.mock.calls.find((c) => c[0] === 'connection.update')![1] as (u: unknown) => void;
    onUpdate({ connection: 'open' });
    await flush();
    await worker.requestHistorySearch({});
    expect(log).toHaveBeenCalledWith(expect.stringContaining('nenhum grupo monitorado'));

    onUpdate({ connection: 'close' });
    await flush();
    warn.mockClear();
    await worker.requestHistorySearch({});
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('sem conexão WhatsApp ativa'));
    worker.stop();
    log.mockRestore();
    warn.mockRestore();
  });
});

describe('WhatsAppWorker.handleMessage() — desfechos (Bug B: extração de texto)', () => {
  const GROUP_JID = '120363000000000000@g.us';

  // Acesso ao método privado + injeção do grupo monitorado (sem Postgres/Baileys).
  function newWorkerMonitoring(keywords: Array<string | { term: string; categories: string[] }>): {
    handle: (msg: unknown) => Promise<void>;
  } {
    const worker = new WhatsAppWorker();
    const rules = keywords.map((k) => (typeof k === 'string' ? { term: k, categories: [] } : k));
    (worker as unknown as { monitored: Map<string, unknown> }).monitored = new Map([
      [GROUP_JID, { jid: GROUP_JID, name: 'Grupo Teste', enabled: true, keywords: rules }],
    ]);
    return {
      handle: (msg: unknown) =>
        (worker as unknown as { handleMessage: (m: unknown) => Promise<void> }).handleMessage(msg),
    };
  }

  function groupMsg(content: unknown, id = 'm1', ts = 1000): unknown {
    return {
      key: { remoteJid: GROUP_JID, participant: '5511999999999@s.whatsapp.net', id, fromMe: false },
      message: content,
      pushName: 'Fulano',
      messageTimestamp: ts,
    };
  }

  beforeEach(() => {
    vi.mocked(dbMock.insertDetection).mockClear();
    vi.mocked(metricsMock.monitoredMessagesCounter.inc).mockClear();
  });

  it('mensagem efêmera com keyword vira detecção (o caso do IURI)', async () => {
    const { handle } = newWorkerMonitoring(['monitor']);
    await handle(
      groupMsg({ ephemeralMessage: { message: { conversation: 'Oferta: Monitor Gamer 27' } } }),
    );

    expect(dbMock.insertDetection).toHaveBeenCalledTimes(1);
    expect(dbMock.insertDetection).toHaveBeenCalledWith(
      expect.objectContaining({
        groupJid: GROUP_JID,
        matchedKeywords: ['monitor'],
        messageText: 'Oferta: Monitor Gamer 27',
      }),
    );
    expect(metricsMock.monitoredMessagesCounter.inc).toHaveBeenCalledWith({
      group_jid: GROUP_JID,
      outcome: 'detected',
    });
  });

  it('grava o horário original da mensagem (messageTimestamp) na detecção', async () => {
    const { handle } = newWorkerMonitoring(['monitor']);
    await handle(groupMsg({ conversation: 'Monitor barato' }, 'm-ts', 1_762_801_910));

    expect(dbMock.insertDetection).toHaveBeenCalledWith(
      expect.objectContaining({ messageTimestamp: new Date(1_762_801_910 * 1000) }),
    );
  });

  it('sem messageTimestamp, grava messageTimestamp null (não inventa horário)', async () => {
    const { handle } = newWorkerMonitoring(['monitor']);
    const msg = groupMsg({ conversation: 'Monitor sem ts' }, 'm-no-ts') as Record<string, unknown>;
    delete msg.messageTimestamp;
    await handle(msg);

    expect(dbMock.insertDetection).toHaveBeenCalledWith(
      expect.objectContaining({ messageTimestamp: null }),
    );
  });

  it('extrai preço/produto e anexa a mediana ao alerta', async () => {
    vi.mocked(dbMock.getPreviousPrices).mockResolvedValueOnce([1800, 1750, 1700]);
    vi.mocked(formatDetectionAlert).mockClear();
    const { handle } = newWorkerMonitoring(['x3d']);
    await handle(
      groupMsg({ conversation: 'Processador AMD Ryzen 7 5800X3D AM4\n\n💵 R$ 1701\n✅ https://meli.la/x' }, 'm-price'),
    );

    expect(dbMock.insertDetection).toHaveBeenCalledWith(
      expect.objectContaining({
        price: 1701,
        productKey: 'c:5800x3d',
        productTitle: 'Processador AMD Ryzen 7 5800X3D AM4',
        category: 'Processador',
        extractionVersion: OFFER_EXTRACTION_VERSION,
      }),
    );
    expect(dbMock.getPreviousPrices).toHaveBeenCalledWith('c:5800x3d', 'id');
    expect(formatDetectionAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        price: { current: 1701, insight: expect.objectContaining({ median: 1750, sampleSize: 3 }) },
        historyUrl: 'https://radar.test/precos/c%3A5800x3d',
      }),
    );
  });

  it('falha ao consultar o histórico NÃO impede o alerta (vai sem a mediana)', async () => {
    vi.mocked(dbMock.getPreviousPrices).mockRejectedValueOnce(new Error('db fora'));
    vi.mocked(formatDetectionAlert).mockClear();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { handle } = newWorkerMonitoring(['x3d']);
    await handle(
      groupMsg({ conversation: 'Processador AMD Ryzen 7 5800X3D AM4\n\n💵 R$ 1701' }, 'm-price-err'),
    );

    expect(formatDetectionAlert).toHaveBeenCalledWith(
      expect.objectContaining({ price: { current: 1701, insight: null } }),
    );
  });

  it('histórico lento (banco travado) não segura o alerta além do timeout', async () => {
    vi.useFakeTimers();
    vi.mocked(dbMock.getPreviousPrices).mockImplementationOnce(() => new Promise(() => undefined));
    vi.mocked(formatDetectionAlert).mockClear();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { handle } = newWorkerMonitoring(['x3d']);
    const done = handle(
      groupMsg({ conversation: 'Processador AMD Ryzen 7 5800X3D AM4\n\n💵 R$ 1701' }, 'm-price-slow'),
    );
    await vi.advanceTimersByTimeAsync(2_000);
    await done;
    vi.useRealTimers();

    expect(formatDetectionAlert).toHaveBeenCalledWith(
      expect.objectContaining({ price: { current: 1701, insight: null } }),
    );
  });

  describe('categorias da Palavra-chave', () => {
    const x3dSoProcessador = { term: 'x3d', categories: ['Processador', 'Kit'] };

    it('casa na categoria permitida e grava a categoria', async () => {
      vi.mocked(formatDetectionAlert).mockClear();
      const { handle } = newWorkerMonitoring([x3dSoProcessador]);
      await handle(groupMsg({ conversation: 'Processador AMD Ryzen 7 5800X3D AM4\n\n💵 R$ 1701' }, 'cat-1'));

      expect(dbMock.insertDetection).toHaveBeenCalledWith(
        expect.objectContaining({ category: 'Processador', matchedKeywords: ['x3d'] }),
      );
      expect(formatDetectionAlert).toHaveBeenCalledWith(
        expect.objectContaining({ category: 'Processador' }),
      );
    });

    it('corta anúncio de OUTRA categoria que só cita o termo (gabinete "para 5800x3d")', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const { handle } = newWorkerMonitoring([x3dSoProcessador]);
      await handle(
        groupMsg(
          { conversation: 'Gabinete Gamer Mancer Cv450, Mini-Tower\n\nIdeal para 5800x3d\n\n💵 R$ 319' },
          'cat-2',
        ),
      );

      expect(dbMock.insertDetection).not.toHaveBeenCalled();
      expect(metricsMock.monitoredMessagesCounter.inc).toHaveBeenCalledWith({
        group_jid: GROUP_JID,
        outcome: 'out_of_category',
      });
    });

    it('categoria desconhecida passa (na dúvida, avisa)', async () => {
      const { handle } = newWorkerMonitoring([x3dSoProcessador]);
      await handle(groupMsg({ conversation: 'Promoção relâmpago da linha x3d, corre!' }, 'cat-3'));

      expect(dbMock.insertDetection).toHaveBeenCalledWith(
        expect.objectContaining({ category: 'Outros', matchedKeywords: ['x3d'] }),
      );
    });

    it('só as palavras-chave da categoria entram na detecção', async () => {
      const { handle } = newWorkerMonitoring([x3dSoProcessador, 'gabinete']);
      await handle(
        groupMsg({ conversation: 'Gabinete Gamer Mancer Cv450\n\nIdeal para 5800x3d\n\n💵 R$ 319' }, 'cat-4'),
      );

      expect(dbMock.insertDetection).toHaveBeenCalledWith(
        expect.objectContaining({ category: 'Gabinete', matchedKeywords: ['gabinete'] }),
      );
    });
  });

  it('formato de bot (templateMessage) com keyword vira detecção', async () => {
    const { handle } = newWorkerMonitoring(['latam']);
    await handle(
      groupMsg({
        templateMessage: { hydratedTemplate: { hydratedContentText: 'Promo LATAM 100% bônus' } },
      }),
    );
    expect(dbMock.insertDetection).toHaveBeenCalledTimes(1);
  });

  it('mensagem só-mídia (sem texto) NÃO vira detecção e conta como no_text', async () => {
    const { handle } = newWorkerMonitoring(['monitor']);
    await handle(groupMsg({ imageMessage: {} }));

    expect(dbMock.insertDetection).not.toHaveBeenCalled();
    expect(metricsMock.monitoredMessagesCounter.inc).toHaveBeenCalledWith({
      group_jid: GROUP_JID,
      outcome: 'no_text',
    });
  });

  it('texto sem keyword conta como no_match (sem detecção) e loga em debug', async () => {
    const debugSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      const { handle } = newWorkerMonitoring(['monitor']);
      await handle(groupMsg({ conversation: 'bom dia pessoal' }));

      expect(dbMock.insertDetection).not.toHaveBeenCalled();
      expect(metricsMock.monitoredMessagesCounter.inc).toHaveBeenCalledWith({
        group_jid: GROUP_JID,
        outcome: 'no_match',
      });
      // LOG_LEVEL=debug (mock) → logDebug do ramo no_match dispara.
      expect(debugSpy.mock.calls.some(([m]) => typeof m === 'string' && m.includes('sem match'))).toBe(
        true,
      );
    } finally {
      debugSpy.mockRestore();
    }
  });

  it('reenvio idêntico no mesmo minuto é colapsado (dedup), só 1 detecção', async () => {
    const { handle } = newWorkerMonitoring(['monitor']);
    await handle(groupMsg({ conversation: 'Monitor 4k' }, 'a', 1000));
    await handle(groupMsg({ conversation: 'Monitor 4k' }, 'b', 1010));

    expect(dbMock.insertDetection).toHaveBeenCalledTimes(1);
    expect(metricsMock.monitoredMessagesCounter.inc).toHaveBeenCalledWith({
      group_jid: GROUP_JID,
      outcome: 'dedup',
    });
  });

  it('grupo não monitorado é ignorado (sem métrica, sem detecção)', async () => {
    const { handle } = newWorkerMonitoring(['monitor']);
    await handle({
      key: { remoteJid: '999@g.us', id: 'x', fromMe: false },
      message: { conversation: 'Monitor barato' },
      messageTimestamp: 1000,
    });
    expect(dbMock.insertDetection).not.toHaveBeenCalled();
    expect(metricsMock.monitoredMessagesCounter.inc).not.toHaveBeenCalled();
  });

  describe('mensagens sem conteúdo / recebimento bruto (diagnóstico de msgs perdidas)', () => {
    let warn: ReturnType<typeof vi.spyOn>;
    let log: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      vi.mocked(metricsMock.upsertMessagesCounter.inc).mockClear();
      warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    });
    afterEach(() => {
      warn.mockRestore();
      log.mockRestore();
    });

    function emptyMsg(extra: Record<string, unknown> = {}, id = 'e1'): unknown {
      return {
        key: { remoteJid: GROUP_JID, participant: '5511999999999@s.whatsapp.net', id, fromMe: false },
        messageTimestamp: 1000,
        ...extra,
      };
    }

    function newWorkerOnMessages(): (u: unknown) => Promise<void> {
      const worker = new WhatsAppWorker();
      (worker as unknown as { monitored: Map<string, unknown> }).monitored = new Map([
        [GROUP_JID, { jid: GROUP_JID, name: 'Grupo Teste', enabled: true, keywords: [] }],
      ]);
      return (worker as unknown as { onMessages: (u: unknown) => Promise<void> }).onMessages.bind(worker);
    }

    it('sem message e sem stub conta no_content e loga warn sem stubParams', async () => {
      const { handle } = newWorkerMonitoring(['monitor']);
      await handle(emptyMsg({ messageStubParameters: ['5511888888888@s.whatsapp.net'] }));

      expect(dbMock.insertDetection).not.toHaveBeenCalled();
      expect(metricsMock.monitoredMessagesCounter.inc).toHaveBeenCalledWith({ group_jid: GROUP_JID, outcome: 'no_content' });
      const line = warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(line).toContain('Grupo Teste');
      expect(line).toContain('e1');
      expect(line).toContain('5511999999999');
      expect(line).not.toContain('5511888888888');
    });

    it('stub CIPHERTEXT conta decrypt_failed e loga warn sem stubParams', async () => {
      const { handle } = newWorkerMonitoring(['monitor']);
      await handle(emptyMsg({ messageStubType: 2, messageStubParameters: ['Invalid PreKey ID', '5511888888888'] }));
      expect(metricsMock.monitoredMessagesCounter.inc).toHaveBeenCalledWith({ group_jid: GROUP_JID, outcome: 'decrypt_failed' });
      const line = warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(line).toContain('stubType=2');
      expect(line).not.toContain('5511888888888');
    });

    it('decrypt_failed inclui só o 1º stubParam (erro) no WARN, truncado a 120; no_content não inclui', async () => {
      const { handle } = newWorkerMonitoring(['monitor']);
      await handle(
        emptyMsg({ messageStubType: 2, messageStubParameters: ['No session found to decrypt message', '5511999999999'] }, 'x1'),
      );
      const line = warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(line).toContain('erro=No session found to decrypt message');
      expect(line).not.toContain('5511888888888');
      expect(line.match(/5511999999999/g)).toHaveLength(1); // só o participant, nunca o stubParam

      warn.mockClear();
      await handle(emptyMsg({ messageStubType: 2, messageStubParameters: ['E'.repeat(300)] }, 'x2'));
      // throttled (mesmo jid+outcome): força novo WARN com outro worker
      const { handle: h2 } = newWorkerMonitoring(['monitor']);
      await h2(emptyMsg({ messageStubType: 2, messageStubParameters: ['E'.repeat(300)] }, 'x3'));
      expect(String(warn.mock.calls[0]?.[0])).toContain(`erro=${'E'.repeat(120)}`);
      expect(String(warn.mock.calls[0]?.[0])).not.toContain('E'.repeat(121));

      warn.mockClear();
      await h2(emptyMsg({ messageStubParameters: ['segredo-no-content'] }, 'x4'));
      expect(String(warn.mock.calls[0]?.[0])).not.toContain('segredo-no-content');
      expect(String(warn.mock.calls[0]?.[0])).not.toContain('erro=');
    });

    it('stub de grupo (messageStubType 27) conta stub, sem WARN', async () => {
      const { handle } = newWorkerMonitoring(['monitor']);
      await handle(emptyMsg({ messageStubType: 27, messageStubParameters: ['5511888888888@s.whatsapp.net'] }));
      expect(metricsMock.monitoredMessagesCounter.inc).toHaveBeenCalledWith({ group_jid: GROUP_JID, outcome: 'stub' });
      expect(metricsMock.monitoredMessagesCounter.inc).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
    });

    it('messageStubType 0 é tratado como ausente (no_content)', async () => {
      const { handle } = newWorkerMonitoring(['monitor']);
      await handle(emptyMsg({ messageStubType: 0 }));
      expect(metricsMock.monitoredMessagesCounter.inc).toHaveBeenCalledWith({ group_jid: GROUP_JID, outcome: 'no_content' });
    });

    it('WARN é throttled por jid+outcome (a métrica não)', async () => {
      const { handle } = newWorkerMonitoring(['monitor']);
      await handle(emptyMsg({ messageStubType: 2 }, 'd1'));
      await handle(emptyMsg({ messageStubType: 2 }, 'd2'));
      await handle(emptyMsg({}, 'n1'));
      expect(warn).toHaveBeenCalledTimes(2); // 1 decrypt_failed + 1 no_content
      const calls = vi.mocked(metricsMock.monitoredMessagesCounter.inc).mock.calls;
      expect(calls.filter(([l]) => (l as { outcome: string }).outcome === 'decrypt_failed')).toHaveLength(2);
    });

    it('grupo não monitorado sem message: nenhuma métrica nem warn', async () => {
      const { handle } = newWorkerMonitoring(['monitor']);
      await handle({ key: { remoteJid: '999@g.us', id: 'x' }, messageStubType: 2 });
      expect(metricsMock.monitoredMessagesCounter.inc).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    });

    it('onMessages conta upsert por type só para monitorados, loga recebimento sem texto e inclui stub=', async () => {
      const onMessages = newWorkerOnMessages();
      await onMessages({
        type: 'append',
        messages: [
          groupMsg({ conversation: 'SEGREDO123 oferta' }, 'a1'),
          { key: { remoteJid: '999@g.us', id: 'z' }, message: { conversation: 'oi' } },
          emptyMsg({ messageStubType: 27 }, 'st1'),
        ],
      });
      await onMessages({ type: 'estranho', messages: [groupMsg({ conversation: 'oi' }, 'a2')] });

      const inc = vi.mocked(metricsMock.upsertMessagesCounter.inc);
      expect(inc).toHaveBeenCalledTimes(3);
      expect(inc).toHaveBeenNthCalledWith(1, { group_jid: GROUP_JID, upsert_type: 'append' });
      expect(inc).toHaveBeenNthCalledWith(3, { group_jid: GROUP_JID, upsert_type: 'other' });
      const logs = log.mock.calls.map((c) => String(c[0]));
      const recv = logs.filter((l) => l.includes('recebida em "Grupo Teste"'));
      expect(recv.some((l) => l.includes('type=append') && l.includes('id=a1') && l.includes('conversation'))).toBe(true);
      expect(recv.some((l) => l.includes('id=st1') && l.includes('stub=27'))).toBe(true);
      expect(recv.some((l) => l.includes('SEGREDO123'))).toBe(false);
    });

    it('mensagem sem key em onMessages não quebra o lote', async () => {
      const onMessages = newWorkerOnMessages();
      await expect(
        onMessages({ type: 'notify', messages: [{ message: { conversation: 'x' } }, groupMsg({ conversation: 'y' }, 'k2')] }),
      ).resolves.toBeUndefined();
      expect(metricsMock.upsertMessagesCounter.inc).toHaveBeenCalledTimes(1);
    });
  });
});
