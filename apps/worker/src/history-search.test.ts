import { OFFER_EXTRACTION_VERSION } from '@nossoradar/core';
import type { DetectionInput } from '@nossoradar/db';
import { historySearchRequestSchema, parseHistorySearchPayload } from '@nossoradar/shared';
import { proto, WAMessageStubType, type WAMessage } from '@whiskeysockets/baileys';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  HISTORY_SYNC_ON_DEMAND,
  HistorySearcher,
  type HistoryAnchor,
  type HistoryOutcome,
  type HistorySearchDeps,
} from './history-search.js';

const JID = '120363043407695515@g.us';
const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);
const DAY = 86_400_000;

function msg(id: string, tsMs: number, text: string | null, jid = JID): WAMessage {
  return {
    key: { remoteJid: jid, id, fromMe: false },
    messageTimestamp: Math.floor(tsMs / 1000),
    message: text === null ? null : { conversation: text },
  } as unknown as WAMessage;
}

const NVME = 'SSD NVMe 1TB Kingston por R$ 399,00';

interface Harness {
  searcher: HistorySearcher;
  deps: HistorySearchDeps;
  inserted: DetectionInput[];
  outcomes: HistoryOutcome[];
  requests: Array<{ count: number; anchor: HistoryAnchor & { jid: string } }>;
  pages: Array<WAMessage[] | 'silence'>;
  state: { generation: number; existing: Set<string> };
  sleeps: number[];
  /** próximo pedido não recebe resposta e o timeout de 30s dispara */
  timeoutNext: boolean;
}

function setup(opts: { anchor?: HistoryAnchor | null } = {}): Harness {
  const h = {} as Harness;
  h.inserted = [];
  h.outcomes = [];
  h.requests = [];
  h.pages = [];
  h.sleeps = [];
  h.timeoutNext = false;
  h.state = { generation: 1, existing: new Set() };
  const anchor = opts.anchor === undefined ? { id: 'A0', fromMe: false, timestampMs: NOW } : opts.anchor;
  h.deps = {
    groups: () => [{ jid: JID, name: 'IURI', keywords: [{ term: 'nvme', categories: [] }] }],
    getAnchor: async () => anchor,
    requestPage: async (count, a) => {
      h.requests.push({ count, anchor: a });
      const page = h.pages.shift();
      // responde "pelo celular" logo após o pedido (ON_DEMAND)
      if (page === 'silence') h.timeoutNext = true;
      else if (page) {
        queueMicrotask(() => h.searcher.onHistorySet({ messages: page, syncType: HISTORY_SYNC_ON_DEMAND }));
      }
    },
    exists: async (_jid, id) => h.state.existing.has(id),
    insert: async (i) => {
      h.inserted.push(i);
      return 'id';
    },
    recordOutcome: (_jid, o) => h.outcomes.push(o),
    // timeout (30s) só dispara quando o teste fornece 'silence'; o resto resolve já
    sleep: async (ms) => {
      h.sleeps.push(ms);
      if (ms === 30_000) {
        if (h.timeoutNext) {
          h.timeoutNext = false;
          return;
        }
        return new Promise<void>(() => undefined);
      }
    },
    now: () => NOW,
    generation: () => h.state.generation,
    onFinished: vi.fn(async () => undefined),
  };
  h.searcher = new HistorySearcher(h.deps);
  return h;
}

