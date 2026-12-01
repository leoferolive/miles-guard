import { fetchLatestBaileysVersion, fetchLatestWaWebVersion, type WAVersion } from '@whiskeysockets/baileys';

/** Resultado de um fetcher de versão do Baileys (mesmo formato das duas funções da lib). */
export interface FetchedVersion {
  version: readonly number[];
  isLatest: boolean;
  error?: unknown;
}

export interface WaVersionFetchers {
  /** Lê `client_revision` direto de `web.whatsapp.com/sw.js` — a fonte de verdade. */
  fromWaWeb: () => Promise<FetchedVersion>;
  /** Lê a versão publicada no `master` do Baileys — pode ficar dias atrás do WhatsApp. */
  fromBaileysRepo: () => Promise<FetchedVersion>;
}

export type WaVersionSource = 'wa-web' | 'baileys-repo' | 'bundled';

export interface ResolvedWaVersion {
  /** `undefined` só se nenhum fetcher devolveu versão: aí o `makeWASocket` usa o default da lib. */
  version: WAVersion | undefined;
  source: WaVersionSource;
}

const defaultFetchers: WaVersionFetchers = {
  fromWaWeb: () => fetchLatestWaWebVersion(),
  fromBaileysRepo: () => fetchLatestBaileysVersion(),
};

const toWAVersion = (v: readonly number[]): WAVersion => [v[0] ?? 2, v[1] ?? 3000, v[2] ?? 0];

/**
 * Teto por fetch. `resolveWaVersion` roda DENTRO do lock de `connect()` (ADR-0004): um fetch
 * pendurado (ex.: tarpit anti-bot) travaria o ciclo em `connecting` e enfileiraria "Gerar novo QR".
 */
export const WA_VERSION_FETCH_TIMEOUT_MS = 8_000;

/**
 * As funções do Baileys não lançam (devolvem `isLatest:false`), mas blindamos mesmo assim.
 * O timeout é por `Promise.race` porque `fetchLatestBaileysVersion` não repassa `signal`.
 */
async function tryFetch(fetcher: () => Promise<FetchedVersion>, timeoutMs: number): Promise<FetchedVersion> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout de ${timeoutMs}ms`)), timeoutMs);
  });
  try {
    return await Promise.race([fetcher(), timeout]);
  } catch (error) {
    return { version: [], isLatest: false, error };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Resolve a versão do WhatsApp Web anunciada no handshake.
 *
 * Versão desatualizada → o WhatsApp recusa a conexão com `statusCode=405` antes de qualquer
 * QR/sessão (incidente de 2026-12-01: o `master` do Baileys ficou atrás e todas as tentativas
 * falharam até o repo ser atualizado). Por isso a ordem é: WA Web → repo do Baileys →
 * versão embutida na lib (`isLatest:false` de qualquer fetcher já traz essa versão).
 */
export async function resolveWaVersion(
  fetchers: WaVersionFetchers = defaultFetchers,
  timeoutMs: number = WA_VERSION_FETCH_TIMEOUT_MS,
): Promise<ResolvedWaVersion> {
  const waWeb = await tryFetch(fetchers.fromWaWeb, timeoutMs);
  if (waWeb.isLatest) return { version: toWAVersion(waWeb.version), source: 'wa-web' };
  console.warn('[worker] falha ao ler versão do web.whatsapp.com; usando repo do Baileys.', waWeb.error);

  const repo = await tryFetch(fetchers.fromBaileysRepo, timeoutMs);
  if (repo.isLatest) return { version: toWAVersion(repo.version), source: 'baileys-repo' };
  console.warn('[worker] falha ao ler versão do repo do Baileys; usando versão embutida.', repo.error);

  const bundled = repo.version.length ? repo.version : waWeb.version;
  return {
    version: bundled.length ? toWAVersion(bundled) : undefined,
    source: 'bundled',
  };
}
