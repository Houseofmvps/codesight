/**
 * Unity C# and scene-graph (.unity / .prefab) extraction.
 * Regex-based (zero external dependencies).
 *
 * Supports:
 * - MonoBehaviour / NetworkBehaviour components with serialized fields as props
 * - ScriptableObject data models with typed fields and relations
 * - .unity scene and .prefab YAML files (extracted as SCENE / PREFAB routes with GameObject names)
 * - SceneManager.LoadScene / LoadSceneAsync navigation calls
 */

import { basename, extname } from "node:path";
import type { ComponentInfo, RouteInfo, SchemaField, SchemaModel } from "../types.js";

const UNITY_BUILTIN_TYPES = new Set([
  "bool", "byte", "sbyte", "char", "decimal", "double", "float", "int", "uint",
  "long", "ulong", "short", "ushort", "string", "object",
  "Vector2", "Vector3", "Vector4", "Vector2Int", "Vector3Int",
  "Quaternion", "Color", "Color32", "Rect", "Bounds", "LayerMask",
  "AnimationCurve", "Gradient", "Matrix4x4",
  "GameObject", "Transform", "RectTransform", "Component",
  "Rigidbody", "Rigidbody2D", "Collider", "Collider2D",
  "AudioClip", "AudioSource", "Sprite", "Texture", "Texture2D", "Material", "Mesh",
  "Animator", "Camera", "Light", "Canvas", "Shader",
]);

interface ExtractedUnityClass {
  name: string;
  baseClass: string;
  body: string;
}

/**
 * Find C# class declarations that inherit from one of the given Unity base classes
 * and extract each class's brace-balanced body.
 */
function findUnityClasses(content: string, baseClasses: string[]): ExtractedUnityClass[] {
  const results: ExtractedUnityClass[] = [];
  const basePattern = baseClasses.join("|");
  const classRe = new RegExp(
    `(?:public|internal|private|protected)?\\s*(?:abstract\\s+|sealed\\s+|partial\\s+)*class\\s+(\\w+)(?:<[^>]+>)?\\s*:\\s*(${basePattern})(?:\\s*,[^{]*)?\\s*\\{`,
    "g"
  );

  let match: RegExpExecArray | null;
  while ((match = classRe.exec(content)) !== null) {
    const name = match[1];
    const baseClass = match[2];
    const openBraceIdx = match.index + match[0].length - 1;
    let depth = 0;
    let endIdx = -1;

    for (let i = openBraceIdx; i < content.length; i++) {
      if (content[i] === "{") depth++;
      else if (content[i] === "}") {
        depth--;
        if (depth === 0) {
          endIdx = i;
          break;
        }
      }
    }

    if (endIdx !== -1) {
      results.push({
        name,
        baseClass,
        body: content.slice(openBraceIdx + 1, endIdx),
      });
    }
  }

  return results;
}

interface ParsedField {
  name: string;
  type: string;
  isSerializedAttr: boolean;
}

/**
 * Extract Unity-serialized fields from a class body:
 * - Fields annotated with [SerializeField] (any visibility)
 * - Public instance fields (excluding const, static, readonly, events, properties)
 */
function extractUnitySerializedFields(classBody: string): ParsedField[] {
  const fields: ParsedField[] = [];
  const seen = new Set<string>();
  const lines = classBody.split(/\r?\n/);

  let pendingSerializeField = false;
  let pendingHideInInspector = false;
  let braceDepth = 0;

  for (const rawLine of lines) {
    const line = rawLine.replace(/\/\/.*$/, "").trim();
    if (!line) continue;

    // Only inspect top-level class members (depth === 0 before this line)
    const startsAtClassLevel = braceDepth === 0;
    for (const ch of line) {
      if (ch === "{") braceDepth++;
      else if (ch === "}") braceDepth = Math.max(0, braceDepth - 1);
    }

    if (!startsAtClassLevel) continue;

    if (/\[[^\]]*\bSerializeField\b[^\]]*\]/.test(line)) {
      pendingSerializeField = true;
    }
    if (/\[[^\]]*\bHideInInspector\b[^\]]*\]/.test(line)) {
      pendingHideInInspector = true;
    }

    // Match inline attributes + field declaration on the same or subsequent line:
    // e.g. [SerializeField] private float moveSpeed = 5f;
    // or   public GameObject bulletPrefab;
    const strippedAttrs = line.replace(/\[[^\]]+\]/g, "").trim();
    if (!strippedAttrs) continue;

    // Skip methods, properties with get/set blocks, const/static/readonly, events
    if (
      strippedAttrs.includes("(") ||
      strippedAttrs.includes("=>") ||
      /\b(const|static|readonly|event|class|struct|enum|interface|delegate)\b/.test(strippedAttrs)
    ) {
      pendingSerializeField = false;
      pendingHideInInspector = false;
      continue;
    }

    const fieldMatch = strippedAttrs.match(
      /^(?:(public|private|protected|internal)\s+)?([A-Za-z_][\w.<>\[\],\s]*?)\s+([A-Za-z_]\w*)\s*(?:=[^;]*)?;$/
    );

    if (fieldMatch) {
      const visibility = fieldMatch[1] ?? "private";
      const fieldType = fieldMatch[2].replace(/\s+/g, " ").trim();
      const fieldName = fieldMatch[3];

      const isSerialized =
        (pendingSerializeField || (visibility === "public" && !pendingHideInInspector)) &&
        fieldType !== "return";

      if (isSerialized && !seen.has(fieldName)) {
        seen.add(fieldName);
        fields.push({
          name: fieldName,
          type: fieldType,
          isSerializedAttr: pendingSerializeField,
        });
      }

      pendingSerializeField = false;
      pendingHideInInspector = false;
    } else if (!line.startsWith("[")) {
      pendingSerializeField = false;
      pendingHideInInspector = false;
    }
  }

  return fields;
}

