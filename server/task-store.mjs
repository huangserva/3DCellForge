import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { TASK_STORE_FILE } from './config.mjs'

const ACTIVE_STATUSES = new Set(['queued', 'pending', 'running', 'processing', 'uploading', 'waiting'])
const MAX_STORED_TASKS = 200

export function createTaskStore(storePath = TASK_STORE_FILE) {
  let writeChain = Promise.resolve()

  async function readRawTasks() {
    try {
      const content = await readFile(storePath, 'utf8')
      const parsed = JSON.parse(content)
      return Array.isArray(parsed?.tasks) ? parsed.tasks : []
    } catch {
      return []
    }
  }

  async function writeTasksAtomic(tasks) {
    const dir = path.dirname(storePath)
    await mkdir(dir, { recursive: true })
    const tempPath = `${storePath}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`
    const payload = JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), tasks }, null, 2)
    try {
      await writeFile(tempPath, payload, 'utf8')
      await rename(tempPath, storePath)
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => {})
      throw error
    }
  }

  function enqueue(operation) {
    const run = writeChain.then(operation, operation)
    writeChain = run.then(() => undefined, () => undefined)
    return run
  }

  return {
    async listTasks({ activeOnly = false } = {}) {
      const tasks = await readRawTasks()
      const sorted = [...tasks].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
      if (!activeOnly) return sorted
      return sorted.filter((task) => ACTIVE_STATUSES.has(String(task.status || '').toLowerCase()))
    },

    async getTask(taskId) {
      if (!taskId) return null
      const tasks = await readRawTasks()
      return tasks.find((task) => task.taskId === taskId) || null
    },

    async upsertTask(record) {
      if (!record?.taskId) return null
      return enqueue(async () => {
        const tasks = await readRawTasks()
        const now = new Date().toISOString()
        const index = tasks.findIndex((item) => item.taskId === record.taskId)
        const existing = index >= 0 ? tasks[index] : null
        const merged = {
          createdAt: existing?.createdAt || now,
          ...(existing || {}),
          ...stripLargeFields(record),
          updatedAt: now,
        }

        const next = index >= 0
          ? tasks.map((item, idx) => (idx === index ? merged : item))
          : [merged, ...tasks]

        const trimmed = next.slice(0, MAX_STORED_TASKS)
        await writeTasksAtomic(trimmed)
        return merged
      })
    },

    async deleteTask(taskId) {
      if (!taskId) return false
      return enqueue(async () => {
        const tasks = await readRawTasks()
        const next = tasks.filter((item) => item.taskId !== taskId)
        if (next.length === tasks.length) return false
        await writeTasksAtomic(next)
        return true
      })
    },

    async clearTasks() {
      return enqueue(async () => {
        await writeTasksAtomic([])
        return true
      })
    },
  }
}

function stripLargeFields(record = {}) {
  const clean = { ...record }
  delete clean.imageDataUrl
  delete clean.images
  delete clean.raw
  return clean
}

const defaultStore = createTaskStore(TASK_STORE_FILE)

export const listPersistedTasks = (options) => defaultStore.listTasks(options)
export const getPersistedTask = (taskId) => defaultStore.getTask(taskId)
export const upsertPersistedTask = (record) => defaultStore.upsertTask(record)
export const deletePersistedTask = (taskId) => defaultStore.deleteTask(taskId)
export const clearPersistedTasks = () => defaultStore.clearTasks()
