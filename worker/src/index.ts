import type { Env } from "./env.d.ts";
import { BINARY_SHA256, DRIVE_VERSION, SKILL_FILES, SKILL_MD } from "./bundle.ts";
import { ClankerDriveDO, createDriveHandler, createSelfHostedHooks, runDriveMaintenance } from "./lib.ts";

export { ClankerDriveDO };

const handler = createDriveHandler(
  createSelfHostedHooks({
    driveVersion: DRIVE_VERSION,
    skillMd: SKILL_MD,
    skillFiles: SKILL_FILES,
    binarySha256: BINARY_SHA256,
  }),
);

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handler.fetch(request, env, ctx);
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runDriveMaintenance(env));
  },
};
