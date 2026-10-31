// Routes of the Play button. The game starts on the computer srvMC runs on, so only requests from
// that computer (the app window, a browser there) may start it.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { PlayLauncher, PlaySettings } from '@srvmc/shared';
import type { ServerManager } from '../manager.ts';
import type { PlayService } from '../play/service.ts';
import { UserError } from '../providers/types.ts';
import { t } from '@srvmc/shared';

const LAUNCHERS: PlayLauncher[] = ['auto', 'srvmc', 'official', 'sklauncher', 'prism', 'modrinth', 'curseforge', 'atlauncher', 'folder'];
const EXTERNAL = ['official', 'sklauncher', 'prism', 'modrinth', 'curseforge', 'atlauncher'];

export function registerPlayRoutes(app: FastifyInstance, manager: ServerManager, play: PlayService, local: (req: FastifyRequest) => boolean): void {
  const onlyHere = (req: FastifyRequest) => {
    if (!local(req)) throw new UserError(t('The game can only be started on the computer srvMC runs on.'));
  };

  app.get('/api/play', (req) => play.state(local(req)));

  app.put<{ Body: Partial<PlaySettings> }>(
    '/api/panel/play',
    {
      schema: {
        body: {
          type: 'object',
          additionalProperties: false,
          properties: {
            launcher: { type: 'string', enum: LAUNCHERS },
            playerName: { type: 'string', maxLength: 16 },
            ramMb: { type: 'integer', minimum: 1024, maximum: 65536 },
            paths: { type: 'object', additionalProperties: false, properties: Object.fromEntries(EXTERNAL.map((k) => [k, { type: 'string', maxLength: 400 }])) },
          },
        },
      },
    },
    async (req) => {
      onlyHere(req);
      return play.save(req.body);
    },
  );

  app.post<{ Params: { id: string }; Body: { launcher?: PlayLauncher } | undefined }>(
    '/api/servers/:id/play',
    { schema: { body: { type: ['object', 'null'], additionalProperties: false, properties: { launcher: { type: 'string', enum: LAUNCHERS } } } } },
    async (req) => {
      onlyHere(req);
      return play.play(req.params.id, req.body?.launcher);
    },
  );

  app.put<{ Params: { id: string }; Body: { launcher: PlayLauncher } }>(
    '/api/servers/:id/play/launcher',
    { schema: { body: { type: 'object', required: ['launcher'], additionalProperties: false, properties: { launcher: { type: 'string', enum: LAUNCHERS } } } } },
    async (req) => {
      const inst = manager.get(req.params.id);
      inst.cfg.playLauncher = req.body.launcher === 'auto' ? undefined : req.body.launcher;
      inst.emit('persist');
      inst.emit('status');
      return manager.info(inst);
    },
  );
}
