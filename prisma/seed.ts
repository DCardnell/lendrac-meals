import { prisma } from '../src/lib/prisma'
import { ensureDatabaseSeeded } from '../src/lib/seed-runner'

async function main() {
  await ensureDatabaseSeeded()
}

main()
  .catch((err) => {
    console.error('[lendrac-meals] CLI seed failed:', err)
    process.exitCode = 1
  })
  .finally(async () => {
    await prisma.$disconnect()
  })
