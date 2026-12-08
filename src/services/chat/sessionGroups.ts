import { translate } from '../../i18n/index.js'
import { monthKey } from '../../utils/format.js'
import type { SessionSummary } from './types.js'

const DAY = 86_400_000

const startOfDay = (time: number) => new Date(time).setHours(0, 0, 0, 0)

/** 分组：今天 / 昨天 / 7 天内 / 30 天内 / 按月 */
export const groupSessions = (sessions: SessionSummary[], now: number, t = translate) => {
  const groups: { key: string; label: string; sessions: SessionSummary[] }[] = []
  for (const session of sessions) {
    const diff = Math.floor((now - startOfDay(session.updatedAt)) / DAY)
    const key =
      diff <= 0
        ? 'sessionHistoryTimelineLabelToday'
        : diff <= 1
          ? 'sessionHistoryTimelineLabelYesterday'
          : diff < 7
            ? 'sessionHistoryTimelineLabel7days'
            : diff < 30
              ? 'sessionHistoryTimelineLabel30days'
              : null
    const groupKey = key ?? monthKey(session.updatedAt) ?? ''
    const last = groups.at(-1)
    if (last?.key === groupKey) {
      last.sessions.push(session)
    } else {
      groups.push({ key: groupKey, label: key ? t(key) : groupKey, sessions: [session] })
    }
  }
  return groups
}

export type SessionGroup = { key: string; label: string; sessions: SessionSummary[] }

/**
 * 侧边栏分批渲染裁剪：只截取前 limit 条会话并保留原始分组结构，同时返回剩余未挂载条数。
 * 几百条历史会话不再一次全塞进 DOM，切会话和拉抽屉流畅得多。
 */
export const sliceSessionGroups = (
  groups: readonly SessionGroup[],
  limit: number
): { groups: SessionGroup[]; remaining: number } => {
  if (limit <= 0) {
    const total = groups.reduce((sum, g) => sum + g.sessions.length, 0)
    return { groups: [], remaining: total }
  }
  const visible: SessionGroup[] = []
  let budget = limit
  let remaining = 0
  for (const group of groups) {
    if (budget <= 0) {
      remaining += group.sessions.length
      continue
    }
    if (group.sessions.length <= budget) {
      visible.push(group)
      budget -= group.sessions.length
    } else {
      visible.push({
        key: group.key,
        label: group.label,
        sessions: group.sessions.slice(0, budget),
      })
      remaining += group.sessions.length - budget
      budget = 0
    }
  }
  return { groups: visible, remaining }
}
