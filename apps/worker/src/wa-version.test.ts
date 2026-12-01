import { describe, expect, it, vi } from "vitest";

import { resolveWaVersion, type WaVersionFetchers } from "./wa-version.js";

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

describe("resolveWaVersion", () => {
  it("usa a versão lida direto do web.whatsapp.com quando disponível", async () => {
    const f = fetchers({
      fromWaWeb: vi.fn(async () => ({
        version: [2, 3000, 1056491763] as const,
        isLatest: true,
      })),
    });

    const r = await resolveWaVersion(f);

    expect(r).toEqual({ version: [2, 3000, 1056491763], source: "wa-web" });
    expect(f.fromBaileysRepo).not.toHaveBeenCalled();
  });

  it("cai para o repositório do Baileys quando o web.whatsapp.com falha", async () => {
    const f = fetchers({
      fromWaWeb: vi.fn(async () => ({
        version: [2, 3000, 1] as const,
        isLatest: false,
        error: new Error("403"),
      })),
      fromBaileysRepo: vi.fn(async () => ({
        version: [2, 3000, 1043857760] as const,
        isLatest: true,
      })),
    });

    const r = await resolveWaVersion(f);

    expect(r).toEqual({
      version: [2, 3000, 1043857760],
      source: "baileys-repo",
    });
  });

  it("cai para o repositório do Baileys quando o fetcher do WA Web lança", async () => {
    const f = fetchers({
      fromWaWeb: vi.fn(async () => {
        throw new Error("rede");
      }),
    });

    const r = await resolveWaVersion(f);

    expect(r.source).toBe("baileys-repo");
  });

  it("usa a versão embutida do Baileys quando as duas fontes falham", async () => {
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

    expect(r).toEqual({ version: [2, 3000, 9], source: "bundled" });
  });
});

describe("resolveWaVersion — sem versão alguma", () => {
  it("devolve version undefined (default do Baileys) quando os dois fetchers lançam", async () => {
    const boom = vi.fn(async () => {
      throw new Error("rede");
    });

    const r = await resolveWaVersion({
      fromWaWeb: boom,
      fromBaileysRepo: boom,
    });

    expect(r).toEqual({ version: undefined, source: "bundled" });
  });
});
