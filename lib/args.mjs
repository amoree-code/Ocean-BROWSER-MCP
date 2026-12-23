// Argument shapes agents get wrong and that have exactly one meaning. A missing pageId is never
// filled in: the selected tab is shared by every session, so a guess could act on the wrong page.
const listOf = (value) => (typeof value === 'string' ? [value] : value);

export function normalizeArgs(tool, args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return args;
  const next = { ...args };
  if (typeof next.pageId === 'string' && /^\d+$/.test(next.pageId)) next.pageId = Number(next.pageId);
  if (tool === 'wait_for') next.text = listOf(next.text);
  if (tool === 'upload_file') {
    if (next.filePaths === undefined && typeof next.filePath === 'string') {
      next.filePaths = next.filePath;
      delete next.filePath;
    }
    next.filePaths = listOf(next.filePaths);
  }
  if (tool === 'get_network_request' && next.reqid === undefined && next.reqId !== undefined) {
    next.reqid = next.reqId;
    delete next.reqId;
  }
  return next;
}
