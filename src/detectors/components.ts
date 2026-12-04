import { relative, basename, extname } from "node:path";
import { readFileSafe } from "../scanner.js";
import { loadTypeScript } from "../ast/loader.js";
import { extractReactComponentsAST } from "../ast/extract-components.js";
import { extractFlutterWidgets } from "../ast/extract-dart.js";
import { extractSwiftUIViews } from "../ast/extract-swift.js";
import { extractComposeComponents } from "../ast/extract-android.js";
import type { ComponentInfo, ProjectInfo, CodesightConfig } from "../types.js";

// shadcn/ui + radix primitives to filter out
const UI_PRIMITIVES = new Set([
  "accordion",
  "alert",
  "alert-dialog",
  "aspect-ratio",
  "avatar",
  "badge",
  "breadcrumb",
  "button",
  "calendar",
  "card",
  "carousel",
  "chart",
  "checkbox",
  "collapsible",
  "command",
  "context-menu",
  "data-table",
  "date-picker",
  "dialog",
  "drawer",
  "dropdown-menu",
  "form",
  "hover-card",
  "input",
  "input-otp",
  "label",
  "menubar",
  "navigation-menu",
  "pagination",
  "popover",
  "progress",
  "radio-group",
  "resizable",
  "scroll-area",
  "select",
  "separator",
  "sheet",
  "sidebar",
  "skeleton",
  "slider",
  "sonner",
  "switch",
  "table",
  "tabs",
  "textarea",
  "toast",
  "toaster",
  "toggle",
  "toggle-group",
  "tooltip",
]);

function isUIPrimitive(filePath: string): boolean {
  const name = basename(filePath, extname(filePath)).toLowerCase();
  return (
    UI_PRIMITIVES.has(name) ||
    filePath.includes("/ui/") ||
    filePath.includes("/components/ui/") ||
    filePath.includes("@radix-ui") ||
    filePath.includes("@shadcn")
  );
}

export async function detectComponents(
  files: string[],
  project: ProjectInfo,
  // Reserved for symmetry with the other detectors. No native (rust/go/python)
  // component extraction exists today — component frameworks are JS/Dart/Swift/Kotlin.
  _config?: CodesightConfig
): Promise<ComponentInfo[]> {
  switch (project.componentFramework) {
    case "react":
      return detectReactComponents(files, project);
    case "vue":
      return detectVueComponents(files, project);
    case "svelte":
      return detectSvelteComponents(files, project);
    case "flutter":
      return detectFlutterComponents(files, project);
    case "jetpack-compose":
      return detectComposeComponentsFromFiles(files, project);
    case "angular":
      return detectAngularComponents(files, project);
    case "scenegraph":
      return detectSceneGraphComponents(files, project);
    case "unity":
      return detectUnityComponents(files, project);
    default: {
      // SwiftUI: no componentFramework flag — detect if swiftui/vapor framework present
      if (
        project.frameworks.includes("swiftui") ||
        project.frameworks.includes("vapor")
      ) {
        return detectSwiftUIComponents(files, project);
      }
      return [];
    }
  }
}

