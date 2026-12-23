// Shortens the tool list a client loads: every tool keeps its name, arguments, types and limits;
// only wording that repeats the argument's name, or upstream's long explanations, gets shorter.
const NO_LIMIT = Number.MAX_SAFE_INTEGER;

// Upstream's generic sentences, replaced only where they appear word for word: a tool that says
// more about its uid or pageId (upload_file, take_screenshot, close_page) keeps its own text.
const GENERIC = new Map([
  ['Targets a specific page by ID.', undefined], // the name says it
  ['The uid of an element on the page from the page content snapshot', 'Element uid from the snapshot.'],
  ['Whether to include a snapshot in the response. Default is false.', 'Attach a snapshot after the action.'],
]);

const TOOLS = {
  get_css_styles: {
    description: 'Get the CSS rules matched by an element, with inheritance and overridden declarations. Prefer this to evaluate_script with getComputedStyle when you need to know where a style comes from.',
  },
  evaluate_script: {
    description: 'Run JavaScript in the page and return its result, which must be JSON-serializable.',
    args: {
      function: 'Source to run, e.g. `() => document.title`, `async () => await fetch("/x")`, or with args `(el) => el.innerText`. Give this or sourcePath, not both.',
      sourcePath: 'Local JavaScript file to run instead of `function`.',
      format: '"function" (default) supports args; "script" is classic JavaScript without args. No ES modules.',
      args: 'Element uids passed to the function.',
      filePath: 'Save the output to this file instead of returning it.',
      dialogAction: 'For dialogs the script opens: "accept" (default), "dismiss", or the text to answer a prompt.',
      waitForStableDom: 'Default true. Pass false when the script only reads.',
    },
  },
  emulate: {
    description: 'Emulate features on the page. Each call replaces every earlier setting except extraHttpHeaders, so pass all you want together; an omitted one is reset.',
    args: {
      networkConditions: undefined,
      cpuThrottlingRate: 'CPU slowdown factor; 1 is none.',
      geolocation: '`<latitude>,<longitude>`',
      userAgent: undefined,
      colorScheme: undefined,
      forcedColors: undefined,
      prefersContrast: undefined,
      prefersReducedMotion: undefined,
      viewport: "'<width>x<height>x<devicePixelRatio>[,mobile][,touch][,landscape]'",
      extraHttpHeaders: 'JSON object string of headers for every request of the page; kept across navigations until you pass an empty string.',
    },
  },
  take_snapshot: {
    description: 'Text snapshot of the page from the accessibility tree; each element has a uid for the other tools. Use the latest one, and prefer it to a screenshot. Links on the page\'s own site show only their path.',
    args: { verbose: 'Include the full accessibility tree.', filePath: 'Save to this file instead of returning it.' },
  },
  navigate_page: {
    args: {
      type: undefined,
      url: 'Only for type=url.',
      ignoreCache: 'For reload.',
      handleBeforeUnload: 'Answer to a beforeunload dialog; default accept.',
      initScript: 'JavaScript to run before any page script on the next navigation.',
      timeout: 'Milliseconds; 0 is the default.',
    },
  },
};

const isObject = (value) => value && typeof value === 'object' && !Array.isArray(value);

function describe(schema, text) {
  const { description: _, ...rest } = schema;
  return text === undefined ? rest : { ...rest, description: text };
}

function compactProperty(name, schema, args) {
  if (!isObject(schema)) return schema;
  let next = { ...schema };
  if (next.minimum === -NO_LIMIT) delete next.minimum;
  if (next.maximum === NO_LIMIT) delete next.maximum;
  if (Object.hasOwn(args, name)) next = describe(next, args[name]);
  else if (GENERIC.has(next.description)) next = describe(next, GENERIC.get(next.description));
  // A list whose own description covers its items says it once.
  if (isObject(next.items) && next.items.type === 'string') next.items = describe(next.items, undefined);
  return next;
}

export function compactTool(tool) {
  const { description = tool.description, args = {} } = TOOLS[tool.name] ?? {};
  const next = { ...tool, description };
  if (isObject(tool.inputSchema)) {
    const { $schema: _, ...schema } = tool.inputSchema;
    if (isObject(schema.properties))
      schema.properties = Object.fromEntries(
        Object.entries(schema.properties).map(([name, each]) => [name, compactProperty(name, each, args)]),
      );
    next.inputSchema = schema;
  }
  return next;
}
