import { once } from 'node:events'
import fs from 'node:fs'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { snapshot } from '../src/core.js'
import { createApp, isLoopbackHost, serveViewer, viewerOrigin } from '../src/viewer.js'

let dir: string
let app: ReturnType<typeof createApp>['app']

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pentimento-viewer-'))
  const p = path.join(dir, 'My Plan.md')
  fs.writeFileSync(p, '---\nArchetype: brainstorm\n---\n# My Plan\n\n## Ideas\n\nfirst version of the idea\n')
  snapshot(p, { summary: 'first draft', author: 'test' })
  fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace('first version', 'second version'))
  snapshot(p, { summary: 'revised', author: 'test' })
  ;({ app } = createApp(dir))
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

describe('viewer', () => {
  it('refuses to bind all interfaces, including via an empty host', () => {
    // eslint-disable-next-line gesso/no-public-bind -- the addresses the viewer has to refuse
    for (const host of ['', '  ', '0.0.0.0', '::', '*']) {
      expect(() => serveViewer(dir, { host, port: 0 })).toThrow(/all interfaces/)
    }
  })

  it('requires capabilities for non-loopback binds and formats IPv6 origins', () => {
    expect(isLoopbackHost('127.0.0.2')).toBe(true)
    expect(isLoopbackHost('::1')).toBe(true)
    expect(isLoopbackHost('100.64.0.2')).toBe(false)
    expect(viewerOrigin('::1', 4820)).toBe('http://[::1]:4820')
    expect(() => serveViewer(dir, { host: '100.64.0.2', port: 4820 }))
      .toThrow('non-loopback viewers require an ephemeral write capability')
  })

  it('lets the writable viewer stop its root server', async () => {
    const onShutdown = vi.fn()
    const stoppable = createApp(dir, { onShutdown }).app
    expect(await (await stoppable.request('/')).text()).toContain('data-stop-viewer')
    expect(await (await stoppable.request('/doc/My%20Plan.md')).text()).toContain('data-stop-viewer')
    const response = await stoppable.request('/api/shutdown', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    })
    expect(response.status).toBe(202)
    expect(onShutdown).toHaveBeenCalledOnce()
  })

  it('flushes the shutdown response, closes SSE, and leaves peer servers running', async () => {
    const server = serveViewer(dir, { host: '127.0.0.1', port: 0 })
    const peer = serveViewer(dir, { host: '127.0.0.1', port: 0 })
    const waitForPort = async (target: typeof server): Promise<number> => {
      if (!target.listening) await once(target, 'listening')
      return (target.address() as AddressInfo).port
    }
    const serverPort = await waitForPort(server)
    const peerPort = await waitForPort(peer)
    const stop = async (target: typeof server, port: number): Promise<void> => {
      if (!target.listening) return
      const closed = once(target, 'close')
      await fetch(`http://127.0.0.1:${port}/api/shutdown`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      })
      await closed
    }
    try {
      const sse = await fetch(`http://127.0.0.1:${serverPort}/__events`)
      expect(sse.status).toBe(200)
      const closed = once(server, 'close')
      const response = await fetch(`http://127.0.0.1:${serverPort}/api/shutdown`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
      })
      expect(response.status).toBe(202)
      expect(await response.json()).toEqual({ stopping: true })
      await closed
      expect(peer.listening).toBe(true)
      expect((await fetch(`http://127.0.0.1:${peerPort}/`)).status).toBe(200)
    } finally {
      await stop(server, serverPort)
      await stop(peer, peerPort)
    }
  })

  it('lists documents on the index with kind and revision', async () => {
    const res = await app.request('/')
    const html = await res.text()
    expect(res.status).toBe(200)
    expect(html).toContain('My Plan')
    expect(html).toContain('<span class="kind">Brainstorm</span>')
    expect(html).toContain('r002')
    expect(html).toContain('/doc/My%20Plan.md')
    expect(html).toContain('<ul class="doclist">')
    expect(html).toContain('data-scheme-toggle')
    expect(html).toContain(`<span>${path.basename(dir)}</span>`)
    expect(html).not.toContain(dir)
    expect(html).toContain('window.__pSyncChrome')
    expect(html).toMatch(/script-src 'sha256-[A-Za-z0-9+/=]+'/)
    expect(html).not.toMatch(/script-src[^;]*'unsafe-inline'/)
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
  })

  it('gives an empty workspace a private, actionable first step', async () => {
    const empty = path.join(dir, 'empty-workspace')
    fs.mkdirSync(empty)
    const emptyApp = createApp(empty).app
    const html = await (await emptyApp.request('/')).text()
    expect(html).toContain('Nothing here yet')
    expect(html).toContain('pentimento snapshot Song.md')
    expect(html).toContain('<span>empty-workspace</span>')
    expect(html).not.toContain(empty)
  })

  it('serves the rendered document with the viewer bar and SSE', async () => {
    const res = await app.request('/doc/My%20Plan.md')
    const html = await res.text()
    expect(res.status).toBe(200)
    expect(html).toContain('<title>My Plan</title>')
    expect(html).toContain('second version')
    expect(html).toContain('class="vbar"')
    expect(html).toContain('id="vscrub"')
    expect(html).toContain('data-traces-toggle')
    expect(html).toContain('id="vapprove"')
    expect(html).toContain('aria-controls="vc-drawer"')
    expect(html).toContain("drawer.setAttribute('role', 'dialog')")
    expect(html).toContain("action('New comment'")
    expect(html).toContain("e.key === 'Escape' && !drawer.hidden")
    expect(html).toContain('new ResizeObserver(syncBarHeight)')
    expect(html).not.toContain('💬')
    expect(html).toContain('.vc-add[hidden] { display: none; }')
    expect(html).toContain("EventSource('/__events')")
    expect(html).toContain('What changed since r001')
    expect(html).toMatch(/script-src 'sha256-[A-Za-z0-9+/=]+'/)
    expect(html).not.toMatch(/script-src[^;]*'unsafe-inline'/)
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
  })

  it('carries draft state through the index, document bar, and diff target', async () => {
    const file = path.join(dir, 'My Plan.md')
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('second version', 'unsaved draft'))
    const index = await (await app.request('/')).text()
    expect(index).toContain('Draft after r002')
    const html = await (await app.request('/doc/My%20Plan.md')).text()
    expect(html).toContain('<span class="rev-label">Draft after r002</span>')
    expect(html).toContain('Unsaved changes since r002')
    // the scrubber ends on the unsaved draft
    expect(html).toContain('"stops":[{"id":"r001"')
    expect(html).toContain('{"id":"canonical","label":"now","note":"unsaved"}')
    const historical = await (await app.request('/doc/My%20Plan.md?rev=r001')).text()
    expect(historical).toContain('<span class="rev-label">r001</span>')
    expect(historical).toContain('value="0" aria-label="Revision"')
  })

  it('serves an old revision via ?rev=', async () => {
    const res = await app.request('/doc/My%20Plan.md?rev=r001')
    const html = await res.text()
    expect(html).toContain('first version')
    expect(html).not.toContain('second version')
    expect(html).toContain('<span class="rev-label">r001</span>')
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
  })

  it('serves diff pages between revisions', async () => {
    const res = await app.request('/diff/My%20Plan.md?a=r001&b=r002')
    const html = await res.text()
    expect(res.status).toBe(200)
    expect(html).toContain('<del>first</del>')
    expect(html).toContain('<ins>second</ins>')
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'")
  })

  it('blocks path traversal', async () => {
    fs.writeFileSync(path.join(os.tmpdir(), 'pentimento-outside.md'), '# outside\n')
    const res = await app.request('/doc/..%2Fpentimento-outside.md')
    expect(res.status).toBe(404)
  })

  it('handles malformed URL encoding and markdown-shaped directories as not found', async () => {
    fs.mkdirSync(path.join(dir, 'Folder.md'))
    expect((await app.request('/doc/%E0%A4%A')).status).toBe(404)
    expect((await app.request('/diff/%E0%A4%A?a=r001&b=r002')).status).toBe(404)
    expect((await app.request('/doc/Folder.md')).status).toBe(404)
  })

  it('blocks traversal through revision and diff query parameters', async () => {
    const outside = path.join(path.dirname(dir), `pentimento-secret-${path.basename(dir)}.md`)
    fs.writeFileSync(outside, '# secret\n')
    try {
      const rev = encodeURIComponent(`../../../${path.basename(outside, '.md')}`)
      expect((await app.request(`/doc/My%20Plan.md?rev=${rev}`)).status).toBe(404)
      expect((await app.request(`/diff/My%20Plan.md?a=${rev}&b=r002`)).status).toBe(404)
    } finally {
      fs.rmSync(outside, { force: true })
    }
  })

  it('does not serve markdown symlinks that escape the viewer root', async () => {
    const outside = path.join(path.dirname(dir), `pentimento-linked-${path.basename(dir)}.md`)
    fs.writeFileSync(outside, '# linked secret\n')
    try {
      fs.symlinkSync(outside, path.join(dir, 'Linked.md'))
      expect((await app.request('/doc/Linked.md')).status).toBe(404)
      expect(await (await app.request('/')).text()).not.toContain('linked secret')
    } finally {
      fs.rmSync(outside, { force: true })
    }
  })

  it('404s unknown documents', async () => {
    const res = await app.request('/doc/Nope.md')
    expect(res.status).toBe(404)
  })
})