// --- React ---
async function detectReactComponents(
  files: string[],
  project: ProjectInfo
): Promise<ComponentInfo[]> {
  const componentFiles = files.filter(
    (f) =>
      (f.endsWith(".tsx") || f.endsWith(".jsx")) &&
      !f.includes("node_modules") &&
      !f.endsWith(".test.tsx") &&
      !f.endsWith(".test.jsx") &&
      !f.endsWith(".spec.tsx") &&
      !f.endsWith(".spec.jsx") &&
      !f.endsWith(".stories.tsx") &&
      !f.endsWith(".stories.jsx")
  );

  const components: ComponentInfo[] = [];
  const ts = loadTypeScript(project.root);

  for (const file of componentFiles) {
    if (isUIPrimitive(file)) continue;

    const content = await readFileSafe(file);
    if (!content) continue;

    const rel = relative(project.root, file);

    // Try AST first — extracts prop types, handles forwardRef/memo
    if (ts) {
      const astComponents = extractReactComponentsAST(ts, file, content, rel);
      if (astComponents.length > 0) {
        components.push(...astComponents);
        continue;
      }
    }

    // Detect component name from export
    let name = "";

    // export default function ComponentName
    const defaultFnMatch = content.match(
      /export\s+default\s+function\s+(\w+)/
    );
    if (defaultFnMatch) {
      name = defaultFnMatch[1];
    }

    // export function ComponentName (starts with uppercase)
    if (!name) {
      const namedFnMatch = content.match(
        /export\s+(?:async\s+)?function\s+([A-Z]\w+)/
      );
      if (namedFnMatch) name = namedFnMatch[1];
    }

    // const ComponentName = ... (with export)
    if (!name) {
      const constMatch = content.match(
        /export\s+const\s+([A-Z]\w+)\s*(?::\s*\w+)?\s*=/
      );
      if (constMatch) name = constMatch[1];
    }

    // Fallback: any function starting with uppercase that returns JSX
    if (!name) {
      const anyComponent = content.match(
        /(?:function|const)\s+([A-Z]\w+)/
      );
      if (anyComponent && (content.includes("<") || content.includes("jsx"))) {
        name = anyComponent[1];
      }
    }

    if (!name) continue;

    // Detect props
    const props: string[] = [];

    // interface/type XxxProps { ... } — match any *Props* named interface/type
    const propsPattern =
      /(?:interface|type)\s+(\w*Props\w*)\s*(?:=\s*)?\{([^}]*)}/g;
    let propsMatch: RegExpExecArray | null;
    while ((propsMatch = propsPattern.exec(content)) !== null) {
      for (const line of propsMatch[2].split("\n")) {
        const propMatch = line.match(/^\s*(\w+)\s*[?]?\s*:/);
        if (propMatch && propMatch[1] !== "children") {
          if (!props.includes(propMatch[1])) props.push(propMatch[1]);
        }
      }
      if (props.length > 0) break; // use first Props interface found
    }

    // React.FC<Props> / React.FunctionComponent<Props> type annotation
    if (props.length === 0) {
      const fcMatch = content.match(/:\s*React\.(?:FC|FunctionComponent)<\{([^}>]*)}/);
      if (fcMatch) {
        for (const line of fcMatch[1].split(";")) {
          const propMatch = line.match(/^\s*(\w+)\s*[?]?\s*:/);
          if (propMatch && propMatch[1] !== "children") props.push(propMatch[1]);
        }
      }
    }

    // forwardRef: React.forwardRef<Ref, Props>((props, ref) => ...) or forwardRef(({ prop1, prop2 }, ref) => ...)
    if (props.length === 0) {
      const forwardRefMatch = content.match(/forwardRef\s*(?:<[^>]*>)?\s*\(\s*\(\s*\{([^}]*)\}/);
      if (forwardRefMatch) {
        for (const prop of forwardRefMatch[1].split(",")) {
          const trimmed = prop.trim().split(/[=:]/)[0].trim();
          if (trimmed && trimmed !== "children" && !trimmed.startsWith("...")) props.push(trimmed);
        }
      }
    }

    // Destructured props: function Component({ prop1, prop2 }: Props)
    if (props.length === 0) {
      const destructuredMatch = content.match(
        new RegExp(`function\\s+${name}\\s*\\(\\s*\\{([^}]*)\\}`)
      );
      if (destructuredMatch) {
        for (const prop of destructuredMatch[1].split(",")) {
          const trimmed = prop.trim().split(/[=:]/)[0].trim();
          if (trimmed && trimmed !== "children" && !trimmed.startsWith("...")) {
            props.push(trimmed);
          }
        }
      }
    }

    // Arrow function const Component = ({ prop1, prop2 }: Props) => ...
    if (props.length === 0) {
      const arrowDestructuredMatch = content.match(
        new RegExp(`const\\s+${name}[^=]*=\\s*\\(\\s*\\{([^}]*)\\}`)
      );
      if (arrowDestructuredMatch) {
        for (const prop of arrowDestructuredMatch[1].split(",")) {
          const trimmed = prop.trim().split(/[=:]/)[0].trim();
          if (trimmed && trimmed !== "children" && !trimmed.startsWith("...")) {
            props.push(trimmed);
          }
        }
      }
    }

    const isClient = content.slice(0, 50).includes("use client");
    const isServer = content.slice(0, 50).includes("use server");

    components.push({
      name,
      file: rel,
      props: props.slice(0, 10), // limit to 10 props
      isClient,
      isServer,
    });
  }

  return components;
}

