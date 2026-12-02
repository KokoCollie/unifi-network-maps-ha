export function resolveNodeId(event: MouseEvent | PointerEvent): string | null {
  for (const item of event.composedPath()) {
    if (!(item instanceof Element)) continue;
    const node = item.closest("[data-node-id]");
    if (node && !node.classList.contains("node--filtered"))
      return node.getAttribute("data-node-id")?.trim() ?? null;
  }
  return null;
}

export function inferNodeName(target: Element | null): string | null {
  if (!target) {
    return null;
  }
  const resolvers = [
    resolveFromDataNodeId,
    resolveFromAriaLabel,
    resolveFromText,
    resolveFromGroupTitle,
    resolveFromGroupText,
    resolveFromElementId,
  ];
  for (const resolver of resolvers) {
    const value = resolver(target);
    if (value) {
      return value;
    }
  }
  return null;
}

export function findNodeElement(svg: SVGElement, nodeName: string): Element | null {
  return (
    findByDataNodeId(svg, nodeName) ??
    findByAriaLabel(svg, nodeName) ??
    findByTextContent(svg, nodeName) ??
    findByTitleElement(svg, nodeName)
  );
}

export function highlightSelectedNode(svg: SVGElement, selectedNode?: string): void {
  clearNodeSelection(svg);
  if (!selectedNode) {
    return;
  }
  const element = findNodeElement(svg, selectedNode);
  if (element) {
    markNodeSelected(element);
  }
}

export function clearNodeSelection(svg: SVGElement): void {
  svg.querySelectorAll("[data-selected]").forEach((el) => {
    el.removeAttribute("data-selected");
  });
  svg.querySelectorAll(".node--selected").forEach((el) => {
    el.classList.remove("node--selected");
  });
}

export function markNodeSelected(element: Element): void {
  if (element.tagName.toLowerCase() === "g") {
    element.setAttribute("data-selected", "true");
  } else {
    element.classList.add("node--selected");
  }
}

export function removeSvgTitles(svg: SVGElement): void {
  // Remove <title> elements to prevent native browser tooltips
  // (we show custom tooltips instead)
  svg.querySelectorAll("title").forEach((el) => el.remove());
}

export function findByDataNodeId(svg: SVGElement, nodeName: string): Element | null {
  const el = svg.querySelector(`[data-node-id="${CSS.escape(nodeName)}"]`);
  return el ? (el.closest("g") ?? el) : null;
}

function findByAriaLabel(svg: SVGElement, nodeName: string): Element | null {
  const el = svg.querySelector(`[aria-label="${CSS.escape(nodeName)}"]`);
  return el ? (el.closest("g") ?? el) : null;
}

function findByTextContent(svg: SVGElement, nodeName: string): Element | null {
  for (const textEl of svg.querySelectorAll("text")) {
    if (textEl.textContent?.trim() === nodeName) {
      return textEl.closest("g") ?? textEl;
    }
  }
  return null;
}

function findByTitleElement(svg: SVGElement, nodeName: string): Element | null {
  for (const titleEl of svg.querySelectorAll("title")) {
    if (titleEl.textContent?.trim() === nodeName) {
      return titleEl.closest("g");
    }
  }
  return null;
}

function resolveFromDataNodeId(target: Element): string | null {
  const node = target.closest("[data-node-id]") as Element | null;
  return node?.getAttribute("data-node-id")?.trim() ?? null;
}

function resolveFromAriaLabel(target: Element): string | null {
  const labelled = target.closest("[aria-label]") as Element | null;
  return labelled?.getAttribute("aria-label")?.trim() ?? null;
}

function resolveFromText(target: Element): string | null {
  const textNode = target.closest("text");
  return textNode?.textContent?.trim() ?? null;
}

function resolveFromGroupTitle(target: Element): string | null {
  const group = target.closest("g");
  const title = group?.querySelector("title");
  return title?.textContent?.trim() ?? null;
}

function resolveFromGroupText(target: Element): string | null {
  const group = target.closest("g");
  const groupText = group?.querySelector("text");
  return groupText?.textContent?.trim() ?? null;
}

function resolveFromElementId(target: Element): string | null {
  const idHolder = target.closest("[id]") as Element | null;
  return idHolder?.getAttribute("id")?.trim() ?? null;
}
