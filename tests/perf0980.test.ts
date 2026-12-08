import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, it } from 'node:test'
import {
  isSearchIndexCacheLoaded,
  releaseSearchIndexCache,
} from '../src/services/chat/searchIndex.js'
import { sliceSessionGroups, type SessionGroup } from '../src/services/chat/sessionGroups.js'
import type { SessionSummary } from '../src/services/chat/types.js'

const makeSummary = (id: string, updatedAt: number): SessionSummary => ({
  id,
  title: `会话 ${id}`,
  createdAt: updatedAt,
  updatedAt,
})

describe('0.9.80 全局卡顿与实时渲染数量治理验证', () => {
  afterEach(() => {
    releaseSearchIndexCache()
  })

  it('搜索索引缓存初始未加载且支持主动释放归还内存', () => {
    releaseSearchIndexCache()
    assert.equal(isSearchIndexCacheLoaded(), false)
  })

  it('sliceSessionGroups 正确按批次裁剪会话分组并统计剩余条数', () => {
    const groups: SessionGroup[] = [
      {
        key: 'pinned',
        label: '置顶',
        sessions: [makeSummary('p1', 100), makeSummary('p2', 99)],
      },
      {
        key: 'today',
        label: '今天',
        sessions: Array.from({ length: 10 }, (_, idx) => makeSummary(`t${idx}`, 90 - idx)),
      },
      {
        key: 'older',
        label: '更早',
        sessions: Array.from({ length: 8 }, (_, idx) => makeSummary(`o${idx}`, 50 - idx)),
      },
    ]

    const first = sliceSessionGroups(groups, 5)
    assert.equal(first.remaining, 15)
    assert.equal(first.groups.length, 2)
    assert.equal(first.groups[0].sessions.length, 2)
    assert.equal(first.groups[1].sessions.length, 3)

    const all = sliceSessionGroups(groups, 50)
    assert.equal(all.remaining, 0)
    assert.equal(all.groups.length, 3)
  })

  it('源码架构守卫：消除开机全库读盘、Sider memo 击穿、串行 stat 与多余实时模糊层', () => {
    const root = resolve(process.cwd())

    // 1. App.tsx 开机不再无条件把全库搜索索引读进内存
    const appTsx = readFileSync(resolve(root, 'src/app/App.tsx'), 'utf8')
    assert.ok(!appTsx.includes('warmSearchIndex'), 'App.tsx 不应在开机时无条件预热全库搜索索引')

    // 2. searchIndex.ts 的 writeSession 不得在未加载缓存时调用 readCache()
    const searchIndexTs = readFileSync(resolve(root, 'src/services/chat/searchIndex.ts'), 'utf8')
    const writeSection = searchIndexTs.slice(
      searchIndexTs.indexOf('const writeSession'),
      searchIndexTs.indexOf('export const scheduleSessionIndex')
    )
    assert.ok(!writeSection.includes('readCache('), '新会话写入单条索引时绝不能反向触发全库读盘')

    // 3. Sider.tsx 不再用内联箭头函数击穿 React.memo(SessionItem)
    const siderTsx = readFileSync(resolve(root, 'src/components/sider/Sider.tsx'), 'utf8')
    assert.ok(!siderTsx.includes('onDelete={() => setDeleting(session)}'), 'Sider.tsx 必须传稳定 onDelete 回调')

    // 4. nativeDb.ts reconcileMissingFromIdb 使用一次 listSessionFiles 判重并记录 reconciledFromIdb
    const nativeDbTs = readFileSync(resolve(root, 'src/services/chat/nativeDb.ts'), 'utf8')
    assert.ok(nativeDbTs.includes('reconciledFromIdb'), 'nativeDb.ts 应对账完成后持久化标记避免每次冷启重扫')

    // 5. MessageList 首屏渲染窗口保持收窄（<= 24 条）
    const messageListTsx = readFileSync(resolve(root, 'src/components/messages/MessageList.tsx'), 'utf8')
    const pageMatch = /const RENDER_PAGE = (\d+)/.exec(messageListTsx)
    assert.ok(pageMatch && Number(pageMatch[1]) <= 24, 'MessageList RENDER_PAGE 应保持在 24 条以内')

    // 6. 非核心小胶囊已移除多余 backdrop-filter，保留气泡本身毛玻璃
    const userMsgCss = readFileSync(resolve(root, 'src/components/messages/UserMessage.module.css'), 'utf8')
    assert.ok(!/backdrop-filter\s*:/.test(userMsgCss), '用户消息操作胶囊不应额外开 backdrop-filter 合成层')
    const sessionViewCss = readFileSync(resolve(root, 'src/components/session/SessionView.module.css'), 'utf8')
    assert.ok(!/backdrop-filter\s*:/.test(sessionViewCss), '底部免责小字条不应额外开 backdrop-filter 合成层')
  })
})