// --- Vue ---
async function detectVueComponents(
  files: string[],
  project: ProjectInfo
): Promise<ComponentInfo[]> {
  const vueFiles = files.filter(
    (f) => f.endsWith(".vue") && !f.includes("node_modules")
  );
  const components: ComponentInfo[] = [];

  for (const file of vueFiles) {
    if (isUIPrimitive(file)) continue;

    const content = await readFileSafe(file);
    const rel = relative(project.root, file);
    const name = basename(file, ".vue");

    const props: string[] = [];

    // defineProps<{ ... }>() or defineProps({ ... })
    const definePropsMatch = content.match(/defineProps\s*[<(]\s*\{([^}]*)\}/);
    if (definePropsMatch) {
      for (const line of definePropsMatch[1].split("\n")) {
        const propMatch = line.match(/^\s*(\w+)\s*[?]?\s*:/);
        if (propMatch) props.push(propMatch[1]);
      }
    }

    // props: { ... } in Options API
    if (props.length === 0) {
      const optionsPropsMatch = content.match(/props\s*:\s*\{([^}]*)\}/);
      if (optionsPropsMatch) {
        for (const line of optionsPropsMatch[1].split("\n")) {
          const propMatch = line.match(/^\s*(\w+)\s*[?]?\s*:/);
          if (propMatch) props.push(propMatch[1]);
        }
      }
    }

    components.push({
      name,
      file: rel,
      props: props.slice(0, 10),
      isClient: true,
      isServer: false,
    });
  }

  return components;
}

// --- Svelte ---
async function detectSvelteComponents(
  files: string[],
  project: ProjectInfo
): Promise<ComponentInfo[]> {
  const svelteFiles = files.filter(
    (f) => f.endsWith(".svelte") && !f.includes("node_modules")
  );
  const components: ComponentInfo[] = [];

  for (const file of svelteFiles) {
    if (isUIPrimitive(file)) continue;

    const content = await readFileSafe(file);
    const rel = relative(project.root, file);
    const name = basename(file, ".svelte");

    const props: string[] = [];

    // export let propName (Svelte 4)
    const exportLetPattern = /export\s+let\s+(\w+)/g;
    let match;
    while ((match = exportLetPattern.exec(content)) !== null) {
      props.push(match[1]);
    }

    // $props() (Svelte 5)
    const propsMatch = content.match(/let\s+\{([^}]*)\}\s*=\s*\$props\(\)/);
    if (propsMatch) {
      for (const prop of propsMatch[1].split(",")) {
        const trimmed = prop.trim().split(/[=:]/)[0].trim();
        if (trimmed && !trimmed.startsWith("...")) {
          props.push(trimmed);
        }
      }
    }

    components.push({
      name,
      file: rel,
      props: props.slice(0, 10),
      isClient: true,
      isServer: false,
    });
  }

  return components;
}

// --- Flutter Widgets ---
async function detectFlutterComponents(
  files: string[],
  project: ProjectInfo
): Promise<ComponentInfo[]> {
  const dartFiles = files.filter(
    (f) => f.endsWith(".dart") && !f.includes("_test.dart") && !f.includes(".g.dart")
  );
  const components: ComponentInfo[] = [];

  for (const file of dartFiles) {
    const content = await readFileSafe(file);
    if (!content) continue;
    const rel = relative(project.root, file);
    components.push(...extractFlutterWidgets(rel, content));
  }

  return components;
}

// --- Jetpack Compose ---
async function detectComposeComponentsFromFiles(
  files: string[],
  project: ProjectInfo
): Promise<ComponentInfo[]> {
  const ktFiles = files.filter(
    (f) => f.endsWith(".kt") && !f.includes("Test") && !f.includes("_test")
  );
  const components: ComponentInfo[] = [];

  for (const file of ktFiles) {
    const content = await readFileSafe(file);
    if (!content || !content.includes("@Composable")) continue;
    const rel = relative(project.root, file);
    components.push(...extractComposeComponents(rel, content));
  }

  return components;
}

