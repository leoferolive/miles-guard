import { getConnectionState, notify } from '@nossoradar/db';
import { NOTIFY_CHANNELS, connectionStateSchema, connectionStatusSchema } from '@nossoradar/shared';
import type { FastifyPluginAsync } from 'fastify';

export const connectionRoutes: FastifyPluginAsync = async (fastify) => {
  /** GET /api/connection (protegido) → estado da Sessão WhatsApp (status, qr, lastConnectedAt). */
  fastify.get('/connection', { preHandler: [fastify.requireAuth] }, async () => {
    const row = await getConnectionState();
    if (!row) {
      // A migration semeia a linha singleton; este é o caminho defensivo.
      return connectionStateSchema.parse({
        status: 'disconnected',
        qr: null,
        lastConnectedAt: null,
        updatedAt: new Date().toISOString(),
      });
    }
    return connectionStateSchema.parse({
      status: connectionStatusSchema.catch('disconnected').parse(row.status),
      qr: row.qr,
      lastConnectedAt: row.lastConnectedAt ? row.lastConnectedAt.toISOString() : null,
      updatedAt: row.updatedAt.toISOString(),
    });
  });

  /**
   * POST /api/connection/reconnect (protegido) → pede ao worker um repareamento
   * limpo (logout + limpa a Sessão + novo QR; NOTIFY reconnect_requested). Usado pelo botão
   * "Gerar novo QR" (`disconnected`, `exhausted` ou `connected`, esta última com confirmação).
   *
   * Rate-limit estrito por-rota (5/min por IP) contra thrash por cliques repetidos —
   * cada reconnect derruba e recria o socket Baileys. Sem efeito em testes (plugin global off).
   */
  fastify.post(
    '/connection/reconnect',
    {
      preHandler: [fastify.requireAuth],
      config: {
        rateLimit: {
          max: 5,
          timeWindow: '1 minute',
        },
      },
    },
    async (_request, reply) => {
      await notify(NOTIFY_CHANNELS.reconnectRequested);
      return reply.code(202).send({ ok: true });
    },
  );
};
