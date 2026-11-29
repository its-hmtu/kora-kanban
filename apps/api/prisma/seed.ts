// `db:seed` entry point (prisma.config.ts `migrations.seed`): the demo data (T100).
import '../src/load-env';
import { PrismaService } from '../src/infra/prisma/prisma.service';
import { DEMO_EMAIL, DEMO_PASSWORD, seedDemo } from './seed/demo';

async function main(): Promise<void> {
  // Only the database is needed, so the rest of the app's env is not required here.
  const DATABASE_URL = process.env.DATABASE_URL;
  if (!DATABASE_URL) throw new Error('DATABASE_URL is not set (apps/api/.env)');
  const prisma = new PrismaService({ DATABASE_URL });
  await prisma.onModuleInit();
  try {
    const { boardId } = await seedDemo(prisma);
    console.log(
      `db:seed — demo data ready: sign in as ${DEMO_EMAIL} / ${DEMO_PASSWORD} (board ${boardId})`,
    );
  } finally {
    await prisma.onModuleDestroy();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