// --- Angular Components ---
async function detectAngularComponents(
  files: string[],
  project: ProjectInfo
): Promise<ComponentInfo[]> {
  const tsFiles = files.filter(
    (f) =>
      f.endsWith(".ts") &&
      !f.includes("node_modules") &&
      !f.endsWith(".spec.ts") &&
      !f.endsWith(".d.ts")
  );
  const components: ComponentInfo[] = [];

  for (const file of tsFiles) {
    const content = await readFileSafe(file);
    if (!content || !content.includes("@Component")) continue;

    const rel = relative(project.root, file);

    // Class name
    const classMatch = content.match(/@Component[\s\S]*?class\s+(\w+)/);
    if (!classMatch) continue;
    const name = classMatch[1];

    // @Input() decorated properties — handles:
    //   @Input()                 propName: T
    //   @Input('alias')          propName: T
    //   @Input({ required: true }) propName: T
    // Also signal-based inputs (Angular 17+):
    //   propName = input<T>()
    //   propName = input.required<T>()
    const props: string[] = [];

    const decoratorInputPattern = /@Input\s*\([^)]*\)\s+(?:\w+\s+)*(\w+)\s*[!?]?\s*:/g;
    let m: RegExpExecArray | null;
    while ((m = decoratorInputPattern.exec(content)) !== null) {
      if (!props.includes(m[1])) props.push(m[1]);
    }

    // Signal inputs: `propName = input(...)` or `propName = input.required(...)`
    const signalInputPattern = /\b(\w+)\s*=\s*input(?:\.required)?\s*(?:<[^>]*>)?\s*\(/g;
    while ((m = signalInputPattern.exec(content)) !== null) {
      const propName = m[1];
      // Exclude common false positives that start with lowercase verbs
      if (!["const", "let", "var", "return", "await"].includes(propName) && !props.includes(propName)) {
        props.push(propName);
      }
    }

    components.push({
      name,
      file: rel,
      props: props.slice(0, 10),
      isClient: true,
      isServer: false,
    });
  }

  return components;
}

// --- SwiftUI Views ---
async function detectSwiftUIComponents(
  files: string[],
  project: ProjectInfo
): Promise<ComponentInfo[]> {
  const swiftFiles = files.filter(
    (f) => f.endsWith(".swift") && !f.includes("Tests/") && !f.includes("_test.swift")
  );
  const components: ComponentInfo[] = [];

  for (const file of swiftFiles) {
    const content = await readFileSafe(file);
    if (!content) continue;
    if (!content.includes(": View") && !content.includes(":View")) continue;
    const rel = relative(project.root, file);
    components.push(...extractSwiftUIViews(rel, content));
  }

  return components;
}

// --- SceneGraph (Roku) ---
//
// Every `.xml` file whose root is a `<component name="..." extends="...">`
// element is a SceneGraph component. Props = `<field>` ids declared under
// `<interface>`. The paired `.brs`/`.bs` lives alongside; we don't need to
// read it for component metadata.
async function detectSceneGraphComponents(
  files: string[],
  project: ProjectInfo
): Promise<ComponentInfo[]> {
  const { extractSceneGraphComponent, isSceneGraphXml } = await import("../ast/extract-scenegraph.js");
  const xmlFiles = files.filter((f) => f.endsWith(".xml"));
  const components: ComponentInfo[] = [];
  const seen = new Set<string>();

  for (const file of xmlFiles) {
    const content = await readFileSafe(file);
    if (!content || !isSceneGraphXml(content)) continue;
    const comp = extractSceneGraphComponent(content);
    if (!comp) continue;
    if (seen.has(comp.name)) continue;
    seen.add(comp.name);

    const rel = relative(project.root, file).replace(/\\/g, "/");
    components.push({
      name: comp.name,
      file: rel,
      confidence: "regex",
      props: comp.interfaceFields.map((f) => f.name),
      isClient: true,
      isServer: false,
    });
  }

  return components;
}

// --- Unity MonoBehaviours ---
async function detectUnityComponents(
  files: string[],
  project: ProjectInfo
): Promise<ComponentInfo[]> {
  const { extractUnityMonoBehaviours } = await import("../ast/extract-unity.js");
  const csFiles = files.filter(
    (f) => f.endsWith(".cs") && !f.includes("/Editor/") && !f.includes("\\Editor\\") && !f.endsWith("Tests.cs")
  );
  const components: ComponentInfo[] = [];

  for (const file of csFiles) {
    const content = await readFileSafe(file);
    if (!content) continue;
    if (
      !content.includes("MonoBehaviour") &&
      !content.includes("NetworkBehaviour") &&
      !content.includes("StateMachineBehaviour")
    ) {
      continue;
    }
    const rel = relative(project.root, file).replace(/\\/g, "/");
    components.push(...extractUnityMonoBehaviours(rel, content));
  }

  return components;
}
