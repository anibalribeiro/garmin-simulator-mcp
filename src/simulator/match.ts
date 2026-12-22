/** How titles are compared: without case, "&" shortcuts, a closing colon, or the difference between "-" and " ". */
export const normalTitle = (title: string) => title.replace(/&/g, "").replace(/[-\s]+/g, " ").replace(/[:\s]+$/, "").trim().toLowerCase();

/** The items a title can mean: those with exactly that title, otherwise those containing it. */
export function matchTitle<T>(items: T[], title: string, titleOf: (item: T) => string): T[] {
  const wanted = normalTitle(title);
  const exact = items.filter((item) => normalTitle(titleOf(item)) === wanted);
  return exact.length ? exact : items.filter((item) => normalTitle(titleOf(item)).includes(wanted));
}
