import { expect } from '@playwright/test'

export const pages = ['/', '/measurements/', '/docs/']

/** Ride through the request, slow two things down, scrub the incident, compare the percentiles, find the way to the installation. */
export async function task(page) {
  const story = page.locator('[data-story]')
  await expect(story).toHaveAttribute('data-mode', 'live', { timeout: 20000 })
  const ride = (stage) => page.evaluate((k) => { document.documentElement.style.scrollBehavior = 'auto'; const e = document.querySelector('[data-story]'); scrollTo(0, e.offsetTop + (k / 8) * (e.offsetHeight - innerHeight)) }, stage)
  const clock = story.locator('.clock')
  await ride(3)
  await expect(clock.locator('span').first()).toHaveText('inventory, pick warehouse')
  await ride(5)
  await expect(clock.locator('span').first()).toHaveText('payment, authorize card')
  await expect(clock.locator('b')).toContainText(' s')
  await ride(7)
  await expect(story.locator('.names-3d .hot')).toHaveText('payment authorize card')

  const slow = page.locator('#slow')
  await slow.scrollIntoViewIfNeeded()
  const said = slow.getByRole('status')
  await expect(said).toContainText('Only payment is the reason')
  await slow.getByRole('radio', { name: /pick warehouse/ }).check()
  await expect(said).toContainText('Only inventory is the reason')
  await slow.getByRole('radio', { name: /check session/ }).check()
  await expect(said).toContainText('gateway is the reason')
  await slow.getByRole('slider').focus()
  await page.keyboard.press('Home')
  await expect(said).toContainText('Nothing stands out')

  const incident = page.locator('#incident')
  await incident.locator('.replay-body').scrollIntoViewIfNeeded()
  // It starts by itself when it comes into view.
  await incident.getByRole('button', { name: 'Pause' }).click()
  const time = incident.getByRole('slider')
  await time.focus()
  await page.keyboard.press('Home')
  await expect(incident.locator('h3').first()).toHaveText('Normal')
  await expect(incident.locator('.replay-why')).toHaveAttribute('data-on', 'false')
  await incident.getByRole('button', { name: 'Play' }).click()
  await expect(incident.locator('h3').first()).toHaveText('The alert fires', { timeout: 20000 })
  await expect(incident.getByRole('row', { name: /^payment/ })).toContainText('97.4%')
  await incident.getByRole('button', { name: 'Pause' }).click()
  await time.focus()
  await page.keyboard.press('End')
  await expect(incident.locator('h3').first()).toHaveText('It is over')

  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Measurements' }).click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Measurements')
  const all = page.locator('.average [data-hot] .num'), before = await all.textContent()
  await page.locator('.average select').selectOption('3')
  await expect(all).not.toHaveText(before)
  await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Install' }).click()
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Install')
}
