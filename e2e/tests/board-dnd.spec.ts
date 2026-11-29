import type { Locator, Page, TestInfo } from '@playwright/test';
import { apiPost, expect, signUpAndLogin, test, uniqueEmail } from '../fixtures';

// T101: moving cards on a board (mouse, keyboard, "Move to..."), each persisted across a reload,
// and archiving / restoring a column with its cards.

interface Snapshot {
  columns: { id: string; name: string }[];
  cards: { id: string; title: string; columnId: string | null; position: string }[];
}

/** Signs a fresh user in, creates their workspace, then a default board through the UI. */
async function openNewBoard(page: Page, testInfo: TestInfo): Promise<string> {
  await signUpAndLogin(page, { email: uniqueEmail(testInfo), name: 'Board Tester' });
  const workspace = (await apiPost(page.request, '/workspaces', {
    name: `DnD ${testInfo.testId}`,
  })) as { slug: string };
  await page.goto(`/w/${workspace.slug}`);
  await page.getByRole('button', { name: 'Create board' }).click();
  const dialog = page.getByRole('dialog', { name: 'Create board' });
  await dialog.getByLabel('Board name').fill('Sprint board');
  await dialog.getByRole('button', { name: 'Create' }).click();
  await page.waitForURL(/\/b\/[0-9a-f-]+$/);
  await expect(column(page, 'To Do')).toBeVisible();
  return new URL(page.url()).pathname.split('/').pop()!;
}

/** A board column, by name (its section is labelled by its heading). */
const column = (page: Page, name: string): Locator =>
  page.getByRole('region', { name, exact: true });

/** The tile of the card titled exactly `title` inside `scope`. */
function tile(scope: Page | Locator, title: string): Locator {
  const page = 'page' in scope && typeof scope.page === 'function' ? scope.page() : (scope as Page);
  return scope.getByTestId(/^card-/).filter({ has: page.getByText(title, { exact: true }) });
}

/** Waits until a column shows exactly these card titles, top to bottom (mounted tiles only). */
const expectTitles = (page: Page, name: string, titles: string[]) =>
  expect(
    column(page, name)
      .getByTestId(/^card-/)
      .locator('p'),
  ).toHaveText(titles);

/** Adds cards to a column through its "Add card" composer. */
async function addCards(page: Page, columnName: string, titles: string[]): Promise<void> {
  const target = column(page, columnName);
  await target.getByRole('button', { name: 'Add card' }).click();
  const input = target.getByLabel('Card title');
  for (const title of titles) {
    await input.fill(title);
    await input.press('Enter');
    await expect(tile(target, title)).toBeVisible();
    await expect(input).toHaveValue('');
  }
  await input.press('Escape');
}

/** Resolves once the move request of the next card move has answered. */
const moveSettled = (page: Page) =>
  page.waitForResponse(
    (res) => /\/api\/v1\/cards\/[^/]+\/move$/.test(res.url()) && res.request().method() === 'POST',
  );

async function snapshot(page: Page, boardId: string): Promise<Snapshot> {
  const res = await page.request.get(`/api/v1/boards/${boardId}`);
  expect(res.ok()).toBe(true);
  return (await res.json()) as Snapshot;
}