describe('HistorySearcher', () => {
  let h: Harness;
  beforeEach(() => {
    h = setup();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  it('ON_DEMAND do Baileys = 6', () => {
    expect(HISTORY_SYNC_ON_DEMAND).toBe(proto.HistorySync.HistorySyncType.ON_DEMAND);
  });

  it('pagina para trás usando a mais antiga como nova âncora e para em página vazia', async () => {
    h.pages.push([msg('P1a', NOW - 1 * DAY, 'oi'), msg('P1b', NOW - 2 * DAY, 'oi')], [msg('P2a', NOW - 3 * DAY, 'oi')], []);
    await h.searcher.start({ maxPages: 10 });
    expect(h.requests.map((r) => r.anchor.id)).toEqual(['A0', 'P1b', 'P2a']);
    expect(h.requests[0]).toMatchObject({ count: 50, anchor: { jid: JID, timestampMs: NOW } });
    expect(h.requests[1]?.anchor.timestampMs).toBe(NOW - 2 * DAY);
    expect(h.sleeps.filter((s) => s === 3_000)).toHaveLength(2);
  });

  it('para por maxPages', async () => {
    for (let i = 1; i <= 5; i++) h.pages.push([msg(`M${i}`, NOW - i * DAY, 'oi')]);
    await h.searcher.start({ maxPages: 2 });
    expect(h.requests).toHaveLength(2);
  });

  it('para ao alcançar sinceDays e marca too_old', async () => {
    h.pages.push([msg('N1', NOW - 1 * DAY, NVME), msg('O1', NOW - 10 * DAY, NVME)], [msg('X', NOW - 11 * DAY, 'oi')]);
    await h.searcher.start({ sinceDays: 5 });
    expect(h.requests).toHaveLength(1);
    expect(h.outcomes).toEqual(['detected', 'too_old']);
    expect(h.inserted.map((i) => i.messageId)).toEqual(['N1']);
  });

  it('para por timeout sem resposta', async () => {
    h.pages.push('silence');
    await h.searcher.start();
    expect(h.requests).toHaveLength(1);
    expect(h.searcher.isRunning).toBe(false);
  });

  it('grava com horário original, sem Telegram, e notifica o Painel uma vez no fim', async () => {
    const ts = NOW - 3 * DAY;
    h.pages.push([msg('N1', ts, NVME)], []);
    await h.searcher.start();
    expect(h.inserted).toHaveLength(1);
    const d = h.inserted[0]!;
    expect(d.detectedAt?.getTime()).toBe(Math.floor(ts / 1000) * 1000);
    expect(d.messageTimestamp?.getTime()).toBe(d.detectedAt?.getTime());
    expect(d.notifiedTelegram).toBe(false);
    expect(d.matchedKeywords).toEqual(['nvme']);
    expect(d.extractionVersion).toBe(OFFER_EXTRACTION_VERSION);
    expect(h.deps.onFinished).toHaveBeenCalledTimes(1);
  });

  it('messageTimestamp como Long (protobuf real) vira Date correta e respeita sinceDays', async () => {
    const decode = (id: string, tsSec: number): WAMessage =>
      proto.WebMessageInfo.decode(
        proto.WebMessageInfo.encode({
          key: { remoteJid: JID, id, fromMe: false },
          messageTimestamp: tsSec,
          message: { conversation: NVME },
        }).finish(),
      ) as unknown as WAMessage;
    const recent = decode('L1', Math.floor((NOW - 2 * DAY) / 1000));
    expect(typeof recent.messageTimestamp).toBe('object'); // Long, não number
    h.pages.push([recent, decode('L2', Math.floor((NOW - 200 * DAY) / 1000))]);
    await h.searcher.start({ sinceDays: 30 });
    expect(h.inserted.map((i) => i.messageId)).toEqual(['L1']);
    expect(h.inserted[0]!.detectedAt?.getTime()).toBe(Math.floor((NOW - 2 * DAY) / 1000) * 1000);
    expect(h.outcomes).toEqual(['detected', 'too_old']);
  });

  it('resposta atrasada de outro grupo não encerra o pedido em voo (A deu timeout, B segue)', async () => {
    const JID_B = '120363361211687606@g.us';
    const h2 = setup();
    h2.deps.groups = () => [
      { jid: JID, name: 'A', keywords: [{ term: 'nvme', categories: [] }] },
      { jid: JID_B, name: 'B', keywords: [{ term: 'nvme', categories: [] }] },
    ];
    let calls = 0;
    h2.deps.requestPage = async (_c, a) => {
      calls++;
      h2.requests.push({ count: 50, anchor: a });
      if (a.jid === JID) {
        h2.timeoutNext = true; // A: sem resposta → timeout
        return;
      }
      if (calls === 2) {
        // resposta ATRASADA de A chega com o pedido de B em voo, depois a de B
        queueMicrotask(() => {
          h2.searcher.onHistorySet({ messages: [msg('late-A', NOW - DAY, NVME, JID)], syncType: HISTORY_SYNC_ON_DEMAND });
          h2.searcher.onHistorySet({ messages: [msg('B1', NOW - DAY, NVME, JID_B)], syncType: HISTORY_SYNC_ON_DEMAND });
        });
      } else {
        queueMicrotask(() => h2.searcher.onHistorySet({ messages: [], syncType: HISTORY_SYNC_ON_DEMAND }));
      }
    };
    h2.searcher = new HistorySearcher(h2.deps);
    await h2.searcher.start({ maxPages: 5 });
    expect(h2.inserted.map((i) => i.messageId)).toEqual(['B1']);
  });

  it('descarta mensagens mais novas que a âncora (não são desta página)', async () => {
    h.pages.push([msg('NEW', NOW + DAY, NVME)]);
    h.deps.requestPage = async () => {
      queueMicrotask(() => {
        h.searcher.onHistorySet({ messages: [msg('NEW', NOW + DAY, NVME)], syncType: HISTORY_SYNC_ON_DEMAND });
        h.searcher.onHistorySet({ messages: [msg('OLD', NOW - DAY, NVME)], syncType: HISTORY_SYNC_ON_DEMAND });
      });
    };
    await h.searcher.start({ maxPages: 1 });
    expect(h.inserted.map((i) => i.messageId)).toEqual(['OLD']);
  });

  it('reposts idênticos (sender+texto+ts) no mesmo job contam como duplicate', async () => {
    h.pages.push([msg('R1', NOW - DAY, NVME), msg('R2', NOW - DAY, NVME)], []);
    await h.searcher.start();
    expect(h.outcomes).toEqual(['detected', 'duplicate']);
    expect(h.inserted.map((i) => i.messageId)).toEqual(['R1']);
  });

  it('crosspost idêntico em outro grupo não é descartado pelo dedup (escopo por grupo)', async () => {
    const JID_B = '120363361211687606@g.us';
    const h2 = setup();
    h2.deps.groups = () => [
      { jid: JID, name: 'A', keywords: [{ term: 'ryzen', categories: [] }] },
      { jid: JID_B, name: 'B', keywords: [{ term: 'nvme', categories: [] }] },
    ];
    h2.deps.requestPage = async (_c, a) => {
      h2.requests.push({ count: 50, anchor: a });
      const first = h2.requests.length % 2 === 1;
      queueMicrotask(() =>
        h2.searcher.onHistorySet({
          messages: first ? [msg('X', NOW - DAY, NVME, a.jid)] : [],
          syncType: HISTORY_SYNC_ON_DEMAND,
        }),
      );
    };
    h2.searcher = new HistorySearcher(h2.deps);
    await h2.searcher.start({ maxPages: 3 });
    expect(h2.outcomes).toEqual(['no_match', 'detected']);
    expect(h2.inserted.map((i) => i.groupJid)).toEqual([JID_B]);
  });

  describe('âncora do banco e fromMe', () => {
    const dbAnchor = { id: 'DB1', fromMe: false, timestampMs: NOW, source: 'db' as const };

    it('1º pedido vazio com âncora do banco: tenta uma vez com fromMe=true', async () => {
      const h2 = setup({ anchor: dbAnchor });
      h2.pages.push([], [msg('P1', NOW - DAY, NVME)], []);
      await h2.searcher.start({ maxPages: 5 });
      expect(h2.requests.map((r) => r.anchor.fromMe)).toEqual([false, true, false]);
      expect(h2.inserted.map((i) => i.messageId)).toEqual(['P1']);
    });

    it('timeout com âncora do banco: retenta com fromMe=true e desiste se falhar de novo', async () => {
      const h2 = setup({ anchor: dbAnchor });
      h2.pages.push('silence', 'silence');
      await h2.searcher.start();
      expect(h2.requests.map((r) => r.anchor.fromMe)).toEqual([false, true]);
    });

    it('âncora da memória não retenta (usa o fromMe real)', async () => {
      const h2 = setup({ anchor: { id: 'M1', fromMe: true, timestampMs: NOW, source: 'memory' } });
      h2.pages.push([]);
      await h2.searcher.start();
      expect(h2.requests).toHaveLength(1);
      expect(h2.requests[0]?.anchor.fromMe).toBe(true);
    });
  });

  it('groupJid não monitorado: nada é pedido nem gravado', async () => {
    await h.searcher.start({ groupJid: '999@g.us' });
    expect(h.requests).toHaveLength(0);
    expect(h.inserted).toHaveLength(0);
    expect(h.searcher.isRunning).toBe(false);
  });

  it('é idempotente: mensagem já detectada vira duplicate', async () => {
    h.state.existing.add('N1');
    h.pages.push([msg('N1', NOW - DAY, NVME), msg('N2', NOW - 2 * DAY, NVME)], []);
    await h.searcher.start();
    expect(h.outcomes).toEqual(['duplicate', 'detected']);
    expect(h.inserted.map((i) => i.messageId)).toEqual(['N2']);
  });

  it('classifica no_text, no_match e out_of_category', async () => {
    const h2 = setup();
    h2.deps.groups = () => [
      { jid: JID, name: 'IURI', keywords: [{ term: 'x3d', categories: ['Processador'] }] },
    ];
    h2.searcher = new HistorySearcher(h2.deps);
    h2.pages.push(
      [msg('a', NOW - 1 * DAY, null), msg('b', NOW - 2 * DAY, 'bom dia'), msg('c', NOW - 3 * DAY, 'Gabinete Gamer Mancer Cv450, Mini-Tower\n\nIdeal para 5800x3d\n\n💵 R$ 319')],
      [],
    );
    await h2.searcher.start();
    expect(h2.outcomes).toEqual(['no_content', 'no_match', 'out_of_category']);
    expect(h2.inserted).toHaveLength(0);
  });

  describe('mensagens sem texto (diagnóstico)', () => {
    const raw = (id: string, extra: Record<string, unknown>): WAMessage =>
      ({
        key: { remoteJid: JID, id, fromMe: false },
        messageTimestamp: Math.floor((NOW - DAY) / 1000),
        ...extra,
      }) as unknown as WAMessage;

    it('classifica stub, decrypt_failed e no_content (sem message)', async () => {
      const h3 = setup();
      h3.pages.push(
        [
          raw('s1', { messageStubType: 27, messageStubParameters: ['5511999990000@s.whatsapp.net'] }),
          raw('d1', { messageStubType: WAMessageStubType.CIPHERTEXT }),
          raw('n1', {}),
        ],
        [],
      );
      await h3.searcher.start();
      expect(h3.outcomes).toEqual(['stub', 'decrypt_failed', 'no_content']);
    });

    it('protocolMessage vira no_text e aparece nos histogramas do resumo, sem texto/stubParams', async () => {
      const h3 = setup();
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      h3.pages.push(
        [
          raw('p1', { message: { protocolMessage: { type: 0 } } }),
          raw('p2', { message: { protocolMessage: { type: 0 } } }),
          raw('s1', { messageStubType: 27, messageStubParameters: ['5511999990000@s.whatsapp.net'] }),
        ],
        [],
      );
      await h3.searcher.start();
      expect(h3.outcomes).toEqual(['no_text', 'no_text', 'stub']);
      const resumo = log.mock.calls.map((c) => String(c[0])).find((l) => l.includes('sem texto por tipo'));
      log.mockRestore();
      expect(resumo).toContain('protocolMessage=2');
      expect(resumo).toContain('stubs por tipo: GROUP_PARTICIPANT_ADD=1');
      expect(resumo).toContain('1 stub');
      expect(resumo).toContain('2 sem texto');
      expect(resumo).not.toContain('5511999990000');
    });

    it('imagem sem legenda: no_text e debug limitado a 5 por busca/grupo', async () => {
      const h3 = setup();
      const debug = vi.fn();
      h3.deps.debug = debug;
      h3.pages.push(
        Array.from({ length: 7 }, (_, i) =>
          raw(`img${i}`, { message: { imageMessage: { mimetype: 'image/jpeg', url: 'u' } } }),
        ),
        [],
      );
      await h3.searcher.start();
      expect(h3.outcomes).toEqual(Array(7).fill('no_text'));
      const midia = debug.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('imageMessage'));
      expect(midia).toHaveLength(5);
      expect(midia[0]).toContain('img0');
      expect(midia[0]).toContain('mimetype');
    });
  });

  describe('histogramas e debug de mídia (borda)', () => {
    const raw = (id: string, extra: Record<string, unknown>): WAMessage =>
      ({
        key: { remoteJid: JID, id, fromMe: false },
        messageTimestamp: Math.floor((NOW - DAY) / 1000),
        ...extra,
      }) as unknown as WAMessage;
    const resumoDe = (log: ReturnType<typeof vi.spyOn>): string =>
      log.mock.calls.map((c) => String(c[0])).find((l) => l.includes('sem texto por tipo')) ?? '';

    it('histogramas vazios mostram "-"', async () => {
      const h3 = setup();
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      h3.pages.push([msg('P1', NOW - DAY, 'oi')], []);
      await h3.searcher.start();
      const resumo = resumoDe(log);
      log.mockRestore();
      expect(resumo).toContain('sem texto por tipo: -; stubs por tipo: -.');
    });

    it('top-10 determinístico: desempate por chave e "…" quando há mais de 10', async () => {
      const h3 = setup();
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      const stubs = [90, 80, 70, 60, 50, 40, 30, 20, 10, 11, 12].map((t, i) =>
        raw(`s${i}`, { messageStubType: t }),
      );
      h3.pages.push([...stubs, raw('s-extra', { messageStubType: 90 })], []);
      await h3.searcher.start();
      const resumo = resumoDe(log);
      log.mockRestore();
      // o 1º tem 2; os demais 1, em ordem lexicográfica do nome; corta em 10 itens
      expect(resumo).toContain(
        'stubs por tipo: BLUE_MSG_CONSUMER_TO_SELF_FB_UNVERIFIED=2, BIZ_VERIFIED_TRANSITION_TOP_TO_BOTTOM=1, ' +
          'BLUE_MSG_BSP_FB_UNVERIFIED_TO_SELF_PREMISE_VERIFIED=1, CALL_MISSED_VOICE=1, GROUP_CREATE=1, ' +
          'GROUP_PARTICIPANT_DEMOTE=1, GROUP_V4_ADD_INVITE_SENT=1, PAYMENT_TRANSACTION_STATUS_UPDATE_REFUNDED=1, ' +
          'VERIFIED_INITIAL_HIGH=1, VERIFIED_INITIAL_LOW=1 …',
      );
    });

    it('contador de debug de mídia reseta entre buscas', async () => {
      const h3 = setup();
      const debug = vi.fn();
      h3.deps.debug = debug;
      const imgs = () =>
        Array.from({ length: 6 }, (_, i) => raw(`i${i}`, { message: { imageMessage: { mimetype: 'x' } } }));
      h3.pages.push(imgs(), []);
      await h3.searcher.start();
      h3.pages.push(imgs(), []);
      await h3.searcher.start();
      const midia = debug.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('mídia sem texto'));
      expect(midia).toHaveLength(10);
    });

    it('envelope (ephemeralMessage.imageMessage sem legenda): no_text, histograma outer>inner e debug de mídia', async () => {
      const h3 = setup();
      const debug = vi.fn();
      h3.deps.debug = debug;
      const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
      h3.pages.push(
        [raw('e1', { message: { ephemeralMessage: { message: { imageMessage: { mimetype: 'x' } } } } })],
        [],
      );
      await h3.searcher.start();
      const resumo = resumoDe(log);
      log.mockRestore();
      expect(h3.outcomes).toEqual(['no_text']);
      expect(resumo).toContain('ephemeralMessage>imageMessage=1');
      const midia = debug.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('mídia sem texto'));
      expect(midia).toHaveLength(1);
      expect(midia[0]).toContain('imageMessage');
      expect(midia[0]).toContain('mimetype');
    });

    it('documentWithCaptionMessage{documentMessage} sem legenda dispara debug de mídia', async () => {
      const h3 = setup();
      const debug = vi.fn();
      h3.deps.debug = debug;
      h3.pages.push(
        [
          raw('d1', {
            message: { documentWithCaptionMessage: { message: { documentMessage: { fileName: 'a.pdf' } } } },
          }),
        ],
        [],
      );
      await h3.searcher.start();
      expect(h3.outcomes).toEqual(['no_text']);
      const midia = debug.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('mídia sem texto'));
      expect(midia).toHaveLength(1);
      expect(midia[0]).toContain('documentMessage');
      expect(midia[0]).toContain('fileName');
    });
  });

  it('job único: segundo pedido enquanto roda é ignorado', async () => {
    h.pages.push([msg('P1', NOW - DAY, 'oi')], []);
    const first = h.searcher.start();
    await h.searcher.start(); // ignorado
    await first;
    expect(h.requests).toHaveLength(2);
  });

  it('ignora messaging-history.set sem job, não-ON_DEMAND e de outro chat', async () => {
    h.searcher.onHistorySet({ messages: [msg('X', NOW, NVME)], syncType: HISTORY_SYNC_ON_DEMAND });
    h.pages.push('silence');
    // durante o job: INITIAL/RECENT (0/3) não resolvem a página
    const orig = h.deps.requestPage;
    h.deps.requestPage = async (c, a) => {
      await orig(c, a);
      h.searcher.onHistorySet({ messages: [msg('Y', NOW, NVME)], syncType: 3 });
    };
    await h.searcher.start();
    expect(h.inserted).toHaveLength(0);
  });

  it('sem âncora: pula o grupo', async () => {
    const h2 = setup({ anchor: null });
    await h2.searcher.start();
    expect(h2.requests).toHaveLength(0);
  });

  it('aborta se o socket reconectar (generation mudou)', async () => {
    h.pages.push([msg('P1', NOW - DAY, 'oi')], [msg('P2', NOW - 2 * DAY, 'oi')], []);
    const sleep = h.deps.sleep;
    h.deps.sleep = async (ms) => {
      if (ms === 3_000) h.state.generation++; // reconectou entre páginas
      return sleep(ms);
    };
    await h.searcher.start({ maxPages: 10 });
    expect(h.requests).toHaveLength(1);
  });

  it('abort() durante a espera encerra o job', async () => {
    h.pages.push('silence');
    h.deps.sleep = () => new Promise<void>(() => undefined); // nunca dá timeout
    const job = h.searcher.start();
    await new Promise((r) => setTimeout(r, 0));
    h.searcher.abort('teste');
    await job;
    expect(h.searcher.isRunning).toBe(false);
  });
});

describe('payload history_search_requested', () => {
  it('vazio → defaults', () => {
    expect(parseHistorySearchPayload('')).toEqual({ maxPages: 40, sinceDays: 90 });
  });
  it('aceita campos válidos', () => {
    expect(parseHistorySearchPayload('{"groupJid":"x@g.us","maxPages":5,"sinceDays":30}')).toEqual({
      groupJid: 'x@g.us',
      maxPages: 5,
      sinceDays: 30,
    });
  });
  it.each(['not json', '{"maxPages":0}', '{"maxPages":201}', '{"sinceDays":366}', '{"maxPages":1.5}', '[]'])(
    'rejeita %s',
    (p) => {
      expect(parseHistorySearchPayload(p)).toBeNull();
    },
  );
  it('schema exporta defaults', () => {
    expect(historySearchRequestSchema.parse({}).maxPages).toBe(40);
  });
});
