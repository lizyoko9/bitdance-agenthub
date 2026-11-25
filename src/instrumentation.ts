export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { startBashOutputArchiveMaintenance } = await import('@/server/tools/bash-output-archive')
    startBashOutputArchiveMaintenance()
    const { startCustomContextProjectionMaintenance } = await import('@/server/custom-context-projection-service')
    startCustomContextProjectionMaintenance()
  }
}
