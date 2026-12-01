import { beforeEach, describe, expect, it, vi } from 'vitest';

import { resolveWaVersion, type WaVersionFetchers } from './wa-version.js';

const fetchers = (over: Partial<WaVersionFetchers>): WaVersionFetchers => ({
  fromWaWeb: vi.fn(async () => ({
    version: [2, 3000, 1] as const,
    isLatest: true,
  })),
  fromBaileysRepo: vi.fn(async () => ({
    version: [2, 3000, 2] as const,
    isLatest: true,
  })),
  ...over,
});

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('resolveWaVersion', () => {
  it('usa a versão lida direto do web.whatsapp.com quando disponível', async () => {
    const f = fetchers({
      fromWaWeb: vi.fn(async () => ({
        version: [2, 3000, 1056491763] as const,
        isLatest: true,
      })),
    });

    const r = await resolveWaVersion(f);

    expect(r).toEqual({ version: [2, 3000, 1056491763], source: 'wa-web' });
    expect(f.fromBaileysRepo).not.toHaveBeenCalled();
  });

  it('cai para o repositório do Baileys quando o web.whatsapp.com falha', async () => {
    const f = fetchers({
      fromWaWeb: vi.fn(async () => ({
        version: [2, 3000, 1] as const,
        isLatest: false,
        error: new Error('403'),
      })),
      fromBaileysRepo: vi.fn(async () => ({
        version: [2, 3000, 1043857760] as const,
        isLatest: true,
      })),
    });

    const r = await resolveWaVersion(f);

    expect(r).toEqual({
      version: [2, 3000, 1043857760],
      source: 'baileys-repo',
    });
  });

  it('cai para o repositório do Baileys quando o fetcher do WA Web lança', async () => {
    const f = fetchers({
      fromWaWeb: vi.fn(async () => {
        throw new Error('rede');
      }),
    });

    const r = await resolveWaVersion(f);

    expect(r.source).toBe('baileys-repo');
  });

  it('usa a versão embutida do Baileys quando as duas fontes falham', async () => {
    const f = fetchers({
      fromWaWeb: vi.fn(async () => ({
        version: [2, 3000, 9] as const,
        isLatest: false,
      })),
      fromBaileysRepo: vi.fn(async () => ({
        version: [2, 3000, 9] as const,
        isLatest: false,
      })),
    });

    const r = await resolveWaVersion(f);

    expect(r).toEqual({ version: [2, 3000, 9], source: 'bundled' });
  });
});

describe('resolveWaVersion — sem versão alguma', () => {
  it('devolve version undefined (default do Baileys) quando os dois fetchers lançam', async () => {
    const boom = vi.fn(async () => {
      throw new Error('rede');
    });

    const r = await resolveWaVersion({
      fromWaWeb: boom,
      fromBaileysRepo: boom,
    });

    expect(r).toEqual({ version: undefined, source: 'bundled' });
  });
});

describe('resolveWaVersion — timeout (roda dentro do lock de connect)', () => {
  it('não fica preso num fetch pendurado: estoura o timeout e cai para o próximo', async () => {
    const hang = vi.fn(() => new Promise<never>(() => {}));
    const f = fetchers({
      fromWaWeb: hang,
      fromBaileysRepo: vi.fn(async () => ({
        version: [2, 3000, 7] as const,
        isLatest: true,
      })),
    });

    const r = await resolveWaVersion(f, 20);

    expect(r).toEqual({ version: [2, 3000, 7], source: 'baileys-repo' });
  });

  it('WA Web lança e repo devolve isLatest:false → usa a versão do repo (bundled)', async () => {
    const r = await resolveWaVersion(
      fetchers({
        fromWaWeb: vi.fn(async () => {
          throw new Error('rede');
        }),
        fromBaileysRepo: vi.fn(async () => ({
          version: [2, 3000, 5] as const,
          isLatest: false,
        })),
      }),
    );

    expect(r).toEqual({ version: [2, 3000, 5], source: 'bundled' });
  });
});
