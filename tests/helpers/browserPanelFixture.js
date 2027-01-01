// Stand-ins for Studio modules when exercising browserPanel in Node.
export const state = { browserEngine: 'frame' };
export const noop = () => {};
export {
  noop as announceAlert, noop as authHeaders, noop as buildWorkspacePreviewUrl,
  noop as isHtmlOrSvgPath, noop as startsWithSvgDocument, noop as getActiveOpenDocument,
  noop as closeAllPopovers, noop as closeStudioTab, noop as isStudioTabVisible,
  noop as openStudio, noop as positionPopover, noop as setStudioTabDynamicTitle
};
export const apiUrl = path => path;
export const toClientWorkspaceRelativePath = path => path;

export function element() {
  const listeners = new Map();
  const attributes = new Map();
  return {
    style: {}, dataset: {}, value: '',
    classList: { add: noop, remove: noop, toggle: noop },
    appendChild: noop, focus: noop,
    addEventListener: (event, listener) => listeners.set(event, listener),
    click: () => listeners.get('click')(),
    setAttribute: (name, value) => attributes.set(name, value),
    getAttribute: name => attributes.get(name) ?? null
  };
}

export const dom = new Proxy({}, {
  get(target, key) { return target[key] ??= element(); }
});
