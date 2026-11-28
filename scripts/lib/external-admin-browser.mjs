import assert from 'node:assert/strict'

export async function exerciseAdmin(browser, url) {
  const page = await browser.newPage()
  page.setDefaultTimeout(10000)
  const requests = []
  const errors = []
  const status = []
  page.on('pageerror', error => errors.push(error.message))
  const detail = (entity, id) => ({
    id: Number(id || 1),
    userId: 1,
    title: entity + ' title',
    name: entity + ' name',
    body: 'details',
    email: 'user@example.test',
  })
  let release
  let started
  const slowStarted = new Promise(resolve => {
    started = resolve
  })
  const slow = new Promise(resolve => {
    release = resolve
  })
  try {
    await page.route('https://jsonplaceholder.typicode.com/**', async route => {
      const pathname = new URL(route.request().url()).pathname
      const [entity, id] = pathname.slice(1).split('/')
      requests.push(pathname)
      if (id === '7') {
        started()
        await slow
      }
      const code = id === '99999' ? 404 : 200
      status.push([pathname, code])
      await route
        .fulfill({
          status: code,
          contentType: 'application/json',
          body: JSON.stringify(id ? detail(entity, id) : [detail(entity)]),
        })
        .catch(() => {})
    })
    const visible = async (selector, text) => {
      const node = page.locator(selector).filter({ hasText: text }).first()
      await node.waitFor({ state: 'visible' })
      return node
    }
    const hash = value =>
      page.evaluate(next => {
        location.hash = next
      }, value)
    await page.goto(url)
    await visible('main h1', 'Dashboard')
    await page.locator('nav a[href="#/posts"]').click()
    await visible('main tbody', 'posts title')
    await page.locator('a.show-link').first().click()
    await visible('main .show-fields', 'details')
    await page.locator('a[href="#/posts"].show-header-link, .show-header a').first().click()
    await visible('main tbody', 'posts title')
    await page.locator('a.show-link').first().click()
    await visible('main .show-fields', 'posts title')
    await hash('#/posts/7')
    await Promise.race([
      slowStarted,
      page.waitForTimeout(8000).then(() => {
        throw Error('detail 7 did not start')
      }),
    ])
    await page.locator('nav a[href="#/users"]').click()
    await visible('main tbody', 'users name')
    release()
    await page.waitForLoadState('networkidle')
    assert.match(await page.locator('main').innerText(), /users name/)
    await hash('#/posts/99999')
    await visible('main .error', 'Failed to fetch posts with id 99999')
    await page.locator('nav a[href="#/"]').click()
    await visible('main h1', 'Dashboard')
    await page.locator('nav a[href="#/users"]').click()
    await visible('main tbody', 'users name')
    assert.deepEqual(requests, ['/posts', '/posts/1', '/posts/7', '/users', '/posts/99999'])
    assert.deepEqual(errors, [])
    return { requests, status, errors }
  } finally {
    release()
    await page.close()
  }
}
