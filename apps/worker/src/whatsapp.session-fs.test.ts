import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeFile } from "node:fs/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Teste com sistema de arquivos REAL (só Baileys/DB/rede são falsos).
const sessionDir = vi.hoisted(() => {
  const { mkdtempSync } = require("node:fs") as typeof import("node:fs");
  const { tmpdir } = require("node:os") as typeof import("node:os");
  const { join } = require("node:path") as typeof import("node:path");
  return mkdtempSync(join(tmpdir(), "nossoradar-sess-"));
});

vi.mock("./env.js", () => ({
  env: {
    WA_SESSION_PATH: sessionDir,
    WA_RECONNECT_DELAY: 5000,
    TELEGRAM_BOT_TOKEN: "",
    TELEGRAM_CHAT_ID: "",
    WORKER_HEALTH_PORT: 3001,
    LOG_LEVEL: "debug",
    PUBLIC_URL: "https://radar.test",
  },
}));

vi.mock("@nossoradar/db", () => ({
  insertDetection: vi.fn(),
  getPreviousPrices: vi.fn(async () => []),
  detectionExistsByMessageId: vi.fn(async () => false),
  getLatestDetectionAnchor: vi.fn(async () => null),
  listMonitoredGroupsWithKeywords: vi.fn(async () => []),
  markDetectionNotified: vi.fn(),
  notify: vi.fn(async () => undefined),
  setConnected: vi.fn(async () => undefined),
  setConnecting: vi.fn(async () => undefined),
  setDisconnected: vi.fn(async () => undefined),
  setExhausted: vi.fn(async () => undefined),
  setQrCode: vi.fn(async () => undefined),
  upsertWhatsappGroups: vi.fn(async () => undefined),
}));
vi.mock("./metrics.js", () => ({
  detectionsCounter: { inc: vi.fn() },
  historyMessagesCounter: { inc: vi.fn() },
  monitoredMessagesCounter: { inc: vi.fn() },
  upsertMessagesCounter: { inc: vi.fn() },
  setWhatsappConnectionState: vi.fn(),
}));
vi.mock("./telegram.js", () => ({
  formatAlertTime: vi.fn(() => ""),
  formatDetectionAlert: vi.fn(() => ""),
  TelegramNotifier: class {
    enqueue = vi.fn();
    stop = vi.fn();
  },
}));
vi.mock("./wa-version.js", () => ({
  resolveWaVersion: async () => ({ version: [2, 3000, 0], source: "wa-web" }),
}));

type Handler = (...a: unknown[]) => void;
interface Sock {
  handlers: Record<string, Handler>;
  logout: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
}
const socks: Sock[] = [];
/** Snapshot do diretório no instante em que o novo connect lê a sessão. */
const dirAtAuthLoad: string[][] = [];
/** Quando definido, o saveCreds espera esta promessa antes de gravar (gravação diferida). */
let saveCredsGate: Promise<void> | undefined;
let beforeAuthLoad: (() => Promise<void>) | undefined;

vi.mock("@whiskeysockets/baileys", () => ({
  DisconnectReason: { loggedOut: 401 },
  WAMessageStubType: { CIPHERTEXT: 2 },
  makeWASocket: () => {
    const s: Sock = {
      handlers: {},
      logout: vi.fn(async () => undefined),
      end: vi.fn(),
    };
    (s as unknown as { ev: unknown }).ev = {
      on: (n: string, h: Handler) => (s.handlers[n] = h),
    };
    socks.push(s);
    return s;
  },
  useMultiFileAuthState: async (dir: string) => {
    if (beforeAuthLoad) await beforeAuthLoad();
    dirAtAuthLoad.push(readdirSync(dir));
    return {
      state: {},
      saveCreds: async () => {
        if (saveCredsGate) await saveCredsGate;
        await writeFile(join(dir, "creds.json"), '{"old":true}');
      },
    };
  },
}));

const { WhatsAppWorker } = await import("./whatsapp.js");
const flush = () => new Promise((r) => setTimeout(r, 20));

function seedSession() {
  writeFileSync(join(sessionDir, "creds.json"), "{}");
  writeFileSync(join(sessionDir, "pre-key-1.json"), "{}");
  writeFileSync(join(sessionDir, "app-state-sync-key-A.json"), "{}");
  mkdirSync(join(sessionDir, "sub", "deep"), { recursive: true });
  writeFileSync(join(sessionDir, "sub", "deep", "x.json"), "{}");
}

beforeEach(() => {
  socks.length = 0;
  dirAtAuthLoad.length = 0;
  beforeAuthLoad = undefined;
  saveCredsGate = undefined;
  for (const e of readdirSync(sessionDir)) {
    // limpa o que sobrou de teste anterior
    require("node:fs").rmSync(join(sessionDir, e), {
      recursive: true,
      force: true,
    });
  }
});