test.describe('board drag and drop', () => {
  let boardId: string;

  test.beforeEach(async ({ page }, testInfo) => {
    boardId = await openNewBoard(page, testInfo);
    await addCards(page, 'To Do', ['Card 1', 'Card 2', 'Card 3', 'Card 4', 'Card 5']);
    await expectTitles(page, 'To Do', ['Card 1', 'Card 2', 'Card 3', 'Card 4', 'Card 5']);
  });

  test('mouse-drags a card from To Do to In Progress; it persists and opens no dialog', async ({
    page,
  }) => {
    const card = tile(column(page, 'To Do'), 'Card 2');
    const target = column(page, 'In Progress').getByRole('list');
    const from = (await card.boundingBox())!;
    const to = (await target.boundingBox())!;

    const settled = moveSettled(page);
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    // Past the 5px activation distance, then over the target column in steps.
    await page.mouse.move(from.x + from.width / 2 + 10, from.y + from.height / 2, { steps: 3 });
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 });
    await page.mouse.up();
    expect((await settled).ok()).toBe(true);

    await expect(tile(column(page, 'In Progress'), 'Card 2')).toBeVisible();
    // Releasing a drag does not also click the card open.
    await expect(page.getByRole('dialog')).toHaveCount(0);

    await page.reload();
    await expect(tile(column(page, 'In Progress'), 'Card 2')).toBeVisible();
    await expectTitles(page, 'To Do', ['Card 1', 'Card 3', 'Card 4', 'Card 5']);
  });

  test('moves a card to the next column with the keyboard (Tab, Space, ArrowRight, Space)', async ({
    page,
  }) => {
    // Tab from the column's last header control onto its first card.
    await column(page, 'To Do').getByRole('button', { name: 'Actions for column To Do' }).focus();
    await page.keyboard.press('Tab');
    const card = tile(column(page, 'To Do'), 'Card 1');
    await expect(card).toBeFocused();

    const settled = moveSettled(page);
    await page.keyboard.press('Space');
    await expect(page.getByText('Picked up card Card 1.')).toBeAttached();
    await page.keyboard.press('ArrowRight');
    await expect(page.getByText('Card Card 1 is over column In Progress.')).toBeAttached();
    await page.keyboard.press('Space');
    expect((await settled).ok()).toBe(true);

    const moved = tile(column(page, 'In Progress'), 'Card 1');
    await expect(moved).toBeVisible();
    // Focus follows the card into its new column.
    await expect(moved).toBeFocused();

    await page.reload();
    await expect(tile(column(page, 'In Progress'), 'Card 1')).toBeVisible();
    await expectTitles(page, 'To Do', ['Card 2', 'Card 3', 'Card 4', 'Card 5']);
  });

  test('moves a card with the "Move to..." dialog', async ({ page }) => {
    const card = tile(column(page, 'To Do'), 'Card 3');
    await card.hover();
    await page.getByRole('button', { name: 'Actions for card Card 3' }).click();
    await page.getByRole('menuitem', { name: 'Move to...' }).click();
    const dialog = page.getByRole('dialog', { name: 'Move card Card 3' });
    await dialog.getByLabel('Column').selectOption({ label: 'Done' });
    await dialog.getByLabel('Position').selectOption({ label: 'Top of column' });

    const settled = moveSettled(page);
    await dialog.getByRole('button', { name: 'Move' }).click();
    expect((await settled).ok()).toBe(true);
    await expect(dialog).toBeHidden();
    await expect(tile(column(page, 'Done'), 'Card 3')).toBeFocused();

    await page.reload();
    await expectTitles(page, 'Done', ['Card 3']);
    await expectTitles(page, 'To Do', ['Card 1', 'Card 2', 'Card 4', 'Card 5']);
  });

  test('archives a column and restores it with its cards', async ({ page }) => {
    await column(page, 'To Do').getByRole('button', { name: 'Actions for column To Do' }).click();
    await page.getByRole('menuitem', { name: 'Archive' }).click();
    const confirm = page.getByRole('alertdialog', { name: 'Archive column To Do?' });
    await confirm.getByRole('button', { name: 'Archive' }).click();
    await expect(column(page, 'To Do')).toHaveCount(0);
    await expect(tile(page, 'Card 1')).toHaveCount(0);

    await page.getByRole('button', { name: 'Archived items' }).click();
    await page.getByRole('button', { name: 'Restore column To Do' }).click();
    await page.keyboard.press('Escape');

    await expect(column(page, 'To Do')).toBeVisible();
    await expectTitles(page, 'To Do', ['Card 1', 'Card 2', 'Card 3', 'Card 4', 'Card 5']);
    await page.reload();
    await expectTitles(page, 'To Do', ['Card 1', 'Card 2', 'Card 3', 'Card 4', 'Card 5']);
  });

  test('moves a card with the keyboard in a long, scrolled column', async ({ page }) => {
    const { columns } = await snapshot(page, boardId);
    const todo = columns.find((c) => c.name === 'To Do')!;
    for (let i = 6; i <= 30; i++) {
      await apiPost(page.request, `/columns/${todo.id}/cards`, { title: `Card ${i}` });
    }
    await page.reload();
    const list = column(page, 'To Do').getByRole('list');
    await expect(tile(list, 'Card 1')).toBeVisible();
    // Only a window of the 30 cards is mounted; scroll to the bottom of the column.
    await expect(tile(list, 'Card 29')).toHaveCount(0);
    await list.evaluate((el) => el.scrollTo({ top: el.scrollHeight }));
    await expect(tile(list, 'Card 29')).toBeVisible();
    await expect(tile(list, 'Card 1')).toHaveCount(0);

    // Tab onto "Card 29" from the control just before it (the previous card's menu button).
    await list.getByRole('button', { name: 'Actions for card Card 28' }).focus();
    await page.keyboard.press('Tab');
    await expect(tile(list, 'Card 29')).toBeFocused();

    const settled = moveSettled(page);
    await page.keyboard.press('Space');
    await expect(page.getByText('Picked up card Card 29.')).toBeAttached();
    await page.keyboard.press('ArrowUp');
    await expect(page.getByText('Card Card 29 is over card Card 28 in To Do.')).toBeAttached();
    await page.keyboard.press('Space');
    expect((await settled).ok()).toBe(true);
    await expect(tile(list, 'Card 29')).toBeFocused();

    await page.reload();
    const after = await snapshot(page, boardId);
    const order = after.cards
      .filter((c) => c.columnId === todo.id)
      .sort((a, b) => (a.position < b.position ? -1 : a.position > b.position ? 1 : 0))
      .map((c) => c.title);
    expect(order.slice(-3)).toEqual(['Card 29', 'Card 28', 'Card 30']);
    expect(order).toHaveLength(30);
  });
});
