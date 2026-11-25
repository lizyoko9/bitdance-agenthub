export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { startBashOutputArchiveMaintenance } = await import('@/server/tools/bash-output-archive')
    startBashOutputArchiveMaintenance()
  }
}