async function openWorker() {
  const worker = new WhatsAppWorker();
  await worker.connect();
  socks[0]!.handlers["connection.update"]!({ connection: "open" });
  await flush();
  return worker;
}

describe("repareamento — limpeza real da Sessão", () => {
  it("apaga arquivos e subpastas, mantém o diretório, e o novo connect lê diretório vazio", async () => {
    seedSession();
    const worker = await openWorker();
    // o connect inicial leu a sessão semeada
    expect(dirAtAuthLoad[0]!.length).toBeGreaterThan(0);

    await worker.requestReconnect();

    expect(readdirSync(sessionDir)).toEqual([]);
    expect(dirAtAuthLoad[1]).toEqual([]);
    expect(socks).toHaveLength(2);
    expect(socks[0]!.logout).toHaveBeenCalledTimes(1);
  });

  it("dois NOTIFY seguidos: um único socket vivo ao final, sessão vazia", async () => {
    seedSession();
    const worker = await openWorker();

    await Promise.all([worker.requestReconnect(), worker.requestReconnect()]);
    await flush();

    const vivos = socks.filter((s) => s.end.mock.calls.length === 0);
    expect(vivos).toHaveLength(1);
    expect(vivos[0]).toBe(socks[socks.length - 1]);
    expect(readdirSync(sessionDir)).toEqual([]);
    // logout só é chamado uma vez (a 2ª chamada vê connectionOpen=false)
    expect(socks[0]!.logout).toHaveBeenCalledTimes(1);
  });

  it("corrida: creds.update do socket ANTIGO (generation obsoleta) NÃO recria creds.json", async () => {
    seedSession();
    const worker = await openWorker();
    const oldCredsUpdate = socks[0]!.handlers["creds.update"]!;
    // O socket antigo ainda emite creds.update (ex.: durante o logout); a escrita termina
    // depois do rm. Aqui a escrita do saveCreds é disparada logo antes do novo connect ler.
    let pendingSave: unknown;
    beforeAuthLoad = async () => {
      pendingSave = oldCredsUpdate();
      await pendingSave;
    };

    await worker.requestReconnect();

    // Listener filtrado por generation: nada ressuscita no diretório lido pelo novo connect.
    expect(dirAtAuthLoad[1]).toEqual([]);
  });

  it("logout que lança: o socket antigo é encerrado (end) antes de limpar a sessão", async () => {
    seedSession();
    const worker = await openWorker();
    socks[0]!.logout.mockRejectedValue(new Error("sem rede"));
    let endChamadoAntesDaLimpeza = false;
    // `sub` ainda existe se a limpeza não começou; observa no instante da limpeza.
    socks[0]!.end.mockImplementation(() => {
      endChamadoAntesDaLimpeza = readdirSync(sessionDir).includes("creds.json");
    });

    await worker.requestReconnect();

    expect(endChamadoAntesDaLimpeza).toBe(true);
    expect(readdirSync(sessionDir)).toEqual([]);
  });

  it("saveCreds JÁ em andamento antes do repareamento não recria creds.json depois da limpeza", async () => {
    seedSession();
    const worker = await openWorker();
    let release!: () => void;
    saveCredsGate = new Promise<void>((r) => (release = r));
    // gravação começa com a generation ainda válida e fica pendurada
    socks[0]!.handlers["creds.update"]!();

    // libera no meio do repareamento (depois do logout/limpeza que não esperou)
    setTimeout(release, 10);
    await worker.requestReconnect();
    await new Promise((r) => setTimeout(r, 60)); // dá tempo da gravação atrasada terminar

    expect(dirAtAuthLoad[1]).toEqual([]);
    expect(readdirSync(sessionDir)).toEqual([]);
  });

  it("dois pedidos com o logout do 1º pendente: coalescidos num só ciclo; 3º pedido depois roda normal", async () => {
    seedSession();
    const worker = await openWorker();
    let soltaLogout!: () => void;
    socks[0]!.logout.mockImplementation(
      () => new Promise<void>((r) => (soltaLogout = r)),
    );

    const p1 = worker.requestReconnect();
    await flush();
    const p2 = worker.requestReconnect(); // chega durante o logout do 1º
    await flush();
    expect(socks).toHaveLength(1); // nada de conexão nova antes do logout terminar
    soltaLogout();
    await Promise.all([p1, p2]);
    await flush();

    expect(socks[0]!.logout).toHaveBeenCalledTimes(1);
    expect(socks).toHaveLength(2); // só +1 socket
    expect(dirAtAuthLoad).toHaveLength(2);
    expect(socks[1]!.end).not.toHaveBeenCalled(); // o pareamento novo não foi destruído

    // 3º pedido depois do fim do 1º ciclo roda normalmente
    socks[1]!.handlers["connection.update"]!({ connection: "open" });
    await flush();
    await worker.requestReconnect();
    expect(socks).toHaveLength(3);
    expect(socks[1]!.logout).toHaveBeenCalledTimes(1);
  });
});
