const ACTIVE_TASK_STATUSES = new Set(['queued', 'pending', 'running', 'processing', 'uploading', 'waiting'])

export function reconcilePersistedTasks(currentCells = [], persistedTasks = []) {
  if (!Array.isArray(currentCells) || !Array.isArray(persistedTasks) || persistedTasks.length === 0) {
    return { cells: currentCells, changed: false, pendingToResume: [] }
  }

  const taskById = new Map(persistedTasks.filter((task) => task?.taskId).map((task) => [task.taskId, task]))
  const pendingToResume = []
  let changed = false

  const nextCells = currentCells.map((cell) => {
    const taskId = cell?.generation?.taskId
    if (!taskId) return cell

    const persisted = taskById.get(taskId)
    if (!persisted) return cell

    const persistedStatus = String(persisted.status || '').toLowerCase()
    const currentStatus = String(cell.generation?.status || '').toLowerCase()

    if (ACTIVE_TASK_STATUSES.has(persistedStatus)) {
      pendingToResume.push({
        cellId: cell.id,
        cellName: cell.name,
        taskId,
        provider: persisted.provider || cell.generation?.provider || 'rodin',
      })
    }

    const nextModelUrl = persisted.modelUrl || cell.generation?.modelUrl || ''
    const nextFileBytes = persisted.fileBytes || cell.generation?.fileBytes || 0
    if (
      persistedStatus !== currentStatus ||
      nextModelUrl !== (cell.generation?.modelUrl || '') ||
      nextFileBytes !== (cell.generation?.fileBytes || 0)
    ) {
      changed = true
      return {
        ...cell,
        generation: {
          ...cell.generation,
          status: persistedStatus || cell.generation?.status,
          progress: persisted.progress ?? cell.generation?.progress ?? null,
          modelUrl: nextModelUrl,
          rawModelUrl: persisted.rawModelUrl || cell.generation?.rawModelUrl || '',
          fileBytes: nextFileBytes,
          message: persisted.error || cell.generation?.message || '',
        },
      }
    }

    return cell
  })

  return {
    cells: changed ? nextCells : currentCells,
    changed,
    pendingToResume,
  }
}

export async function recoverAndResumePersistedTasks({
  getCurrentCells,
  applyCells,
  updateCellGeneration,
  listTasks,
  waitForModel,
  getProviderLabel,
  onReady,
  resumedTaskIds = new Set(),
  isCancelled = () => false,
}) {
  const response = await listTasks({ activeOnly: false })
  const tasks = Array.isArray(response?.tasks) ? response.tasks : []
  if (isCancelled() || tasks.length === 0) return { resumedCount: 0, changed: false }

  // Synchronously compute reconciliation outside any React state updater (safe under React 19 async batching)
  const snapshot = getCurrentCells()
  const { cells, changed, pendingToResume } = reconcilePersistedTasks(snapshot, tasks)

  if (changed) {
    applyCells(cells)
  }

  let resumedCount = 0
  for (const item of pendingToResume) {
    if (resumedTaskIds.has(item.taskId)) continue
    resumedTaskIds.add(item.taskId)
    resumedCount += 1

    const label = getProviderLabel(item.provider)
    waitForModel(item.taskId, item.provider, (status) => {
      if (isCancelled()) return
      updateCellGeneration(item.cellId, (generation) => ({
        ...generation,
        status: status.status || 'processing',
        progress: status.progress ?? generation?.progress ?? null,
        message: status.progress ? `${label} progress ${status.progress}%` : `${label} status: ${status.status || 'processing'}`,
      }))
    })
      .then((finalStatus) => {
        if (isCancelled()) return
        updateCellGeneration(item.cellId, (generation) => ({
          ...generation,
          status: 'success',
          progress: 100,
          modelUrl: finalStatus.modelUrl,
          rawModelUrl: finalStatus.rawModelUrl || '',
          fileBytes: finalStatus.fileBytes || 0,
          message: `${label} GLB restored.`,
        }))
        onReady?.(item, label)
      })
      .catch((error) => {
        if (isCancelled()) return
        updateCellGeneration(item.cellId, (generation) => ({
          ...generation,
          status: 'failed',
          progress: null,
          message: error instanceof Error ? error.message : 'Recovered task failed.',
        }))
      })
  }

  return { resumedCount, changed }
}