/**
 * Extract Unity MonoBehaviour / NetworkBehaviour / StateMachineBehaviour components.
 * Serialized fields (public or [SerializeField]) are exposed as component props.
 */
export function extractUnityMonoBehaviours(
  filePath: string,
  content: string
): ComponentInfo[] {
  const classes = findUnityClasses(content, [
    "MonoBehaviour",
    "NetworkBehaviour",
    "StateMachineBehaviour",
  ]);

  return classes.map((cls) => {
    const fields = extractUnitySerializedFields(cls.body);
    return {
      name: cls.name,
      file: filePath,
      props: fields.map((f) => f.name),
      isClient: true,
      isServer: cls.baseClass === "NetworkBehaviour",
      confidence: "regex",
    };
  });
}

/**
 * Extract Unity ScriptableObject classes as typed SchemaModel entries.
 */
export function extractUnityScriptableObjects(
  content: string
): SchemaModel[] {
  const classes = findUnityClasses(content, ["ScriptableObject"]);
  const models: SchemaModel[] = [];

  for (const cls of classes) {
    const parsed = extractUnitySerializedFields(cls.body);
    const fields: SchemaField[] = [];
    const relations: string[] = [];

    for (const f of parsed) {
      const flags: string[] = [];
      if (f.isSerializedAttr) flags.push("serialized");
      fields.push({
        name: f.name,
        type: f.type,
        flags,
      });

      const baseType = f.type.replace(/^(?:List|IList|IEnumerable)<(.+)>$/, "$1").replace(/\[\]$/, "").trim();
      if (baseType && !UNITY_BUILTIN_TYPES.has(baseType) && /^[A-Z]/.test(baseType)) {
        relations.push(`${f.name}: ${baseType}`);
      }
    }

    models.push({
      name: cls.name,
      fields,
      relations,
      orm: "unity",
      confidence: "regex",
    });
  }

  return models;
}

/**
 * Parse a Unity YAML .unity (scene) or .prefab file and extract GameObject names.
 */
export function extractUnityYamlGameObjects(content: string): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  const docSplit = content.split(/^--- !u!/m);

  for (const doc of docSplit) {
    // ClassID 1 is GameObject in Unity YAML serialization
    if (!doc.startsWith("1 ") && !doc.includes("\nGameObject:")) continue;
    const nameMatch = doc.match(/^\s*m_Name:\s*(.+)$/m);
    if (!nameMatch) continue;
    const objName = nameMatch[1].trim().replace(/^['"]|['"]$/g, "");
    if (objName && !seen.has(objName)) {
      seen.add(objName);
      names.push(objName);
    }
  }

  return names;
}

/**
 * Build a RouteInfo for a .unity scene or .prefab asset file.
 */
export function extractUnityAssetRoute(
  filePath: string,
  content: string
): RouteInfo | null {
  const ext = extname(filePath).toLowerCase();
  if (ext !== ".unity" && ext !== ".prefab") return null;

  const assetName = basename(filePath, ext);
  const gameObjects = extractUnityYamlGameObjects(content);

  return {
    method: ext === ".unity" ? "SCENE" : "PREFAB",
    path: `/${assetName}`,
    file: filePath,
    tags: [],
    framework: "unity",
    ...(gameObjects.length > 0 ? { params: gameObjects.slice(0, 10) } : {}),
    confidence: "regex",
  };
}

/**
 * Extract SceneManager.LoadScene / LoadSceneAsync calls from Unity C# scripts.
 */
export function extractUnitySceneLoadRoutes(
  filePath: string,
  content: string
): RouteInfo[] {
  const routes: RouteInfo[] = [];
  const seen = new Set<string>();
  const re = /SceneManager\.LoadScene(?:Async)?\s*\(\s*"([^"]+)"/g;

  let match: RegExpExecArray | null;
  while ((match = re.exec(content)) !== null) {
    const sceneName = match[1].trim();
    if (!sceneName || seen.has(sceneName)) continue;
    seen.add(sceneName);
    routes.push({
      method: "SCENE",
      path: `/${sceneName}`,
      file: filePath,
      tags: [],
      framework: "unity",
      confidence: "regex",
    });
  }

  return routes;
}
